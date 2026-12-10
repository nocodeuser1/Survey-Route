/**
 * Survey-Route Ops Assistant — Email-OTP Auth Proxy
 *
 * Zero-dependency Node 20+ reverse proxy sitting between Caddy (HTTPS) and
 * Open WebUI (127.0.0.1:3000).
 *
 * Security invariants:
 * - Only emails in ALLOWED_EMAILS can request a 6-digit login code.
 * - Codes are 6-digit CSPRNG, hashed with SHA-256, expire in 10 minutes,
 *   single-use, max 5 guesses, and rate-limited to 5 requests/hour/email.
 * - Session cookie is HMAC-SHA256 signed (HttpOnly, Secure, SameSite=Lax).
 * - Strips any client-supplied X-Auth-Email / X-Auth-Name before injecting
 *   the verified identity for Open WebUI's trusted-header auth.
 * - Supports WebSocket upgrades so Open WebUI streaming works seamlessly.
 */

import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadEnvFile(process.env.READONLY_ENV_PATH || '/opt/survey-route-ops/env/readonly.env');

const PORT = Number(process.env.AUTH_PROXY_PORT || 8080);
const UPSTREAM = new URL(process.env.OPEN_WEBUI_ORIGIN || 'http://127.0.0.1:3000');
const PORTAL_URL = (process.env.PORTAL_URL || 'https://ops.survey-route.com').replace(/\/+$/, '');
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const RESEND_FROM = process.env.RESEND_FROM || 'Survey-Route Assistant <notifications@mail.survey-route.com>';
const ISRAEL_EMAIL = (process.env.ISRAEL_EMAIL || '').trim().toLowerCase();
const SIGNALS_DIR = process.env.SIGNALS_DIR || '/opt/survey-route-ops/signals';
const ACTIVE_ADMIN_ENV_PATH = process.env.ACTIVE_ADMIN_ENV_PATH || '/opt/survey-route-ops/env/active-admin.env';
const COOKIE_NAME = 'sr_ops_session';
const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const IS_HTTPS = PORTAL_URL.startsWith('https://');

const ALLOWED_EMAILS = new Set(
  (process.env.ALLOWED_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);

const USER_NAMES = new Map();
for (const pair of (process.env.USER_NAMES || '').split(',')) {
  const eq = pair.indexOf('=');
  if (eq > 0) {
    USER_NAMES.set(pair.slice(0, eq).trim().toLowerCase(), pair.slice(eq + 1).trim());
  }
}

if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  console.error('[auth-proxy] FATAL: SESSION_SECRET must be set (>= 32 chars).');
  process.exit(1);
}
if (ALLOWED_EMAILS.size === 0) {
  console.error('[auth-proxy] FATAL: ALLOWED_EMAILS must contain at least one email.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// OTP Store & Rate Limiting (in-memory, single-process)
// ---------------------------------------------------------------------------
/** @type {Map<string, { hash: string; expiresAt: number; attempts: number }>} */
const otpStore = new Map();
/** @type {Map<string, number[]>} */
const rateLimitStore = new Map();

function hashOtp(email, code) {
  return crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`${email.toLowerCase()}:${code}`)
    .digest('hex');
}

function checkRateLimit(email) {
  const now = Date.now();
  const windowMs = 60 * 60 * 1000; // 1 hour
  const recent = (rateLimitStore.get(email) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= 5) return false;
  recent.push(now);
  rateLimitStore.set(email, recent);
  return true;
}

// ---------------------------------------------------------------------------
// Signed Session Cookies
// ---------------------------------------------------------------------------
function signSession(email) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const payload = Buffer.from(JSON.stringify({ email, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(cookieHeader) {
  if (!cookieHeader) return null;
  const cookies = Object.fromEntries(
    cookieHeader.split(';').map((c) => {
      const idx = c.indexOf('=');
      return idx === -1 ? [c.trim(), ''] : [c.slice(0, idx).trim(), c.slice(idx + 1).trim()];
    }),
  );
  const raw = cookies[COOKIE_NAME];
  if (!raw || !raw.includes('.')) return null;
  const [payload, sig] = raw.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed?.email || typeof parsed.exp !== 'number') return null;
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    const normalized = String(parsed.email).trim().toLowerCase();
    if (!ALLOWED_EMAILS.has(normalized)) return null;
    return { email: normalized, name: USER_NAMES.get(normalized) || normalized.split('@')[0] };
  } catch {
    return null;
  }
}

function buildSessionCookie(token, maxAge = SESSION_TTL_SEC) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (IS_HTTPS) parts.push('Secure');
  return parts.join('; ');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function readJsonBody(req, maxBytes = 16_384) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(html);
}

function writeSignal(signalName, payload) {
  fs.mkdirSync(SIGNALS_DIR, { recursive: true, mode: 0o750 });
  const target = path.join(SIGNALS_DIR, `${signalName}.json`);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...payload, created_at: new Date().toISOString() }, null, 2), {
    mode: 0o640,
  });
  fs.renameSync(tmp, target);
}

async function sendOtpEmail(email, code) {
  if (!RESEND_API_KEY) {
    console.warn(`[auth-proxy] RESEND_API_KEY missing; dev OTP for ${email}: ${code}`);
    return;
  }
  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:480px;margin:24px auto;padding:28px;border:1px solid #e5e7eb;border-radius:12px;background:#ffffff;">
      <h2 style="margin:0 0 12px;color:#0f172a;font-size:20px;">Survey-Route Assistant Login Code</h2>
      <p style="margin:0 0 20px;color:#475569;font-size:15px;line-height:1.5;">
        Enter this 6-digit code to open your private Survey-Route Assistant:
      </p>
      <div style="font-size:32px;font-weight:700;letter-spacing:0.25em;text-align:center;padding:16px;background:#f1f5f9;border-radius:8px;color:#0f172a;margin-bottom:20px;">
        ${code}
      </div>
      <p style="margin:0;color:#64748b;font-size:13px;">
        This code expires in 10 minutes. If you didn't request this, you can safely ignore this email.
      </p>
    </div>
  `;
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${RESEND_API_KEY}`,
    },
    body: JSON.stringify({
      from: RESEND_FROM,
      to: [email],
      subject: `Your Survey-Route Assistant code: ${code}`,
      html,
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Resend failed (${resp.status}): ${errText.slice(0, 300)}`);
  }
}

// ---------------------------------------------------------------------------
// Clean, Non-Technical UI Pages
// ---------------------------------------------------------------------------
function renderLoginPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Survey-Route Assistant — Sign In</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #0f172a; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 420px; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 32px; box-shadow: 0 10px 25px -5px rgba(15,23,42,0.08); }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { margin: 0 0 20px; color: #475569; font-size: 15px; line-height: 1.5; }
    label { display: block; font-size: 14px; font-weight: 600; margin-bottom: 6px; color: #334155; }
    input { width: 100%; padding: 12px 14px; font-size: 16px; border: 1px solid #cbd5e1; border-radius: 10px; margin-bottom: 16px; }
    input:focus { outline: none; border-color: #0d9488; box-shadow: 0 0 0 3px rgba(13,148,136,0.15); }
    button { width: 100%; padding: 13px; font-size: 16px; font-weight: 600; color: #fff; background: #0d9488; border: none; border-radius: 10px; cursor: pointer; }
    button:hover { background: #0f766e; }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .msg { padding: 12px; border-radius: 10px; font-size: 14px; margin-bottom: 16px; display: none; }
    .msg.err { display: block; background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
    .msg.ok { display: block; background: #f0fdfa; color: #115e59; border: 1px solid #99f6e4; }
    .link-btn { background: transparent; color: #475569; font-weight: 500; margin-top: 8px; font-size: 14px; }
    .link-btn:hover { background: #f1f5f9; color: #0f172a; }
    #step-code { display: none; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Survey-Route Assistant</h1>
    <p>Enter your email address and we'll send you a 6-digit login code—no password needed.</p>
    <div id="msg" class="msg"></div>

    <form id="step-email">
      <label for="email">Email Address</label>
      <input id="email" type="email" required autocomplete="email" placeholder="you@company.com" />
      <button type="submit" id="btn-send">Send 6-Digit Code</button>
    </form>

    <form id="step-code">
      <label for="code">6-Digit Code from Your Email</label>
      <input id="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="one-time-code" placeholder="123456" style="letter-spacing:0.25em;text-align:center;font-size:22px;font-weight:700;" />
      <button type="submit" id="btn-verify">Verify &amp; Open Assistant</button>
      <button type="button" class="link-btn" id="btn-back">Use a different email</button>
    </form>
  </div>
  <script>
    const msg = document.getElementById('msg');
    const stepEmail = document.getElementById('step-email');
    const stepCode = document.getElementById('step-code');
    const emailInput = document.getElementById('email');
    const codeInput = document.getElementById('code');
    let activeEmail = '';

    function showMsg(text, ok) {
      msg.textContent = text;
      msg.className = 'msg ' + (ok ? 'ok' : 'err');
    }

    stepEmail.addEventListener('submit', async (e) => {
      e.preventDefault();
      activeEmail = emailInput.value.trim().toLowerCase();
      document.getElementById('btn-send').disabled = true;
      try {
        const res = await fetch('/auth/request-code', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: activeEmail }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not send code.');
        stepEmail.style.display = 'none';
        stepCode.style.display = 'block';
        showMsg('Code sent! Check your email inbox and enter the 6 digits below.', true);
        codeInput.focus();
      } catch (err) {
        showMsg(err.message, false);
      } finally {
        document.getElementById('btn-send').disabled = false;
      }
    });

    stepCode.addEventListener('submit', async (e) => {
      e.preventDefault();
      document.getElementById('btn-verify').disabled = true;
      try {
        const res = await fetch('/auth/verify-code', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: activeEmail, code: codeInput.value.trim() }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Invalid code.');
        window.location.href = '/';
      } catch (err) {
        showMsg(err.message, false);
        document.getElementById('btn-verify').disabled = false;
      }
    });

    document.getElementById('btn-back').addEventListener('click', () => {
      stepCode.style.display = 'none';
      stepEmail.style.display = 'block';
      msg.className = 'msg';
    });
  </script>
</body>
</html>`;
}

function renderEmergencyPage(user, isEscalated) {
  const isIsrael = user.email === ISRAEL_EMAIL;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Emergency Access — Survey-Route Assistant</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #0f172a; padding: 24px; }
    .card { max-width: 560px; margin: 24px auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 28px; box-shadow: 0 10px 25px -5px rgba(15,23,42,0.06); }
    .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; margin-bottom: 14px; }
    .ro { background: #e0f2fe; color: #0369a1; }
    .esc { background: #fef3c7; color: #92400e; }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { color: #475569; line-height: 1.55; font-size: 15px; }
    button { padding: 12px 18px; border-radius: 10px; border: none; font-size: 15px; font-weight: 600; cursor: pointer; margin-right: 8px; margin-top: 8px; }
    .btn-warn { background: #d97706; color: #fff; }
    .btn-ok { background: #0d9488; color: #fff; }
    .btn-sec { background: #e2e8f0; color: #0f172a; }
    .status { margin-top: 16px; padding: 12px; border-radius: 10px; display: none; font-size: 14px; }
    .status.show { display: block; background: #f0fdfa; color: #115e59; border: 1px solid #99f6e4; }
    a.back { display: inline-block; margin-top: 20px; color: #0d9488; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge ${isEscalated ? 'esc' : 'ro'}">
      ${isEscalated ? 'Full Emergency Access Active' : 'Normal Mode (Read-Only)'}
    </div>
    <h1>Survey-Route Emergency Access</h1>
    <p>Signed in as <strong>${user.name}</strong> (${user.email}).</p>
    ${
      isEscalated
        ? `<p>The assistant currently has <strong>full access</strong> to make updates and fixes for Survey-Route. Return to the chat whenever you're ready.</p>`
        : `<p>Right now, the assistant can look up any site, deadline, or status for you, but cannot make changes. If you cannot reach Israel and need the assistant to make updates, click below to start a 72-hour emergency unlock (Israel will be notified right away).</p>
           <button class="btn-warn" onclick="sendAction('/api/emergency-request')">Request Emergency Full Access (72-Hour Hold)</button>`
    }
    ${
      isIsrael
        ? `<hr style="margin:24px 0;border:none;border-top:1px solid #e2e8f0;" />
           <p><strong>Israel Owner Controls:</strong></p>
           <button class="btn-ok" onclick="sendAction('/api/checkin')">Monthly Check-In (Reset 30d Timer)</button>
           <button class="btn-sec" onclick="sendAction('/api/veto')">Cancel Emergency Request</button>
           <button class="btn-sec" onclick="sendAction('/api/relock')">Relock to Read-Only</button>`
        : ''
    }
    <div id="status" class="status"></div>
    <br />
    <a class="back" href="/">← Back to Survey-Route Assistant Chat</a>
  </div>
  <script>
    async function sendAction(url) {
      const box = document.getElementById('status');
      const res = await fetch(url, { method: 'POST' });
      const data = await res.json();
      box.textContent = data.message || data.error || 'Done.';
      box.className = 'status show';
    }
  </script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// HTTP Server + Reverse Proxy (HTTP + WebSocket)
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', PORTAL_URL);
  const pathname = urlObj.pathname;

  try {
    // Public auth endpoints
    if (pathname === '/auth/login' && req.method === 'GET') {
      return sendHtml(res, 200, renderLoginPage());
    }

    if (pathname === '/auth/logout') {
      return sendHtml(
        res,
        302,
        '',
        {
          'Set-Cookie': buildSessionCookie('', 0),
          Location: '/auth/login',
        },
      );
    }

    if (pathname === '/auth/request-code' && req.method === 'POST') {
      const { email } = await readJsonBody(req);
      const normalized = String(email || '').trim().toLowerCase();
      if (!normalized || !ALLOWED_EMAILS.has(normalized)) {
        return sendJson(res, 403, {
          error: 'That email is not on the approved list for Survey-Route Assistant.',
        });
      }
      if (!checkRateLimit(normalized)) {
        return sendJson(res, 429, {
          error: 'Too many code requests. Please wait a little while and try again.',
        });
      }
      const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
      otpStore.set(normalized, {
        hash: hashOtp(normalized, code),
        expiresAt: Date.now() + OTP_TTL_MS,
        attempts: 0,
      });
      await sendOtpEmail(normalized, code);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/auth/verify-code' && req.method === 'POST') {
      const { email, code } = await readJsonBody(req);
      const normalized = String(email || '').trim().toLowerCase();
      const cleanedCode = String(code || '').replace(/\s+/g, '');
      const entry = otpStore.get(normalized);
      if (!entry || Date.now() > entry.expiresAt) {
        otpStore.delete(normalized);
        return sendJson(res, 401, { error: 'That code has expired. Please request a new one.' });
      }
      entry.attempts += 1;
      if (entry.attempts > 5) {
        otpStore.delete(normalized);
        return sendJson(res, 401, { error: 'Too many incorrect tries. Please request a new code.' });
      }
      const actual = Buffer.from(hashOtp(normalized, cleanedCode));
      const expected = Buffer.from(entry.hash);
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        return sendJson(res, 401, { error: 'That code did not match. Please double-check your email.' });
      }
      otpStore.delete(normalized);
      const token = signSession(normalized);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildSessionCookie(token) });
    }

    // Require verified session for everything else
    const user = verifySession(req.headers.cookie);
    if (!user) {
      if (req.headers.accept?.includes('application/json') || pathname.startsWith('/api/')) {
        return sendJson(res, 401, { error: 'Please sign in first.' });
      }
      res.writeHead(302, { Location: '/auth/login' });
      return res.end();
    }

    const isEscalated = fs.existsSync(ACTIVE_ADMIN_ENV_PATH);

    // Emergency & Watchdog control pages / endpoints
    if (pathname === '/emergency' && req.method === 'GET') {
      return sendHtml(res, 200, renderEmergencyPage(user, isEscalated));
    }

    if (pathname === '/api/emergency-request' && req.method === 'POST') {
      writeSignal('emergency-request', { email: user.email, name: user.name });
      return sendJson(res, 200, {
        ok: true,
        message: 'Emergency request submitted. Israel has been notified and the 72-hour countdown has started.',
      });
    }

    if (['/api/checkin', '/api/veto', '/api/relock'].includes(pathname) && req.method === 'POST') {
      if (user.email !== ISRAEL_EMAIL) {
        return sendJson(res, 403, { error: 'Only Israel can perform this action.' });
      }
      const action = pathname.replace('/api/', '');
      writeSignal(action, { email: user.email });
      const labels = {
        checkin: 'Check-in recorded! Your 30-day timer will reset within 15 minutes.',
        veto: 'Emergency request cancelled! The 30-day timer will also reset.',
        relock: 'Relock requested! Full-access keys will be removed within 15 minutes.',
      };
      return sendJson(res, 200, { ok: true, message: labels[action] });
    }

    // Convenience GET links for Israel's email buttons
    if (['/checkin', '/veto', '/relock'].includes(pathname) && req.method === 'GET') {
      if (user.email !== ISRAEL_EMAIL) {
        return sendHtml(res, 403, '<p>Only Israel can access this link.</p>');
      }
      const action = pathname.slice(1);
      writeSignal(action, { email: user.email });
      res.writeHead(302, { Location: '/emergency' });
      return res.end();
    }

    // Reverse-proxy to Open WebUI with trusted identity headers
    const headers = { ...req.headers };
    delete headers['x-auth-email'];
    delete headers['x-auth-name'];
    headers['x-auth-email'] = user.email;
    headers['x-auth-name'] = user.name;
    headers.host = UPSTREAM.host;

    const proxyReq = http.request(
      {
        hostname: UPSTREAM.hostname,
        port: UPSTREAM.port || 80,
        path: req.url,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', (err) => {
      console.error('[auth-proxy] Upstream error:', err.message);
      if (!res.headersSent) {
        sendHtml(res, 502, '<h2>Assistant is starting up — please refresh in a few seconds.</h2>');
      }
    });
    req.pipe(proxyReq);
  } catch (err) {
    console.error('[auth-proxy] Error:', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Something went wrong. Please try again.' });
  }
});

// WebSocket upgrade forwarding (required by Open WebUI streaming)
server.on('upgrade', (req, socket, head) => {
  const user = verifySession(req.headers.cookie);
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const upstreamSocket = net.connect(Number(UPSTREAM.port || 80), UPSTREAM.hostname, () => {
    const rawHeaders = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const v = req.rawHeaders[i + 1];
      const lower = k.toLowerCase();
      if (lower === 'x-auth-email' || lower === 'x-auth-name' || lower === 'host') continue;
      rawHeaders.push(`${k}: ${v}`);
    }
    rawHeaders.push(`Host: ${UPSTREAM.host}`);
    rawHeaders.push(`X-Auth-Email: ${user.email}`);
    rawHeaders.push(`X-Auth-Name: ${user.name}`);

    upstreamSocket.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${rawHeaders.join('\r\n')}\r\n\r\n`);
    if (head && head.length > 0) upstreamSocket.write(head);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });

  upstreamSocket.on('error', () => socket.destroy());
  socket.on('error', () => upstreamSocket.destroy());
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[auth-proxy] Listening on http://127.0.0.1:${PORT} -> ${UPSTREAM.origin}`);
});

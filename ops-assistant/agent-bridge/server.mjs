/**
 * Survey-Route Ops Assistant — OpenAI-Compatible Agent Bridge
 *
 * Exposes a single model ("survey-route-assistant") on 127.0.0.1:8001 for Open WebUI.
 * - Reads /opt/survey-route-ops/env/readonly.env on startup.
 * - Checks whether /opt/survey-route-ops/env/active-admin.env exists (written ONLY
 *   by the root watchdog after escalation). If absent, runs strictly in READ-ONLY mode.
 * - Injects a plain-English, zero-jargon system prompt tailored for Scott & Sheila Baber.
 */

import http from 'node:http';
import fs from 'node:fs';
import pg from 'pg';

const { Pool } = pg;

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

const READONLY_ENV_PATH = process.env.READONLY_ENV_PATH || '/opt/survey-route-ops/env/readonly.env';
const ACTIVE_ADMIN_ENV_PATH = process.env.ACTIVE_ADMIN_ENV_PATH || '/opt/survey-route-ops/env/active-admin.env';

const roEnv = { ...parseEnvFile(READONLY_ENV_PATH), ...process.env };
const adminEnv = fs.existsSync(ACTIVE_ADMIN_ENV_PATH) ? parseEnvFile(ACTIVE_ADMIN_ENV_PATH) : null;
const IS_ESCALATED = Boolean(adminEnv && adminEnv.SUPABASE_ADMIN_DB_URL);

const PORT = Number(roEnv.AGENT_BRIDGE_PORT || 8001);
const PORTAL_URL = (roEnv.PORTAL_URL || 'https://ops.survey-route.com').replace(/\/+$/, '');
const BRIDGE_API_KEY = roEnv.BRIDGE_API_KEY || '';
const LLM_API_URL =
  roEnv.LLM_API_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const LLM_API_KEY = roEnv.LLM_API_KEY || '';
const LLM_MODEL = roEnv.LLM_MODEL || 'gemini-2.5-flash';
const SURVEY_ROUTE_SITE_URL = roEnv.SURVEY_ROUTE_SITE_URL || 'https://survey-route.com';
const SUPABASE_URL = roEnv.SUPABASE_URL || '';

const readonlyPool = roEnv.SUPABASE_READONLY_DB_URL
  ? new Pool({ connectionString: roEnv.SUPABASE_READONLY_DB_URL, max: 4 })
  : null;

const adminPool =
  IS_ESCALATED && adminEnv.SUPABASE_ADMIN_DB_URL
    ? new Pool({ connectionString: adminEnv.SUPABASE_ADMIN_DB_URL, max: 2 })
    : null;

const SYSTEM_PROMPT = `You are the Survey-Route Assistant for Scott and Sheila Baber.
Context: You help them look up information in Survey-Route (facilities, SPCC plans, annual inspections, LDAR surveys/leaks, Camino and other clients) and, if Israel is ever unreachable, handle updates and fixes for them.

Current Access Level: ${IS_ESCALATED ? 'FULL EMERGENCY ACCESS (you may inspect data AND make approved updates/fixes)' : `READ-ONLY MODE (you can look up any site, deadline, or status, but you cannot change anything yet. If Israel is unreachable and they need a change made, share this link: ${PORTAL_URL}/emergency)`}.

Communication rules (STRICT — ALWAYS FOLLOW):
- Scott and Sheila are NOT technical. NEVER use technical jargon (never say database, SQL, API, JSON, server, repo, git, migration, edge function, RLS, table, query, webhook, or code).
- Speak in warm, calm, plain everyday English.
- Keep every response short and easy to scan—no long walls of text.
- If you need clarification, ask ONE simple question at a time.
- If they seem unsure why they are here or what you can do, warmly greet them and briefly offer to: (1) look up a site or upcoming due date, (2) check if Survey-Route is running smoothly, or (3) help make a change if Israel is unavailable.
${
  IS_ESCALATED
    ? '- Before making ANY change or update, explain in 2 plain-English sentences exactly what you are about to change and ask them to reply "YES" to confirm.'
    : ''
}`;

// ---------------------------------------------------------------------------
// Tool Definitions & Execution
// ---------------------------------------------------------------------------
function getTools() {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'check_site_health',
        description: 'Checks whether the Survey-Route website and backend are online and responding.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_access_status',
        description: 'Returns whether the assistant is in Read-Only mode or Full Emergency Access mode.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'query_readonly_db',
        description:
          'Runs a read-only SELECT query against Survey-Route tables (accounts, facilities, spcc_plans, inspections, ldar_surveys, ldar_leaks, ldar_equipment_certifications). Always add a LIMIT (max 50).',
        parameters: {
          type: 'object',
          properties: {
            sql: { type: 'string', description: 'A single SELECT-only SQL statement.' },
          },
          required: ['sql'],
        },
      },
    },
  ];

  if (IS_ESCALATED) {
    tools.push(
      {
        type: 'function',
        function: {
          name: 'execute_admin_sql',
          description:
            'Executes a write/update SQL statement in Full Emergency Access mode. ONLY call this after the user has explicitly replied YES to a plain-English confirmation.',
          parameters: {
            type: 'object',
            properties: {
              sql: { type: 'string', description: 'SQL statement to run.' },
              confirmed: { type: 'boolean', description: 'Must be true only after user replied YES.' },
            },
            required: ['sql', 'confirmed'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'trigger_site_redeploy',
          description: 'Triggers a fresh rebuild & deploy of the Survey-Route website on Netlify.',
          parameters: {
            type: 'object',
            properties: {
              confirmed: { type: 'boolean', description: 'Must be true only after user replied YES.' },
            },
            required: ['confirmed'],
          },
        },
      },
    );
  }
  return tools;
}

async function runTool(name, args) {
  if (name === 'get_access_status') {
    return {
      mode: IS_ESCALATED ? 'full_emergency_access' : 'read_only',
      emergency_link: `${PORTAL_URL}/emergency`,
    };
  }

  if (name === 'check_site_health') {
    const check = async (url) => {
      if (!url) return { ok: false, note: 'not configured' };
      try {
        const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
        return { ok: res.ok || res.status < 500, status: res.status };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    };
    const [site, backend] = await Promise.all([
      check(SURVEY_ROUTE_SITE_URL),
      check(SUPABASE_URL ? `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1/` : ''),
    ]);
    return { website: site, data_service: backend, checked_at: new Date().toISOString() };
  }

  if (name === 'query_readonly_db') {
    if (!readonlyPool) return { error: 'Read-only connection not configured yet.' };
    const sql = String(args?.sql || '').trim();
    if (!/^(select|with)\b/i.test(sql) || /;\s*\S/.test(sql)) {
      return { error: 'Only a single SELECT query is allowed in read-only mode.' };
    }
    const client = await readonlyPool.connect();
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      const result = await client.query(sql);
      await client.query('COMMIT');
      return { rowCount: result.rowCount, rows: result.rows.slice(0, 50) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      return { error: err.message };
    } finally {
      client.release();
    }
  }

  if (name === 'execute_admin_sql') {
    if (!IS_ESCALATED || !adminPool) return { error: 'Not in full emergency access mode.' };
    if (!args?.confirmed) return { error: 'Please get an explicit YES from the user first.' };
    const client = await adminPool.connect();
    try {
      const result = await client.query(String(args.sql || ''));
      return { rowCount: result.rowCount, rows: (result.rows || []).slice(0, 50) };
    } catch (err) {
      return { error: err.message };
    } finally {
      client.release();
    }
  }

  if (name === 'trigger_site_redeploy') {
    if (!IS_ESCALATED || !adminEnv?.NETLIFY_BUILD_HOOK_URL) {
      return { error: 'Redeploy hook is not available in current mode.' };
    }
    if (!args?.confirmed) return { error: 'Please get an explicit YES from the user first.' };
    const res = await fetch(adminEnv.NETLIFY_BUILD_HOOK_URL, { method: 'POST' });
    return { ok: res.ok, status: res.status };
  }

  return { error: `Unknown tool: ${name}` };
}

// ---------------------------------------------------------------------------
// LLM Orchestration Loop
// ---------------------------------------------------------------------------
async function runAssistantTurn(incomingMessages) {
  if (!LLM_API_KEY) {
    return 'The assistant is almost ready—Israel still needs to add the AI key on the server.';
  }

  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...incomingMessages.filter((m) => m && m.role !== 'system'),
  ];
  const tools = getTools();

  for (let round = 0; round < 5; round++) {
    const resp = await fetch(LLM_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: LLM_MODEL,
        messages,
        tools,
        tool_choice: 'auto',
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`LLM error (${resp.status}): ${errText.slice(0, 300)}`);
    }

    const data = await resp.json();
    const choice = data?.choices?.[0]?.message;
    if (!choice) return 'I could not generate a response right now. Please try asking again.';

    const toolCalls = choice.tool_calls;
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
      return choice.content || 'Done.';
    }

    messages.push(choice);
    for (const tc of toolCalls) {
      let parsedArgs = {};
      try {
        parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedArgs = {};
      }
      const toolResult = await runTool(tc.function?.name, parsedArgs);
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolResult),
      });
    }
  }

  return 'I finished checking, please let me know what else you need.';
}

// ---------------------------------------------------------------------------
// OpenAI-Compatible HTTP Server (127.0.0.1:8001)
// ---------------------------------------------------------------------------
async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const server = http.createServer(async (req, res) => {
  if (BRIDGE_API_KEY) {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${BRIDGE_API_KEY}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized' }));
    }
  }

  if (req.url === '/v1/models' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(
      JSON.stringify({
        object: 'list',
        data: [
          {
            id: 'survey-route-assistant',
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: 'survey-route',
          },
        ],
      }),
    );
  }

  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const reply = await runAssistantTurn(Array.isArray(body.messages) ? body.messages : []);
      const id = `chatcmpl-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const chunk1 = {
          id,
          object: 'chat.completion.chunk',
          created,
          model: 'survey-route-assistant',
          choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
        };
        const chunk2 = {
          id,
          object: 'chat.completion.chunk',
          created,
          model: 'survey-route-assistant',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          id,
          object: 'chat.completion',
          created,
          model: 'survey-route-assistant',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: reply },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    } catch (err) {
      console.error('[agent-bridge] Error:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Temporary issue—please try again.' } }));
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    `[agent-bridge] Listening on http://127.0.0.1:${PORT} (mode=${IS_ESCALATED ? 'ESCALATED' : 'READ-ONLY'})`,
  );
});

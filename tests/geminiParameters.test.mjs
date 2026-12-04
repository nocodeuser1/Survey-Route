// Execute the deployed Edge Function sources with in-memory auth/RLS data and a
// fake Google transport. No Deno server, credentials, network, or database needed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function makeAiAssistantHandler({
  authorized = true,
  role = 'agency_owner',
  aiEnabledForAdmins = true,
  aiEnabledForUsers = false,
  facilities = [
    { id: 'fac-1', account_id: 'account', name: 'Alpha Pad', county: 'Grady', status: 'active', ldar_survey_frequency: 'quarterly' },
  ],
  interactionResponder,
} = {}) {
  let serve;
  const requests = [];
  const batches = new Map();
  const excelJobs = new Map();
  const facStore = facilities.map((f) => ({ ...f }));
  let lastAuthHeader = null;

  const client = {
    auth: {
      getUser: async () => ({
        data: { user: { id: 'auth-u1', email: 'user@example.test' } },
      }),
    },
    rpc: async (fnName) => {
      if (fnName === 'is_agency_admin_for_account') {
        return { data: authorized && (role === 'agency_owner' || role === 'agency_admin'), error: null };
      }
      if (fnName === 'get_ai_schema_catalog') {
        return {
          data: {
            account_id: 'account',
            is_admin: role !== 'user',
            tables: [{ table: 'facilities', columns: [{ name: 'name', type: 'text' }] }],
          },
          error: null,
        };
      }
      return { data: null, error: null };
    },
    storage: {
      from: () => ({
        upload: async () => ({ data: { path: 'account/job/dash.xlsx' }, error: null }),
        createSignedUrl: async () => ({ data: { signedUrl: 'https://storage.test/signed.xlsx' }, error: null }),
      }),
    },
    from(table) {
      let mode = 'select';
      let insertPayload = null;
      let updatePayload = null;
      const eqFilters = {};
      const inFilters = {};

      const query = {
        select() { return this; },
        eq(col, val) { eqFilters[col] = val; return this; },
        neq() { return this; },
        gt() { return this; },
        gte() { return this; },
        lt() { return this; },
        lte() { return this; },
        ilike(col, val) { eqFilters[`__ilike_${col}`] = String(val).replace(/%/g, '').toLowerCase(); return this; },
        in(col, vals) { inFilters[col] = vals; return this; },
        is() { return this; },
        contains() { return this; },
        order() { return this; },
        limit() { return this; },
        range() { return this; },
        insert(payload) { mode = 'insert'; insertPayload = payload; return this; },
        update(payload) { mode = 'update'; updatePayload = payload; return this; },
        upsert(payload) { mode = 'insert'; insertPayload = payload; return this; },
        delete() { mode = 'delete'; return this; },
        single: async () => {
          const res = await resolveRows();
          return { data: Array.isArray(res.data) ? res.data[0] ?? null : res.data, error: null };
        },
        maybeSingle: async () => {
          const res = await resolveRows();
          return { data: Array.isArray(res.data) ? res.data[0] ?? null : res.data, error: null };
        },
        then(resolve, reject) {
          return resolveRows().then(resolve, reject);
        },
      };

      async function resolveRows() {
        if (table === 'accounts') {
          if (!authorized) return { data: null, error: null };
          return {
            data: {
              id: 'account',
              agency_id: 'agency-1',
              company_name: 'Camino',
              ai_enabled_for_admins: aiEnabledForAdmins,
              ai_enabled_for_users: aiEnabledForUsers,
            },
            error: null,
          };
        }
        if (table === 'users') {
          if (!authorized) return { data: null, error: null };
          return {
            data: {
              id: 'pub-u1',
              full_name: 'Test User',
              email: 'user@example.test',
              is_agency_owner: role === 'agency_owner',
            },
            error: null,
          };
        }
        if (table === 'agencies') {
          return {
            data: { id: 'agency-1', owner_email: role === 'agency_owner' ? 'user@example.test' : 'other@example.test' },
            error: null,
          };
        }
        if (table === 'account_users') {
          if (role === 'account_admin' || role === 'user') {
            return { data: { role }, error: null };
          }
          return { data: null, error: null };
        }
        if (table === 'facilities') {
          let rows = facStore.filter((f) => {
            if (eqFilters.id && f.id !== eqFilters.id) return false;
            if (eqFilters.status && f.status !== eqFilters.status) return false;
            if (eqFilters.__ilike_county && !String(f.county || '').toLowerCase().includes(eqFilters.__ilike_county)) return false;
            if (inFilters.id && !inFilters.id.includes(f.id)) return false;
            return true;
          });
          if (mode === 'update' && updatePayload) {
            for (const row of rows) Object.assign(row, updatePayload);
            return { data: rows, error: null };
          }
          return { data: rows, count: rows.length, error: null };
        }
        if (table === 'ai_change_batches') {
          if (mode === 'insert') {
            const id = `batch-${batches.size + 1}`;
            const row = { id, ...insertPayload };
            batches.set(id, row);
            return { data: [row], error: null };
          }
          if (mode === 'update') {
            const existing = batches.get(eqFilters.id);
            if (existing) Object.assign(existing, updatePayload);
            return { data: existing ? [existing] : [], error: null };
          }
          const found = batches.get(eqFilters.id);
          return { data: found ? [found] : [], error: null };
        }
        if (table === 'ai_excel_jobs') {
          if (mode === 'insert') {
            const id = `job-${excelJobs.size + 1}`;
            const row = { id, ...insertPayload };
            excelJobs.set(id, row);
            return { data: [row], error: null };
          }
          if (mode === 'update') {
            const existing = excelJobs.get(eqFilters.id);
            if (existing) Object.assign(existing, updatePayload);
            return { data: existing ? [existing] : [], error: null };
          }
          const found = excelJobs.get(eqFilters.id);
          return { data: found ? [found] : [], error: null };
        }
        return { data: [], count: 0, error: null };
      }

      return query;
    },
  };

  const code = ts.transpileModule(
    readFileSync(new URL('../supabase/functions/ai-assistant/index.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  vm.runInNewContext(code, {
    exports: {},
    Request,
    Response,
    TextEncoder,
    ReadableStream,
    URL,
    btoa,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000001' },
    console: { log() {}, error() {} },
    Deno: { env: { get: (k) => (k === 'SUPABASE_URL' ? 'https://fixture.supabase.co' : 'fixture') }, serve: (fn) => { serve = fn; } },
    require: (id) => {
      if (id === 'jsr:@supabase/functions-js/edge-runtime.d.ts') return {};
      assert.equal(id, 'npm:@supabase/supabase-js@2.49.1');
      return {
        createClient: (_url, _key, opts) => {
          lastAuthHeader = opts?.global?.headers?.Authorization ?? null;
          return client;
        },
      };
    },
    fetch: async (url, init = {}) => {
      const parsedBody = init.body ? JSON.parse(init.body) : null;
      requests.push({ url, method: init.method || 'GET', headers: init.headers || {}, body: parsedBody });
      if (interactionResponder) {
        return interactionResponder(url, init, parsedBody, requests.length);
      }
      return {
        ok: true,
        json: async () => ({
          id: 'v1_int_1',
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Fixture reply' }] }],
        }),
      };
    },
  });

  return {
    requests,
    facStore,
    getLastAuthHeader: () => lastAuthHeader,
    call: async (payload = {}) =>
      serve(
        new Request('https://fixture.invalid', {
          method: 'POST',
          headers: { Authorization: 'Bearer user-jwt-token' },
          body: JSON.stringify({
            accountId: 'account',
            messages: [{ role: 'user', content: 'Fixture question' }],
            ...payload,
          }),
        }),
      ),
  };
}

function makeLdarHandler({ authorized = true } = {}) {
  let serve;
  const requests = [];
  const client = {
    auth: { getUser: async () => ({ data: { user: { id: 'fixture', email: 'owner@example.test' } } }) },
    from(table) {
      const singleValues = {
        users: authorized ? { id: 'fixture', email: 'owner@example.test', is_agency_owner: true } : null,
        accounts: { id: 'account', agencies: { owner_email: 'owner@example.test' } },
        facilities: { account_id: 'account' },
        agency_co_owners: null,
      };
      return {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => ({ data: singleValues[table] ?? null }),
      };
    },
  };
  const code = ts.transpileModule(
    readFileSync(new URL('../supabase/functions/ldar-observation-path/index.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  vm.runInNewContext(code, {
    exports: {}, Request, Response, TextEncoder, ReadableStream,
    console: { log() {}, error() {} },
    Deno: { env: { get: () => 'fixture' }, serve: (fn) => { serve = fn; } },
    require: (id) => {
      if (id === 'jsr:@supabase/functions-js/edge-runtime.d.ts') return {};
      assert.equal(id, 'npm:@supabase/supabase-js@2.49.1');
      return { createClient: () => client };
    },
    fetch: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      stops: [
                        { number: 1, label: 'Start', x: 0.1, y: 0.1 },
                        { number: 2, label: 'Combustor', x: 0.9, y: 0.9 },
                      ],
                      waypoints: [],
                      legend: {},
                    }),
                  },
                ],
              },
              finishReason: 'STOP',
            },
          ],
        }),
      };
    },
  });
  return {
    requests,
    call: async () =>
      serve(
        new Request('https://fixture.invalid', {
          method: 'POST',
          headers: { Authorization: 'Bearer fixture' },
          body: JSON.stringify({ facilityId: 'facility', imageBase64: 'Zml4dHVyZQ==' }),
        }),
      ),
  };
}

test('ai-assistant defaults to Gemini 4 Neon (medium) on Interactions API with built-in + custom tools and User-JWT', async () => {
  const h = makeAiAssistantHandler();
  const result = await h.call();
  assert.equal(result.status, 200);
  const sse = await result.text();
  assert.match(sse, /Fixture reply/);
  assert.match(sse, /"interactionId":"v1_int_1"/);
  assert.equal(h.getLastAuthHeader(), 'Bearer user-jwt-token');

  assert.equal(h.requests.length, 1);
  const req = h.requests[0];
  assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.equal(req.headers['Api-Revision'], '2026-05-20');
  assert.equal(req.body.model, 'gemini-4-neon');
  assert.deepEqual(req.body.generation_config, {
    thinking_level: 'medium',
    max_output_tokens: 32768,
  });

  const toolTypes = req.body.tools.map((t) => t.type);
  assert.ok(toolTypes.includes('google_search'));
  assert.ok(toolTypes.includes('url_context'));
  assert.ok(toolTypes.includes('google_maps'));
  assert.ok(toolTypes.includes('code_execution'));
});

for (const [selection, model, level, maxTokens] of [
  ['gemini-4-neon', 'gemini-4-neon', 'medium', 32768],
  ['gemini-4-neon-high', 'gemini-4-neon', 'high', 65536],
  ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'low', 32768],
  ['gemini-3.1-pro', 'gemini-4-neon', 'high', 65536],
  ['gemini-3.1-flash', 'gemini-4-neon', 'medium', 32768],
  ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'minimal', 8192],
]) {
  test(`ai-assistant ${selection} preserves model tier without custom sampling params`, async () => {
    const h = makeAiAssistantHandler();
    const res = await h.call({ model: selection });
    assert.equal(res.status, 200);
    const cfg = h.requests[0].body.generation_config;
    for (const k of ['temperature', 'top_p', 'top_k']) assert.equal(Object.hasOwn(cfg, k), false);
    assert.equal(h.requests[0].body.model, model);
    assert.deepEqual(cfg, { thinking_level: level, max_output_tokens: maxTokens });
  });
}

test('per-account AI access toggle enforces: admins on by default, users off by default, outsiders denied', async () => {
  // Outsider -> 403
  const outsider = makeAiAssistantHandler({ authorized: false });
  assert.equal((await outsider.call()).status, 403);
  assert.equal(outsider.requests.length, 0);

  // Regular user with default (false) -> 403
  const userOff = makeAiAssistantHandler({ role: 'user', aiEnabledForUsers: false });
  assert.equal((await userOff.call()).status, 403);
  assert.equal(userOff.requests.length, 0);

  // Regular user when toggled ON -> 200
  const userOn = makeAiAssistantHandler({ role: 'user', aiEnabledForUsers: true });
  assert.equal((await userOn.call()).status, 200);
  assert.equal(userOn.requests.length, 1);

  // Account admin with default (true) -> 200
  const adminOn = makeAiAssistantHandler({ role: 'account_admin', aiEnabledForAdmins: true });
  assert.equal((await adminOn.call()).status, 200);

  // Account admin when toggled OFF -> 403
  const adminOff = makeAiAssistantHandler({ role: 'account_admin', aiEnabledForAdmins: false });
  assert.equal((await adminOff.call()).status, 403);
  assert.equal(adminOff.requests.length, 0);
});

test('propose_changes dry-runs without mutating, approve_batch applies, and undo_batch restores pre-edit values', async () => {
  const h = makeAiAssistantHandler({
    interactionResponder: async (_url, _init, _body, callIdx) => {
      if (callIdx === 1) {
        return {
          ok: true,
          json: async () => ({
            id: 'v1_turn_1',
            status: 'requires_action',
            steps: [
              {
                type: 'function_call',
                id: 'fc-1',
                name: 'propose_changes',
                arguments: {
                  summary: 'Switch Grady County sites to semi-annual OGI',
                  operations: [
                    {
                      op: 'update',
                      table: 'facilities',
                      filters: [{ column: 'county', op: 'ilike', value: '%grady%' }],
                      patch: { ldar_survey_frequency: 'semi_annual' },
                    },
                  ],
                },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          id: 'v1_turn_2',
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Ready for your approval.' }] }],
        }),
      };
    },
  });

  // 1. Propose changes -> dry-run only, facility NOT modified yet
  const chatRes = await h.call({ messages: [{ role: 'user', content: 'Update Grady County to semi-annual' }] });
  assert.equal(chatRes.status, 200);
  const sseText = await chatRes.text();
  assert.match(sseText, /"type":"change_proposal"/);
  assert.equal(h.facStore[0].ldar_survey_frequency, 'quarterly', 'Dry-run must not mutate before user approves');

  // 2. Approve batch -> mutates facility
  const approveRes = await h.call({ action: 'approve_batch', batchId: 'batch-1' });
  assert.equal(approveRes.status, 200);
  const approveJson = await approveRes.json();
  assert.equal(approveJson.status, 'applied');
  assert.equal(approveJson.appliedCount, 1);
  assert.equal(h.facStore[0].ldar_survey_frequency, 'semi_annual');

  // 3. 1-Click Undo -> restores exact pre-edit value
  const undoRes = await h.call({ action: 'undo_batch', batchId: 'batch-1' });
  assert.equal(undoRes.status, 200);
  const undoJson = await undoRes.json();
  assert.equal(undoJson.status, 'rolled_back');
  assert.equal(undoJson.restoredCount, 1);
  assert.equal(h.facStore[0].ldar_survey_frequency, 'quarterly');
});

test('build_excel_dashboard launches Managed Agent (antigravity-preview-09-2026 + gemini-4-neon) and poll downloads .xlsx', async () => {
  const h = makeAiAssistantHandler({
    interactionResponder: async (url, init, body, callIdx) => {
      if (callIdx === 1) {
        return {
          ok: true,
          json: async () => ({
            id: 'v1_chat_1',
            status: 'requires_action',
            steps: [
              {
                type: 'function_call',
                id: 'fc-excel',
                name: 'build_excel_dashboard',
                arguments: {
                  title: 'Executive Compliance Dashboard',
                  filename: 'compliance-dashboard.xlsx',
                  instructions: 'Include KPI tab, county bar chart, and clickable links.',
                  datasets: [{ table: 'facilities', name: 'facilities' }],
                },
              },
            ],
          }),
        };
      }
      if (body?.agent === 'antigravity-preview-09-2026') {
        assert.equal(body.agent_config.model, 'gemini-4-neon');
        assert.equal(body.background, true);
        assert.ok(body.environment.sources.some((s) => s.target === '/workspace/data/facilities.json'));
        const facSource = body.environment.sources.find((s) => s.target === '/workspace/data/facilities.json');
        assert.match(facSource.content, /https:\/\/survey-route\.com\/app\?account=account&facility=fac-1/);
        return {
          ok: true,
          json: async () => ({ id: 'v1_agent_job', environment_id: 'env_123', status: 'in_progress' }),
        };
      }
      if (init.method === 'GET' && url.endsWith('/v1_agent_job')) {
        return {
          ok: true,
          json: async () => ({ id: 'v1_agent_job', environment_id: 'env_123', status: 'completed' }),
        };
      }
      if (url.includes('/environments/env_123/files?recursive=true')) {
        return {
          ok: true,
          json: async () => ({
            files: [{ type: 'FILE', path: 'workspace/output/compliance-dashboard.xlsx' }],
          }),
        };
      }
      if (url.includes('compliance-dashboard.xlsx?alt=media')) {
        return {
          ok: true,
          arrayBuffer: async () => new Uint8Array([80, 75, 3, 4]).buffer, // PK zip header
        };
      }
      return {
        ok: true,
        json: async () => ({
          id: 'v1_chat_2',
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Started Excel dashboard build.' }] }],
        }),
      };
    },
  });

  const chatRes = await h.call({ messages: [{ role: 'user', content: 'Build an Excel compliance dashboard' }] });
  assert.equal(chatRes.status, 200);
  const sse = await chatRes.text();
  assert.match(sse, /"type":"excel_job"/);
  assert.match(sse, /"interactionId":"v1_agent_job"/);

  const pollRes = await h.call({
    action: 'poll_excel_job',
    jobId: 'job-1',
    interactionId: 'v1_agent_job',
    filename: 'compliance-dashboard.xlsx',
  });
  assert.equal(pollRes.status, 200);
  const pollJson = await pollRes.json();
  assert.equal(pollJson.status, 'ready');
  assert.equal(pollJson.downloadUrl, 'https://storage.test/signed.xlsx');
  assert.equal(pollJson.sizeBytes, 4);
});

test('LDAR uses default sampling while preserving JSON schema and reasoning', async () => {
  const h = makeLdarHandler();
  const response = await h.call();
  assert.equal(response.status, 200);
  const { body, url } = h.requests[0];
  assert.ok(url.endsWith('/gemini-3.1-pro-preview:generateContent'));
  const config = body.generationConfig;
  for (const key of ['temperature', 'topP', 'topK']) assert.equal(Object.hasOwn(config, key), false);
  assert.deepEqual(config.thinkingConfig, { thinkingLevel: 'medium' });
  assert.equal(config.maxOutputTokens, 8192);
  assert.equal(config.responseMimeType, 'application/json');
  assert.ok(config.responseSchema.properties.stops);
  assert.equal(body.contents[0].parts[0].inlineData.data, 'Zml4dHVyZQ==');
});

test('ldar-observation-path still denies outsiders before Google', async () => {
  const h = makeLdarHandler({ authorized: false });
  assert.equal((await h.call()).status, 403);
  assert.equal(h.requests.length, 0);
});

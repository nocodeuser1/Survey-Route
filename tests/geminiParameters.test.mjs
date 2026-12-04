// Execute the deployed handler sources with in-memory auth/data and a fake
// Google transport. No Deno server, credentials, network or database needed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function handler(name, { authorized = true } = {}) {
  let serve;
  const requests = [];
  const client = {
    auth: { getUser: async () => ({ data: { user: { id: 'fixture', email: 'owner@example.test' } } }) },
    from(table) {
      const singleValues = {
        users: authorized ? { id: 'fixture', email: 'owner@example.test', is_agency_owner: true } : null,
        accounts: { id: 'account', agencies: { owner_email: 'owner@example.test' } },
        facilities: { account_id: 'account' },
        user_settings: null,
        agency_co_owners: null,
      };
      const listValues = {
        facilities: [],
        accounts: [],
        inspections: [],
        ldar_leaks: [],
        ldar_surveys: [],
        ldar_equipment_certifications: [],
        route_plans: [],
        home_base: [],
        survey_types: [],
        spcc_plans: [],
        facility_comments: [],
        inspection_item_followups: [],
      };
      assert.ok(
        Object.hasOwn(singleValues, table) || Object.hasOwn(listValues, table),
        `Unexpected table ${table}`,
      );
      return {
        select() { return this; },
        eq() { return this; },
        in() { return this; },
        is() { return this; },
        order() { return this; },
        limit() { return this; },
        maybeSingle: async () => ({ data: singleValues[table] ?? null }),
        then(resolve, reject) {
          return Promise.resolve({ data: listValues[table] ?? [] }).then(resolve, reject);
        },
      };
    },
  };
  const code = ts.transpileModule(readFileSync(new URL(`../supabase/functions/${name}/index.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, {
    exports: {}, Request, Response, TextEncoder, ReadableStream,
    console: { log() {}, error() {} },
    Deno: { env: { get: () => 'fixture' }, serve: fn => { serve = fn; } },
    require: id => {
      if (id === 'jsr:@supabase/functions-js/edge-runtime.d.ts') return {};
      assert.equal(id, 'npm:@supabase/supabase-js@2.49.1');
      return { createClient: () => client };
    },
    fetch: async (url, init) => {
      assert.match(url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\//);
      requests.push({ url, body: JSON.parse(init.body) });
      const content = name === 'ai-assistant' ? 'Fixture reply' : JSON.stringify({ stops: [{ number: 1, label: 'Start', x: .1, y: .1 }, { number: 2, label: 'Combustor', x: .9, y: .9 }], waypoints: [], legend: {} });
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: content }] }, finishReason: 'STOP' }] }) };
    },
  });
  const body = name === 'ai-assistant' ? { accountId: 'account', messages: [{ role: 'user', content: 'Fixture question' }] } : { facilityId: 'facility', imageBase64: 'Zml4dHVyZQ==' };
  return { requests, call: async (extra = {}) => serve(new Request('https://fixture.invalid', { method: 'POST', headers: { Authorization: 'Bearer fixture' }, body: JSON.stringify({ ...body, ...extra }) })) };
}

test('assistant defaults to Gemini 4 Neon with medium thinking', async () => {
  const h = handler('ai-assistant');
  const result = await h.call();
  assert.equal(result.status, 200);
  assert.match(await result.text(), /Fixture reply/);
  assert.equal(h.requests.length, 1);
  assert.ok(h.requests[0].url.endsWith('/gemini-4-neon:generateContent'));
  assert.deepEqual(h.requests[0].body.generationConfig, {
    maxOutputTokens: 32768,
    thinkingConfig: { thinkingLevel: 'medium' },
  });
});

for (const [selection, model, level, maxOutputTokens] of [
  ['gemini-4-neon', 'gemini-4-neon', 'medium', 32768],
  ['gemini-4-neon-high', 'gemini-4-neon', 'high', 65536],
  ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'low', 32768],
  ['gemini-3.1-pro', 'gemini-4-neon', 'high', 65536],
  ['gemini-3.1-flash', 'gemini-4-neon', 'medium', 32768],
  ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'minimal', 8192],
]) test(`assistant ${selection} uses default sampling and preserves tier`, async () => {
  const h = handler('ai-assistant');
  const result = await h.call({ model: selection });
  assert.equal(result.status, 200);
  assert.match(await result.text(), /Fixture reply/);
  assert.equal(h.requests.length, 1);
  assert.ok(h.requests[0].url.endsWith(`/${model}:generateContent`));
  const config = h.requests[0].body.generationConfig;
  for (const key of ['temperature', 'topP', 'topK']) assert.equal(Object.hasOwn(config, key), false);
  assert.deepEqual(config, { maxOutputTokens, thinkingConfig: { thinkingLevel: level } });
});

test('LDAR uses default sampling while preserving JSON schema and reasoning', async () => {
  const h = handler('ldar-observation-path');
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

for (const name of ['ai-assistant', 'ldar-observation-path']) test(`${name} still denies outsiders before Google`, async () => {
  const h = handler(name, { authorized: false });
  assert.equal((await h.call()).status, 403);
  assert.equal(h.requests.length, 0);
});

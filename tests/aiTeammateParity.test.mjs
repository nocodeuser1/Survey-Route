import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AI_TEAMMATE_TOOL_NAMES,
  AI_BUILTIN_TOOL_TYPES,
  SURVEY_ROUTE_AI_SKILLS,
  SURVEY_ROUTE_PAGE_GUIDES,
  DELIBERATE_AI_BOUNDARIES,
  getContextualSuggestedPrompts,
} from '../src/utils/aiTeammateSkills.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

test('every universal Account Manager tool & built-in tool is wired in ai-assistant', () => {
  const edgeSource = fs.readFileSync(
    path.join(repoRoot, 'supabase/functions/ai-assistant/index.ts'),
    'utf8',
  );

  assert.equal(AI_TEAMMATE_TOOL_NAMES.length, 6, 'Expected 6 universal Account Manager tools');
  assert.equal(AI_BUILTIN_TOOL_TYPES.length, 4, 'Expected 4 Gemini built-in tools');

  const toolsInSkillCards = new Set(SURVEY_ROUTE_AI_SKILLS.flatMap((cat) => cat.tools));

  for (const toolName of AI_TEAMMATE_TOOL_NAMES) {
    assert.ok(
      edgeSource.includes(`name: '${toolName}'`),
      `Missing CUSTOM_FUNCTION_TOOLS entry for tool "${toolName}"`,
    );
    assert.ok(
      edgeSource.includes(`fc.name === '${toolName}'`),
      `Missing execution handler for tool "${toolName}"`,
    );
    assert.ok(
      toolsInSkillCards.has(toolName),
      `Tool "${toolName}" is not listed in any SURVEY_ROUTE_AI_SKILLS category`,
    );
  }

  for (const builtinType of AI_BUILTIN_TOOL_TYPES) {
    assert.ok(
      edgeSource.includes(`type: '${builtinType}'`),
      `Missing built-in Gemini tool "${builtinType}" in INTERACTION_TOOLS`,
    );
  }
});

test('ai-assistant enforces User-JWT RLS (no service_role bypass) and blocks restricted tables', () => {
  const edgeSource = fs.readFileSync(
    path.join(repoRoot, 'supabase/functions/ai-assistant/index.ts'),
    'utf8',
  );

  assert.ok(
    !edgeSource.includes('SUPABASE_SERVICE_ROLE_KEY'),
    'ai-assistant must NEVER use SUPABASE_SERVICE_ROLE_KEY — all queries/writes must run under User-JWT RLS',
  );
  assert.ok(edgeSource.includes('Authorization: authHeader'));
  assert.ok(edgeSource.includes("'stripe_customers'"));
  assert.ok(edgeSource.includes("'signature_tokens'"));
  assert.ok(edgeSource.includes("'ai_enabled_for_admins'"));
  assert.ok(edgeSource.includes("'ai_enabled_for_users'"));
  assert.ok(edgeSource.includes('antigravity-preview-09-2026'));
  assert.ok(edgeSource.includes("model: 'gemini-4-neon'"));
});

test('App.tsx gates AI Account Manager with per-account toggles and handles Excel URL deep links', () => {
  const appSource = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8');

  assert.ok(appSource.includes('canUseAIAssistant'));
  assert.ok(appSource.includes('ai_enabled_for_admins'));
  assert.ok(appSource.includes('ai_enabled_for_users'));
  assert.ok(appSource.includes("params.get('facility')"));
  assert.ok(appSource.includes("params.get('modal')"));
  assert.ok(appSource.includes("action.kind === 'refresh_data'"));
});

test('AccountBrandingSettings exposes AI Account Manager admin/user access toggles', () => {
  const settingsSource = fs.readFileSync(
    path.join(repoRoot, 'src/components/AccountBrandingSettings.tsx'),
    'utf8',
  );

  assert.ok(settingsSource.includes('ai_enabled_for_admins'));
  assert.ok(settingsSource.includes('ai_enabled_for_users'));
  assert.ok(settingsSource.includes('Allow Account Admins'));
  assert.ok(settingsSource.includes('Allow Regular Users'));
});

test('contextual suggested prompts adapt to active view and mode', () => {
  const ldarPrompts = getContextualSuggestedPrompts('facilities', 'ldar');
  assert.equal(ldarPrompts.length, 4);
  assert.ok(ldarPrompts.some((p) => p.toLowerCase().includes('ldar')));

  const inspectionPrompts = getContextualSuggestedPrompts('facilities', 'spcc_inspection');
  assert.equal(inspectionPrompts.length, 4);
  assert.ok(inspectionPrompts.some((p) => p.toLowerCase().includes('finding')));

  const routePrompts = getContextualSuggestedPrompts('route-planning', 'all');
  assert.equal(routePrompts.length, 4);

  const settingsPrompts = getContextualSuggestedPrompts('settings', 'all');
  assert.equal(settingsPrompts.length, 4);

  assert.equal(SURVEY_ROUTE_AI_SKILLS.length, 4);
  assert.equal(SURVEY_ROUTE_PAGE_GUIDES.length, 4);
  assert.equal(DELIBERATE_AI_BOUNDARIES.length, 3);
});

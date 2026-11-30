import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AI_TEAMMATE_TOOL_NAMES,
  SURVEY_ROUTE_AI_SKILLS,
  SURVEY_ROUTE_PAGE_GUIDES,
  DELIBERATE_AI_BOUNDARIES,
  getContextualSuggestedPrompts,
} from '../src/utils/aiTeammateSkills.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

test('every canonical AI Teammate tool is declared, executed, and mapped to a skill category', () => {
  const edgeSource = fs.readFileSync(
    path.join(repoRoot, 'supabase/functions/ai-assistant/index.ts'),
    'utf8',
  );

  assert.equal(AI_TEAMMATE_TOOL_NAMES.length, 17, 'Expected 17 canonical AI Teammate tools');

  const toolsInSkillCards = new Set(SURVEY_ROUTE_AI_SKILLS.flatMap((cat) => cat.tools));

  for (const toolName of AI_TEAMMATE_TOOL_NAMES) {
    assert.ok(
      edgeSource.includes(`name: '${toolName}'`),
      `Missing FUNCTION_DECLARATIONS entry for tool "${toolName}" in supabase/functions/ai-assistant/index.ts`,
    );
    assert.ok(
      edgeSource.includes(`if (name === '${toolName}')`),
      `Missing executeToolCall handler for tool "${toolName}" in supabase/functions/ai-assistant/index.ts`,
    );
    assert.ok(
      toolsInSkillCards.has(toolName),
      `Tool "${toolName}" is not listed in any SURVEY_ROUTE_AI_SKILLS category`,
    );
  }
});

test('every AIUIAction kind is handled in src/App.tsx onExecuteUIAction', () => {
  const appSource = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8');

  const expectedActionKinds = [
    'refresh_data',
    'navigate_view',
    'filter_facilities_table',
    'open_facility',
    'open_hub',
    'build_route',
    'load_saved_route',
    'modify_current_route',
    'reset_route_status',
    'switch_account',
    'show_on_map',
  ];

  for (const kind of expectedActionKinds) {
    assert.ok(
      appSource.includes(`action.kind === '${kind}'`),
      `Missing UI action handler for kind "${kind}" in src/App.tsx`,
    );
  }

  for (const modal of ['ldar', 'spcc_plan', 'inspection_findings']) {
    assert.ok(
      appSource.includes(`action.modal === '${modal}'`),
      `Missing open_facility modal handler "${modal}" in src/App.tsx`,
    );
  }
});

test('edge function queries match live Supabase column names without stale aliases', () => {
  const edgeSource = fs.readFileSync(
    path.join(repoRoot, 'supabase/functions/ai-assistant/index.ts'),
    'utf8',
  );

  assert.ok(edgeSource.includes('site_visit_checklist_progress'));
  assert.ok(!edgeSource.includes('site_visit_checklist_template'));
  assert.ok(edgeSource.includes('berm_index'));
  assert.ok(!edgeSource.includes('berm_number'));
  assert.ok(edgeSource.includes('inspection_item_followups'));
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
  assert.ok(routePrompts.some((p) => p.toLowerCase().includes('route')));

  const settingsPrompts = getContextualSuggestedPrompts('settings', 'all');
  assert.equal(settingsPrompts.length, 4);

  assert.equal(SURVEY_ROUTE_AI_SKILLS.length, 4);
  assert.equal(SURVEY_ROUTE_PAGE_GUIDES.length, 4);
  assert.equal(DELIBERATE_AI_BOUNDARIES.length, 3);
});

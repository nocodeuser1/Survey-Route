/** LDAR walkthrough click-through in jsdom.
 * JSDOM_MODULE=/path/to/jsdom/lib/api.js node tests/ldarWalkthrough.integration.mjs
 * Renders the real tour and its LDAR screens with the app's real Supabase
 * client pointed at a fake server that records every request. Checks every
 * step's card, target and example records, the step events, keyboard and
 * external control, and that nothing can be written while the tour runs.
 * JSDOM has no layout, so target boxes are faked; App views are stand-ins.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const { JSDOM, VirtualConsole } = await import(process.env.JSDOM_MODULE || 'jsdom');
const out = await mkdtemp(join(tmpdir(), 'ldar-wt-'));

const app = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import LdarWalkthrough from './src/components/walkthrough/LdarWalkthrough';
import { LDAR_WALKTHROUGH_STEPS } from './src/components/walkthrough/ldarWalkthroughSteps';
import { supabase } from './src/lib/supabase';
import { isWalkthroughActive } from './src/lib/walkthroughMode';

window.qa.steps = LDAR_WALKTHROUGH_STEPS;
window.qa.supabase = supabase;
window.qa.isActive = isWalkthroughActive;
const realFacilities = [
  { id: 'real-1', name: 'Camino Real Pad', status: 'active', latitude: 35.1, longitude: -97.9 },
];
// Stand-ins for the App views the tour points at (facilities list, settings).
function AppViews({ scene }) {
  if (scene?.kind === 'notifications') return <div data-tour="ldar-notifications-matrix">matrix</div>;
  return (
    <div>
      <div role="tablist" aria-label="Survey mode">modes</div>
      <div data-tour="ldar-quick-filters">filters</div>
      <div data-tour="facilities-table">table</div>
    </div>
  );
}
function Harness() {
  const [on, setOn] = useState(true);
  const [scene, setScene] = useState(null);
  window.qa.scenes = window.qa.scenes || [];
  return (
    <div>
      <AppViews scene={scene} />
      {on && (
        <LdarWalkthrough
          accountId="acct-camino"
          userId="user-1"
          inspectorName="QA Presenter"
          facilities={realFacilities}
          onSceneChange={(s) => { window.qa.scenes.push(s.kind); setScene(s); }}
          onExit={() => { window.qa.exited = true; setOn(false); }}
        />
      )}
    </div>
  );
}
createRoot(document.getElementById('root')).render(<Harness />);
`;

await build({
  stdin: { contents: app, loader: 'jsx', resolveDir: root },
  outfile: join(out, 'app.js'),
  bundle: true,
  format: 'iife',
  jsx: 'automatic',
  logLevel: 'error',
  define: {
    'import.meta.env.VITE_SUPABASE_URL': '"https://qa-project.supabase.co"',
    'import.meta.env.VITE_SUPABASE_ANON_KEY': '"qa-anon-key"',
    'import.meta.env.DEV': 'false',
    'import.meta.env.PROD': 'true',
    'import.meta.env.MODE': '"production"',
  },
  loader: { '.png': 'dataurl', '.svg': 'dataurl', '.wasm': 'file', '.css': 'empty' },
  plugins: [{
    name: 'mock-contexts',
    setup(b) {
      b.onResolve({ filter: /\?(url|raw|worker)$/ }, a => ({ path: a.path, namespace: 'url' }));
      b.onLoad({ filter: /.*/, namespace: 'url' }, () => ({ loader: 'js', contents: 'export default "about:blank";' }));
      b.onResolve({ filter: /^mupdf/ }, a => ({ path: a.path, namespace: 'empty' }));
      b.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ loader: 'js', contents: 'export default {}; export const Document = {}; export const ColorSpace = {}; export const Matrix = {};' }));
      b.onResolve({ filter: /contexts\/(AccountContext|AuthContext|DarkModeContext)$|hooks\/useFacilityIdLabel$/ }, a => ({ path: a.path, namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, a => ({
        loader: 'js',
        contents: a.path.endsWith('AccountContext')
          ? `export const useAccount=()=>({isAgencyAdmin:true,accountRole:'account_admin',currentAccount:{id:'acct-camino',name:'Camino Resources'},allowedModes:null,canAccessMode:()=>true,canAccessTab:()=>true});
             export const getAccountDisplayName=(a)=>a?.name||''; export const ALL_APP_TAB_KEYS=[];`
          : a.path.endsWith('AuthContext')
            ? `export const useAuth=()=>({user:{id:'user-1',authUserId:'user-1',email:'qa@example.test',fullName:'QA Presenter',isAgencyOwner:true},supabaseUser:{id:'user-1',email:'qa@example.test'},loading:false});`
            : a.path.endsWith('DarkModeContext')
              ? `export const useDarkMode=()=>({darkMode:false,toggleDarkMode(){}});`
              : `export const useFacilityIdLabel=()=>({long:'Facility ID',short:'ID'});`,
      }));
    },
  }],
});

const requests = [];
const consoleErrors = [];
const vc = new VirtualConsole();
vc.on('error', (...a) => consoleErrors.push(a.map(String).join(' ')));
vc.on('jsdomError', e => consoleErrors.push('jsdomError: ' + (e?.message || e)));

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'https://app.survey-route.test/app',
  runScripts: 'outside-only',
  pretendToBeVisual: true,
  virtualConsole: vc,
});
const w = dom.window;
w.qa = {};
w.scrollTo = () => {};
w.Element.prototype.scrollIntoView = function () { w.qa.scrolled = (w.qa.scrolled || 0) + 1; };
w.matchMedia = q => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
w.HTMLCanvasElement.prototype.getContext = () => null;
w.DOMMatrix = class DOMMatrix { constructor() { this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0; } multiplySelf() { return this; } preMultiplySelf() { return this; } translate() { return this; } scale() { return this; } invertSelf() { return this; } };
w.Path2D = class Path2D { addPath() {} };
w.ImageData = class ImageData {};
w.URL.createObjectURL = () => 'blob:qa';
// jsdom has no layout: give tour targets a real-looking box so the spotlight runs.
const origRect = w.Element.prototype.getBoundingClientRect;
w.Element.prototype.getBoundingClientRect = function () {
  if (this.hasAttribute?.('data-tour') || this.getAttribute?.('aria-label') === 'Survey mode') {
    return { top: 120, left: 80, width: 520, height: 260, right: 600, bottom: 380, x: 80, y: 120, toJSON() {} };
  }
  return origRect.call(this);
};
// Fake Supabase: record everything, answer reads with empty lists.
w.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  const method = (init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
  requests.push({ method, url });
  const body = method === 'GET' || method === 'HEAD' ? '[]' : '{}';
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json', 'content-range': '0-0/0' } });
};
w.WebSocket = class { constructor() { setTimeout(() => this.onclose?.({ code: 1000 }), 0); } send() {} close() {} addEventListener() {} removeEventListener() {} };

const events = [];
w.addEventListener('sr:walkthrough-step', e => events.push(e.detail.id));

w.eval(await readFile(join(out, 'app.js'), 'utf8'));

const $ = s => w.document.querySelector(s);
const card = () => $('[data-walkthrough-card]');
const steps = w.qa.steps;
assert.ok(steps.length >= 20, 'steps loaded');
assert.equal(new Set(steps.map(s => s.id)).size, steps.length, 'step ids are unique');

async function waitFor(fn, ms = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await delay(50); }
  return fn();
}

const results = [];
assert.ok(await waitFor(() => card()), 'card renders');
assert.equal(w.qa.isActive(), true, 'read-only mode turns on with the tour');

for (let i = 0; i < steps.length; i++) {
  const s = steps[i];
  await waitFor(() => card()?.textContent.includes(s.title));
  const titleOk = !!card()?.textContent.includes(s.title);
  const sels = s.target ? (Array.isArray(s.target) ? s.target : [s.target]) : [];
  const found = sels.length ? !!(await waitFor(() => sels.some(sel => w.document.querySelector(sel)), 6000)) : true;
  // Spotlight hole: the dim layer with the outline, present only when a target box was found.
  const hole = sels.length ? !!(await waitFor(() => [...w.document.body.children].some(el => el.style?.outline?.includes('3px')), 2000)) : null;
  const bodyText = w.document.body.textContent;
  results.push({ i: i + 1, id: s.id, scene: s.scene.kind, titleOk, targetFound: found, spotlight: hole,
    examplePad: /Example Pad|EX-000|Example OGI/.test(bodyText) });
  const next = [...card().querySelectorAll('button')].find(b => /Next|Finish/.test(b.textContent));
  if (i < steps.length - 1) next.click();
}

// Back and keyboard
const back = () => [...card().querySelectorAll('button')].find(b => /Back/.test(b.textContent));
back().click();
await waitFor(() => card().textContent.includes(steps[steps.length - 2].title));
w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
await waitFor(() => card().textContent.includes(steps[steps.length - 1].title));
const keyNav = card().textContent.includes(steps[steps.length - 1].title);
// External control
w.dispatchEvent(new w.CustomEvent('sr:walkthrough-goto', { detail: { id: 'hub-dor' } }));
const gotoOk = !!(await waitFor(() => card().textContent.includes(steps.find(s => s.id === 'hub-dor').title)));
const resumeKey = w.sessionStorage.getItem('sr_walkthrough_ldar_step');

// Write guard while the tour is on.
const before = requests.length;
const sb = w.qa.supabase;
const ins = await sb.from('ldar_surveys').insert({ a: 1 }).select().single();
const upd = await sb.from('facilities').update({ name: 'x' }).eq('id', 'real-1');
const del = await sb.from('ldar_leaks').delete().eq('id', 'z');
const rpcW = await sb.rpc('complete_ldar_route_stop', {});
const rpcW2 = await sb.rpc('add_agency_co_owner', {});
const up = await sb.storage.from('ldar').upload('x.png', new w.Blob(['x']));
const fn = await sb.functions.invoke('send-email', { body: {} });
const writesDuring = requests.slice(before).filter(r => r.method !== 'GET' && r.method !== 'HEAD');
const rpcRead = await sb.rpc('get_account_team_members', {});
const readReq = requests.slice(before).find(r => r.url.includes('get_account_team_members'));

// Exit
const x = card().querySelector('button[aria-label="End walkthrough"]');
x.click();
await waitFor(() => w.qa.exited);
const flagAfter = w.qa.isActive();
const b2 = requests.length;
await sb.from('facilities').update({ name: 'y' }).eq('id', 'real-1');
const writeAfterExit = requests.slice(b2).some(r => r.method === 'PATCH');

// Any write the tour screens sent on their own during the whole run.
const tourWrites = requests.slice(0, before).filter(r => !['GET', 'HEAD'].includes(r.method) && !/\/auth\//.test(r.url));

console.table(results);
const exampleScenes = new Set(['hub', 'facility', 'survey', 'leak', 'bulk']);
for (const r of results) {
  assert.ok(r.titleOk, `step ${r.i} ${r.id}: card shows its title`);
  assert.ok(r.targetFound, `step ${r.i} ${r.id}: highlighted element exists`);
  if (r.spotlight !== null) assert.ok(r.spotlight, `step ${r.i} ${r.id}: spotlight drawn`);
  if (exampleScenes.has(r.scene)) assert.ok(r.examplePad, `step ${r.i} ${r.id}: example records shown`);
}
assert.equal(events.slice(0, steps.length).join(','), steps.map(s => s.id).join(','), 'sr:walkthrough-step fires for every step in order');
assert.ok(keyNav, 'arrow keys move the tour');
assert.ok(gotoOk, 'sr:walkthrough-goto jumps to a step');
assert.equal(resumeKey, 'hub-dor', 'current step is kept for a reload');
for (const [k, v] of Object.entries({ ins, upd, del, rpcW, rpcW2 })) assert.equal(v.error?.code, 'WALKTHROUGH', `${k} refused during the tour`);
assert.ok(up.error, 'storage upload refused during the tour');
assert.ok(fn.error, 'edge function refused during the tour');
assert.equal(writesDuring.length, 0, 'no write reached the network during the tour');
assert.ok(readReq && !rpcRead.error, 'read-only RPCs still run');
assert.deepEqual(tourWrites, [], 'tour screens sent no writes');
assert.equal(flagAfter, false, 'read-only mode ends with the tour');
assert.ok(writeAfterExit, 'writes work again after the tour');
const pageErrors = consoleErrors.filter(e => !/Not implemented: (HTMLCanvasElement|window.scrollTo|navigation)/.test(e));
assert.deepEqual(pageErrors, [], 'no page errors');
console.log(`LDAR walkthrough: ${results.length} steps passed`);
process.exit(0);

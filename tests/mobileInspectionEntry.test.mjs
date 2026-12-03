import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const routeMap = await readFile(new URL('../src/components/RouteMap.tsx', import.meta.url), 'utf8');
const drawer = await readFile(new URL('../src/components/MapLocationDrawer.tsx', import.meta.url), 'utf8');
const detailModal = await readFile(new URL('../src/components/FacilityDetailModal.tsx', import.meta.url), 'utf8');
const history = await readFile(new URL('../src/components/FacilityInspectionsManager.tsx', import.meta.url), 'utf8');

// assert.match prints the whole source file on failure; keep failures readable.
function assertSource(source, pattern, what) {
  assert.ok(pattern.test(source), `expected ${what} to match ${pattern}`);
}

// The map upgrade (9cfb34f) replaced the Leaflet marker popups with
// MapLocationDrawer. Its footer's primary action calls onLogSurveyOrInspect,
// and RouteMap decides there what that action opens.
test('map drawer primary action opens the inspection form and resumes a saved draft', () => {
  assertSource(
    drawer,
    /onClick=\{\(\) => onLogSurveyOrInspect\(selectedUnit\.facility, subFacilityNameForAction\)\}/,
    'MapLocationDrawer footer',
  );
  assertSource(
    routeMap,
    /effectiveKind === 'spcc_inspection'\) \{\s*const facInspections = inspectionsByFacilityId\.get\(fac\.id\) \|\| \[\];\s*const draft = facInspections\.find\(i => i\.status === 'draft'\) \|\| null;\s*openInspectionForm\(fac, \{ initialDraft: draft \}\);/,
    'RouteMap onLogSurveyOrInspect (spcc_inspection branch)',
  );
});

// The drawer replaced the old marker popup in 9cfb34f and briefly lost both
// of these; they are back in MapLocationDrawer's inspection-mode footer.
test('map drawer labels the inspection action by draft state', () => {
  assertSource(drawer, /Continue Inspection/, 'MapLocationDrawer');
  assertSource(drawer, /Add Inspection/, 'MapLocationDrawer');
  assertSource(routeMap, /inspectionSummaryFor=\{/, 'RouteMap drawer wiring');
});

test('map drawer offers inspection history separately from the inspection action', () => {
  assertSource(drawer, /Inspection History/, 'MapLocationDrawer');
  assertSource(routeMap, /onViewInspectionHistory=\{\(fac\) => setInspectionsListFacility\(fac\)\}/, 'RouteMap drawer wiring');
});

test('history actions hand off to one top-level inspection form instead of reopening details', () => {
  assertSource(routeMap, /onAddNewInspection=\{\(\) => \{\s*openInspectionForm\(inspectionsListFacility\)/, 'RouteMap history handoff');
  assertSource(routeMap, /<ModalPortal>\s*<InspectionForm/, 'RouteMap inspection form portal');
  assertSource(history, />\s*Add Inspection\s*</, 'FacilityInspectionsManager');
});

test('facility details offers continue-draft versus new inspection', () => {
  assertSource(
    detailModal,
    /inspections\.some\(\(inspection\) => inspection\.status === 'draft'\) \? 'Continue Draft' : 'New Inspection'/,
    'FacilityDetailModal inspections tab',
  );
});

test('facility-details inspection form is portaled above its details sheet', () => {
  assertSource(detailModal, /if \(showInspectionForm\) \{\s*return createPortal\(/, 'FacilityDetailModal');
  assertSource(detailModal, /<InspectionForm[\s\S]*document\.body,/, 'FacilityDetailModal');
});

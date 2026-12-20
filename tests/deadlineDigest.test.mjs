import assert from 'node:assert/strict';
import test from 'node:test';
import {
  planDigest,
  planDigestWithCatchUp,
  MAX_ROWS_PER_SECTION,
  isBiweeklyMonday,
  collectDeadlines,
  filterForRecipient,
  buildSections,
  facilityLink,
  renderDigestHtml,
  renderDigestSubject,
} from '../supabase/functions/_shared/deadlineDigest.ts';

test('schedule: every other Monday, 1st of month, nothing otherwise', () => {
  assert.equal(isBiweeklyMonday('2026-12-07'), true);
  assert.equal(isBiweeklyMonday('2026-12-14'), false);
  assert.equal(isBiweeklyMonday('2026-12-21'), true);
  assert.equal(isBiweeklyMonday('2026-11-23'), true);
  assert.equal(isBiweeklyMonday('2026-12-08'), false); // Tuesday
  assert.equal(planDigest('2026-12-03'), null);
  assert.equal(planDigest('2026-12-14'), null);
  assert.equal(planDigest('2026-12-07').kind, 'biweekly');
  assert.equal(planDigest('2027-01-01').kind, 'monthly');
  assert.equal(planDigest('2026-12-03', 'monthly').kind, 'monthly');
});

test('1st landing on a digest Monday sends only the monthly digest', () => {
  // 2027-02-01 is a Monday, 8 weeks after the 12/7 anchor.
  assert.equal(isBiweeklyMonday('2027-02-01'), true);
  assert.equal(planDigest('2027-02-01').kind, 'monthly');
});

test('monthly windows: this month on top, next month below', () => {
  const plan = planDigest('2027-01-01');
  assert.deepEqual(
    plan.sections.map((s) => [s.key, s.start, s.end]),
    [
      ['past_due', null, '2026-12-31'],
      ['this_month', '2027-01-01', '2027-01-31'],
      ['next_month', '2027-02-01', '2027-02-28'],
    ],
  );
  assert.equal(plan.dedupeKey, 'deadline_digest:monthly:2027-01');
});

test('biweekly window covers the next month', () => {
  const plan = planDigest('2026-12-07');
  const upcoming = plan.sections.find((s) => s.key === 'upcoming');
  assert.equal(upcoming.start, '2026-12-07');
  assert.equal(upcoming.end, '2027-01-06');
});

const facilities = [
  // New pad with no surveys: initial LDAR survey = IP + 90 days.
  { id: 'salt', name: 'Salt Plains 1WXH', status: 'active', first_prod_date: '2026-10-03' },
  // Routine schedule from last survey.
  { id: 'q', name: 'Quarterly Pad', status: 'active', ldar_survey_frequency: 'quarterly', ldar_last_survey_date: '2026-10-01', ldar_next_survey_due: '2026-12-30', first_prod_date: '2015-01-01', spcc_plan_url: 'x', spcc_pe_stamp_date: '2024-01-01', spcc_completion_type: 'internal', spcc_inspection_date: '2026-06-01' },
  { id: 'sold', name: 'Sold Pad', status: 'sold', ldar_next_survey_due: '2026-12-10' },
  { id: 'ex', name: 'Exempt Pad', status: 'active', ldar_survey_frequency: 'exempt', ldar_last_survey_date: '2026-01-01' },
];

test('collects initial and routine LDAR deadlines, skips sold and exempt', () => {
  const items = collectDeadlines({ facilities, ldarEnabled: true });
  const ldar = items.filter((i) => i.category === 'ldar');
  assert.deepEqual(ldar.map((i) => [i.facilityId, i.dueDate]), [
    ['q', '2026-12-30'],
    ['salt', '2027-01-01'],
  ]);
  assert.match(ldar.find((i) => i.facilityId === 'salt').title, /Initial LDAR survey/);
  assert.ok(!items.some((i) => i.facilityId === 'sold'));
  assert.ok(!items.some((i) => i.facilityId === 'ex' && i.category === 'ldar'));
});

test('SPCC plan and inspection deadlines follow the app rules', () => {
  const items = collectDeadlines({ facilities, ldarEnabled: false });
  const salt = items.filter((i) => i.facilityId === 'salt');
  assert.deepEqual(salt.map((i) => [i.category, i.dueDate]), [
    ['spcc_plan', '2027-04-03'],
    ['spcc_inspection', '2027-10-03'],
  ]);
  const q = items.filter((i) => i.facilityId === 'q');
  assert.deepEqual(q.map((i) => [i.category, i.dueDate]), [
    ['spcc_inspection', '2027-06-01'],
    ['spcc_plan', '2029-01-01'],
  ]);
  // Newer inspection record beats the manual date.
  const withInsp = collectDeadlines({
    facilities: [facilities[1]],
    ldarEnabled: false,
    latestInspectionAt: new Map([['q', '2026-08-15T15:00:00Z']]),
  });
  assert.equal(withInsp.find((i) => i.category === 'spcc_inspection').dueDate, '2027-08-15');
});

test('open leaks pick the current milestone', () => {
  const items = collectDeadlines({
    facilities,
    ldarEnabled: true,
    leaks: [
      { id: 'l1', facility_id: 'q', leak_tag_id: 'T-1', status: 'open', faar_due_date: '2026-12-12', final_repair_due_date: '2027-01-02' },
      { id: 'l2', facility_id: 'q', leak_tag_id: 'T-2', status: 'open', first_attempt_date: '2026-12-01', faar_due_date: '2026-12-12', final_repair_due_date: '2027-01-02' },
      { id: 'l3', facility_id: 'sold', leak_tag_id: 'T-3', status: 'open', faar_due_date: '2026-12-12' },
    ],
  });
  const leaks = items.filter((i) => i.key.startsWith('ldar_leak'));
  assert.deepEqual(leaks.map((i) => [i.title, i.dueDate]), [
    ['Leak T-1: First attempt at repair', '2026-12-12'],
    ['Leak T-2: Final repair', '2027-01-02'],
  ]);
});

test('empty lists produce no sections (so no email)', () => {
  const plan = planDigest('2026-12-07');
  assert.deepEqual(buildSections(plan, []), []);
  const farOut = collectDeadlines({ facilities: [facilities[1]], ldarEnabled: false });
  assert.deepEqual(buildSections(plan, farOut), []);
});

test('Salt Plains initial survey shows in the 12/7 digest and the 1/1 monthly', () => {
  const items = collectDeadlines({ facilities, ldarEnabled: true });
  const dec7 = buildSections(planDigest('2026-12-07'), items);
  assert.ok(dec7.find((s) => s.key === 'upcoming').items.some((i) => i.facilityId === 'salt'));
  const jan1 = buildSections(planDigest('2027-01-01'), items);
  assert.ok(jan1.find((s) => s.key === 'this_month').items.some((i) => i.facilityId === 'salt'));
});

test('past-due items show up front', () => {
  const items = collectDeadlines({ facilities, ldarEnabled: true });
  const sections = buildSections(planDigest('2027-01-04', 'biweekly'), items);
  assert.equal(sections[0].key, 'past_due');
  assert.deepEqual(sections[0].items.map((i) => i.facilityId), ['q', 'salt']);
  assert.match(renderDigestSubject(planDigest('2027-01-04', 'biweekly'), sections), /2 past due/);
});

test('recipient filters: categories and team scope', () => {
  const items = collectDeadlines({
    facilities: [
      { id: 'a', name: 'A', team_assignment: 1, first_prod_date: '2026-10-03' },
      { id: 'b', name: 'B', team_assignment: 2, first_prod_date: '2026-10-03' },
    ],
    ldarEnabled: true,
  });
  assert.ok(!filterForRecipient(items, { receive_spcc_reminders: false }, null).some((i) => i.category === 'spcc_plan'));
  const team1 = filterForRecipient(items, { notify_for_team_only: true, receive_ldar_reminders: true }, '1');
  assert.deepEqual([...new Set(team1.map((i) => i.facilityId))], ['a']);
});

test('every facility row links straight to the facility', () => {
  const items = collectDeadlines({ facilities, ldarEnabled: true });
  const plan = planDigest('2026-12-07');
  const sections = buildSections(plan, items);
  const salt = items.find((i) => i.facilityId === 'salt' && i.category === 'ldar');
  const link = facilityLink(salt, 'acct-1');
  assert.equal(link, 'https://survey-route.com/app?facility=salt&open=ldar&account=acct-1');
  const html = renderDigestHtml({ plan, sections, accountId: 'acct-1', accountName: 'Camino <Test>' });
  assert.ok(html.includes('href="https://survey-route.com/app?facility=salt&amp;open=ldar&amp;account=acct-1"'));
  assert.ok(html.includes('Camino &lt;Test&gt;'));
  for (const s of sections) for (const i of s.items) {
    if (i.facilityId) assert.ok(html.includes(`facility=${i.facilityId}&amp;`), i.key);
  }
});

test('a missed digest is made up for two days, then dropped', () => {
  assert.equal(planDigestWithCatchUp('2026-12-07').catchUp, false);
  const late = planDigestWithCatchUp('2026-12-08');
  assert.equal(late.kind, 'biweekly');
  assert.equal(late.catchUp, true);
  assert.equal(late.dedupeKey, 'deadline_digest:biweekly:2026-12-07'); // same key, so no double send
  assert.equal(late.today, '2026-12-08');
  assert.equal(planDigestWithCatchUp('2026-12-09').dedupeKey, 'deadline_digest:biweekly:2026-12-07');
  assert.equal(planDigestWithCatchUp('2026-12-10'), null);
  // The newest digest day wins: monthly on 1/1 beats the 12/21 Monday.
  assert.equal(planDigestWithCatchUp('2027-01-02').dedupeKey, 'deadline_digest:monthly:2027-01');
});

test('leaks and certifications link to the right screen', () => {
  const items = collectDeadlines({
    facilities,
    ldarEnabled: true,
    leaks: [{ id: 'l1', facility_id: 'q', leak_tag_id: 'T-1', status: 'open', faar_due_date: '2026-12-12' }],
    certs: [{ id: 'c1', name: 'OGI Camera', expiration_date: '2026-12-20' }],
  });
  assert.equal(facilityLink(items.find((i) => i.key === 'ldar_leak:l1'), 'a'), 'https://survey-route.com/app?facility=q&open=ldar_leaks&account=a');
  assert.equal(facilityLink(items.find((i) => i.key === 'ldar_cert:c1'), 'a'), 'https://survey-route.com/app?open=ldar_certs&account=a');
});

test('huge lists are capped so the email is not clipped', () => {
  const many = Array.from({ length: 400 }, (_, n) => ({
    id: `f${n}`, name: `Pad ${n}`, status: 'active', ldar_last_survey_date: '2026-10-01', ldar_next_survey_due: '2026-12-20',
  }));
  const plan = planDigest('2026-12-07');
  const sections = buildSections(plan, collectDeadlines({ facilities: many, ldarEnabled: true }));
  const html = renderDigestHtml({ plan, sections, accountId: 'a', accountName: 'Big' });
  assert.ok(html.includes(`${400 - MAX_ROWS_PER_SECTION} more not shown`));
  assert.ok(Buffer.byteLength(html) < 100_000, `email is ${Buffer.byteLength(html)} bytes`);
  assert.ok(html.includes('Manage these emails'));
});

test('LDAR items need the LDAR reminders opt-in; shut-in pads are skipped', () => {
  const items = collectDeadlines({
    facilities: [...facilities, { id: 'si', name: 'Shut-in Pad', status: 'shut_in', first_prod_date: '2026-10-03', ldar_next_survey_due: '2026-12-10' }],
    ldarEnabled: true,
  });
  assert.ok(!items.some((i) => i.facilityId === 'si'));
  assert.ok(!filterForRecipient(items, {}, null).some((i) => i.category === 'ldar'));
  assert.ok(filterForRecipient(items, { receive_ldar_reminders: true }, null).some((i) => i.category === 'ldar'));
  assert.ok(filterForRecipient(items, {}, null).some((i) => i.category === 'spcc_plan'));
});

test('non-admins only see the states and modes they were given', () => {
  const items = collectDeadlines({
    facilities: [
      { id: 'ok', name: 'OK Pad', state_code: 'ok', first_prod_date: '2026-10-03' },
      { id: 'tx', name: 'TX Pad', state_code: 'TX', first_prod_date: '2026-10-03' },
    ],
    ldarEnabled: true,
  });
  const prefs = { receive_ldar_reminders: true };
  const user = filterForRecipient(items, prefs, null, { isAdmin: false, allowedStates: ['OK'], allowedModes: ['ldar'] });
  assert.deepEqual([...new Set(user.map((i) => i.facilityId))], ['ok']);
  assert.deepEqual([...new Set(user.map((i) => i.category))], ['ldar']);
  const admin = filterForRecipient(items, prefs, null, { isAdmin: true, allowedStates: ['OK'], allowedModes: ['ldar'] });
  assert.equal(admin.length, items.length);
});

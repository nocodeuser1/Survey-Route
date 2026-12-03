import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { csvCell, toCsv } from '../src/utils/csv.ts';

// Small RFC 4180 parser, used to prove the output round-trips.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

test('csvCell quotes a name that contains a comma', () => {
  assert.equal(csvCell('Smith 1-23H, Tank Battery', { text: true }), '"Smith 1-23H, Tank Battery"');
});

test('csvCell doubles embedded quotes', () => {
  assert.equal(csvCell('A "B"', { text: true }), '"A ""B"""');
});

test('csvCell neutralises formula-leading text cells', () => {
  assert.equal(csvCell('=HYPERLINK("http://x","y")', { text: true }), '"\'=HYPERLINK(""http://x"",""y"")"');
  for (const lead of ['+', '-', '@', '\t', '\r']) {
    assert.equal(csvCell(`${lead}1`, { text: true }), `"'${lead}1"`);
  }
});

test('csvCell leaves non-text cells alone apart from quoting', () => {
  assert.equal(csvCell('1:30'), '"1:30"');
  assert.equal(csvCell('-0.50'), '"-0.50"');
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(undefined), '""');
  assert.equal(csvCell(12.5), '"12.5"');
});

test('toCsv rows with a comma name still parse back into 6 fields', () => {
  const rows = [
    ['Day-Stop-Facility', 'Facility Name', 'Arrival Time', 'Departure Time', 'Hrs:Min from Last Stop', 'Miles from Previous'],
    ['Day 1-Stop 1-Smith 1-23H, Tank Battery', 'Smith 1-23H, Tank Battery', '8:30 AM', '9:00 AM', '0:30', '12.40'],
    ['Day 1-Stop 2-=cmd|x', '=cmd|x', '9:15 AM', '9:45 AM', '0:15', '3.10'],
  ];
  const parsed = parseCsv(toCsv(rows, new Set([0, 1])));
  assert.equal(parsed.length, 3);
  for (const row of parsed) assert.equal(row.length, 6);
  assert.equal(parsed[1][1], 'Smith 1-23H, Tank Battery');
  assert.equal(parsed[2][1], "'=cmd|x");
  // Generated columns are not prefixed.
  assert.equal(parsed[1][4], '0:30');
});

test('route export uses the shared CSV serializer and escapes the HTML report', async () => {
  const source = await readFile(new URL('../src/components/ExportRoutes.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /row\.join\(','\)/);
  assert.match(source, /toCsv\(rows, new Set\(\[0, 1\]\)\)/);
  assert.match(source, /\$\{h\(facility\.name\)\}/);
  assert.doesNotMatch(source, /\$\{facility\.name\}/);
});

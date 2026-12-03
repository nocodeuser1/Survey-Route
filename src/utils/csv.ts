/**
 * Minimal CSV serialisation for exports (RFC 4180 quoting).
 * Pure, no imports, so node --test can load it directly.
 */

// Leading characters a spreadsheet may treat as a formula (OWASP CSV injection).
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * Quote one cell: wrap in double quotes and double any embedded quote.
 * `text: true` marks a free-text (user-entered) cell; one that starts with
 * = + - @ tab or CR gets a leading ' so Excel/Sheets show it as text instead
 * of evaluating it. Leave `text` off for app-generated numbers and times.
 */
export function csvCell(value: unknown, opts?: { text?: boolean }): string {
  let s = String(value ?? '');
  if (opts?.text && FORMULA_PREFIX.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/** Serialise rows; columns whose index is in `textCols` get the formula guard. */
export function toCsv(rows: unknown[][], textCols: ReadonlySet<number> = new Set()): string {
  return rows
    .map(row => row.map((cell, i) => csvCell(cell, { text: textCols.has(i) })).join(','))
    .join('\n');
}

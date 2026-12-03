/**
 * SPCC recertification PDF workflow.
 *
 * Three steps the UI orchestrates:
 *
 *   1. fetchTemplate()
 *      Pulls the bundled "Approval by Management" template from /public.
 *
 *   2. stampRecertificationPage(templateBytes, fields)
 *      Overlays Facility Name, Location, and Date onto the blank lines on
 *      the template. Field positions are discovered dynamically by reading
 *      the template's text-layer with pdfjs-dist and locating the labels
 *      "Facility Name:", "Location:", and "Date:" — so the template can be
 *      swapped out without re-calibrating coordinates.
 *
 *   3. replacePageInPDF(sourceBytes, pageIndex, replacementPageBytes)
 *      Swaps a single page of the existing SPCC plan PDF for the freshly
 *      stamped page produced by step 2. Returns the merged document bytes
 *      ready to upload back to the same Supabase Storage URL.
 *
 * The page-picker UI separately uses `findApprovalByManagementPageIndex` to
 * suggest which page of the source to replace.
 */

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { pdfjsDocumentDefaults } from './pdfjsDocumentDefaults';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

/** Bundled template lives in /public and is fetched with a relative URL. */
export const RECERTIFICATION_TEMPLATE_URL = '/spcc-recertification-template.pdf';

export interface RecertificationFieldValues {
  facilityName: string;
  /** Pre-formatted location string, e.g. "35.123456,-97.654321  |  Canadian County, OK" */
  location: string;
  /** Pre-formatted date string, e.g. "Apr 30, 2026" */
  date: string;
}

export interface FieldPosition {
  /** PDF points, bottom-left origin. Where the baseline of stamped text sits. */
  x: number;
  y: number;
}

/** Position of each label's stamping anchor on a single template page. */
export interface TemplateFieldPositions {
  facilityName: FieldPosition;
  location: FieldPosition;
  date: FieldPosition;
}

/** Fetch the bundled recertification template as bytes. */
export async function fetchTemplate(): Promise<ArrayBuffer> {
  const res = await fetch(RECERTIFICATION_TEMPLATE_URL);
  if (!res.ok) throw new Error(`Failed to fetch recertification template (${res.status})`);
  return res.arrayBuffer();
}

/**
 * Find the (x,y) baseline anchor for each fillable field on the template.
 *
 * Strategy: locate the label text item (e.g. "Facility Name:") and stamp
 * just to the right of it, on the same baseline. The X offset puts the
 * stamped text where the underline begins; the Y offset is zero (same
 * baseline as the label).
 *
 * pdfjs reports each text item with a `transform` matrix: [a,b,c,d,e,f]
 * where (e,f) is the position of the text in PDF points (bottom-left
 * origin) and `a` is the font scale. We pick the FIRST occurrence of each
 * label on the page since the template only renders each label once.
 */
export async function findTemplateFieldPositions(
  templateBytes: ArrayBuffer
): Promise<TemplateFieldPositions> {
  const pdf = await pdfjsLib.getDocument({ ...pdfjsDocumentDefaults, data: templateBytes.slice(0) }).promise;
  try {
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();

    const X_GAP_AFTER_LABEL = 10;
    const Y_BASELINE_NUDGE = 0;
    const DATE_FIXED_X_OFFSET_FROM_LABEL_LEFT = 36;

    type TextItem = { str: string; transform: number[]; width: number };
    const items = (content.items as unknown as TextItem[]).filter(it => typeof it.str === 'string');

    function findLabel(label: string): TextItem {
      const it = items.find(i => i.str.trim().startsWith(label));
      if (!it) {
        throw new Error(
          `Recertification template missing expected label "${label}". The template may have been replaced — re-run findTemplateFieldPositions after re-uploading.`
        );
      }
      return it;
    }

    const facilityNameItem = findLabel('Facility Name:');
    const locationItem = findLabel('Location:');
    const dateItem = findLabel('Date:');

    return {
      facilityName: {
        x: facilityNameItem.transform[4] + (facilityNameItem.width ?? 0) + X_GAP_AFTER_LABEL,
        y: facilityNameItem.transform[5] + Y_BASELINE_NUDGE,
      },
      location: {
        x: locationItem.transform[4] + (locationItem.width ?? 0) + X_GAP_AFTER_LABEL,
        y: locationItem.transform[5] + Y_BASELINE_NUDGE,
      },
      date: {
        x: dateItem.transform[4] + DATE_FIXED_X_OFFSET_FROM_LABEL_LEFT,
        y: dateItem.transform[5] + Y_BASELINE_NUDGE,
      },
    };
  } finally {
    await pdf.destroy().catch(() => {});
  }
}

function toWinAnsiSafe(text: string): string {
  return text
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
}

/**
 * Stamp the three values onto the template and return the resulting
 * single-page PDF as bytes.
 */
export async function stampRecertificationPage(
  templateBytes: ArrayBuffer,
  values: RecertificationFieldValues
): Promise<Uint8Array> {
  const positions = await findTemplateFieldPositions(templateBytes);

  const pdfDoc = await PDFDocument.load(templateBytes);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const page = pdfDoc.getPage(0);
  const pageWidth = page.getWidth();
  const RIGHT_MARGIN = 45;

  const COLOR = rgb(0, 0, 0);

  const drawFittedText = (rawText: string, x: number, y: number, baseSize: number) => {
    const safeText = toWinAnsiSafe(rawText);
    const maxWidth = Math.max(80, pageWidth - x - RIGHT_MARGIN);
    let size = baseSize;
    while (size > 6 && font.widthOfTextAtSize(safeText, size) > maxWidth) {
      size -= 0.5;
    }
    page.drawText(safeText, { x, y, size, font, color: COLOR });
  };

  drawFittedText(values.facilityName, positions.facilityName.x, positions.facilityName.y, 10);
  drawFittedText(values.location, positions.location.x, positions.location.y, 9);
  drawFittedText(values.date, positions.date.x, positions.date.y, 10);

  return pdfDoc.save();
}

/**
 * Replace a single page in `sourceBytes` with the (single-page) PDF in
 * `replacementPageBytes`. Returns the merged document bytes.
 *
 * `pageIndex` is 0-based.
 */
export async function replacePageInPDF(
  sourceBytes: ArrayBuffer,
  pageIndex: number,
  replacementPageBytes: Uint8Array
): Promise<Uint8Array> {
  const sourceDoc = await PDFDocument.load(sourceBytes);
  if (pageIndex < 0 || pageIndex >= sourceDoc.getPageCount()) {
    throw new Error(
      `Page index ${pageIndex + 1} is out of range for a ${sourceDoc.getPageCount()}-page document.`
    );
  }

  const replacementDoc = await PDFDocument.load(replacementPageBytes);
  if (replacementDoc.getPageCount() !== 1) {
    throw new Error(
      `Replacement PDF must have exactly 1 page, got ${replacementDoc.getPageCount()}.`
    );
  }

  const [copiedPage] = await sourceDoc.copyPages(replacementDoc, [0]);
  sourceDoc.removePage(pageIndex);
  sourceDoc.insertPage(pageIndex, copiedPage);

  return sourceDoc.save();
}

/**
 * Find the 0-based page index whose text contains "Approval by Management"
 * (case-insensitive). Returns null if not found.
 *
 * Used to auto-jump the page picker to the most likely target page so the
 * user only has to confirm.
 */
export async function findApprovalByManagementPageIndex(
  pdfBytes: ArrayBuffer
): Promise<number | null> {
  const pdf = await pdfjsLib.getDocument({ ...pdfjsDocumentDefaults, data: pdfBytes.slice(0) }).promise;
  try {
    const target = /approval by management/i;

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const pageText = (content.items as Array<{ str?: string }>)
        .map(it => it.str ?? '')
        .join(' ');
      if (target.test(pageText)) {
        return i - 1; // 0-based
      }
    }
    return null;
  } finally {
    await pdf.destroy().catch(() => {});
  }
}

/** Helper: format a date string for the PDF Date field (e.g. "Apr 30, 2026"). */
export function formatRecertificationDate(isoOrTimestamp: string): string {
  const m = isoOrTimestamp.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return isoOrTimestamp;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[parseInt(m[2], 10) - 1];
  const day = parseInt(m[3], 10);
  const year = parseInt(m[1], 10);
  return `${month} ${day}, ${year}`;
}

// `buildPlanFilename` lives in `../utils/spccPlans.ts` — it's a pure string
// helper, so it stays out of this PDF module to avoid pulling pdf-lib /
// pdfjs side effects into every consumer of the filename helper.

/**
 * Build the location string in Israel's exact format:
 *   `35.123456,-97.654321  |  Canadian County, OK`
 *
 * - lat/long: 6 decimal places
 * - separator: two spaces, pipe, two spaces
 * - county: title-case + " County" suffix appended (unless already present)
 * - state: 2-letter uppercase code
 *
 * Returns null when essential pieces are missing — caller should refuse to
 * stamp rather than ship a half-formed location.
 */
export function buildLocationString(opts: {
  latitude: number | string | null | undefined;
  longitude: number | string | null | undefined;
  county: string | null | undefined;
  stateCode: string | null | undefined;
}): string | null {
  const lat = Number(opts.latitude);
  const lng = Number(opts.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const stateRaw = (opts.stateCode || '').trim().toUpperCase();
  if (stateRaw.length !== 2) return null;

  const countyRaw = (opts.county || '').trim();
  if (!countyRaw) return null;

  // Strip a trailing " County" if already present, then re-append once.
  const countyBase = countyRaw.replace(/\s+county\s*$/i, '');
  const county = `${countyBase} County`;

  return `${lat.toFixed(6)},${lng.toFixed(6)}  |  ${county}, ${stateRaw}`;
}

/**
 * Management-signature stamping for SPCC plan PDFs.
 *
 * Stamps the user's saved signature image plus the PE-stamp date onto two
 * pages of an existing SPCC plan PDF:
 *
 *   §5.2  Approval by Management
 *         - "Signature:" line  → signature image
 *         - "Date:" line       → PE-stamp date (mm/dd/yy)
 *
 *   §5.3  Certification of the Applicability of the Substantial Harm Criteria
 *         - "Signature:" line  → signature image
 *         - "Date:" line       → PE-stamp date (mm/dd/yy)
 *
 * Pages are identified by content text (case-insensitive substring) so the
 * template's actual page numbers don't matter. Label positions on each page
 * are discovered with pdfjs' text-content extraction so we don't have to
 * hand-calibrate coordinates per template variant.
 *
 * Separate from `recertificationPDF.ts` because the recert flow REPLACES a
 * whole page with a fresh stamped page; the management-signature flow only
 * overlays a couple of marks on existing pages.
 */

import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { pdfjsDocumentDefaults } from './pdfjsDocumentDefaults';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

interface TextItem {
  str: string;
  transform: number[];
  width: number;
}

/** Find pages by content keywords. 0-based indices, null when not present. */
export async function findSignaturePagesInPDF(pdfBytes: ArrayBuffer): Promise<{
  managementApprovalIndex: number | null;
  substantialHarmIndex: number | null;
}> {
  const pdf = await pdfjsLib.getDocument({ ...pdfjsDocumentDefaults, data: pdfBytes.slice(0) }).promise;
  try {
    let mgmt: number | null = null;
    let harm: number | null = null;

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const pageText = (content.items as Array<{ str?: string }>)
        .map((it) => it.str ?? '')
        .join(' ');
      if (mgmt === null && /approval by management/i.test(pageText)) mgmt = i - 1;
      if (harm === null && /substantial harm criteria/i.test(pageText)) harm = i - 1;
      if (mgmt !== null && harm !== null) break;
    }
    return { managementApprovalIndex: mgmt, substantialHarmIndex: harm };
  } finally {
    await pdf.destroy().catch(() => {});
  }
}

/**
 * Pull the (x,y) baseline + width of a label on a specific page, or null
 * if the label isn't there. Uses pdfjs' text-content transform matrix:
 * transform[4]=x, transform[5]=y (PDF points, bottom-left origin).
 *
 * Tries three matching strategies in order so the function copes with
 * different SPCC plan templates:
 *   1. A single text item that starts with the label (e.g. "Signature: ___").
 *   2. A single text item whose trimmed value EQUALS the label
 *      (e.g. just "Signature:" with the underline rendered separately).
 *   3. Adjacent items whose concatenated value starts with the label
 *      (e.g. "Signature" + ":" split across font-run boundaries).
 *
 * The first match wins. Returns null if none of the strategies hit.
 */
async function findLabelAnchor(
  pdf: pdfjsLib.PDFDocumentProxy,
  pageNumOneBased: number,
  label: string,
): Promise<{ x: number; y: number; width: number; matchedStr: string } | null> {
  const page = await pdf.getPage(pageNumOneBased);
  const content = await page.getTextContent();
  const items = (content.items as unknown as TextItem[]).filter(
    (it) => typeof it.str === 'string',
  );
  const labelLower = label.toLowerCase();
  const labelLowerNoColon = labelLower.replace(/:\s*$/, '');

  // Strategy 1: single item starts with the label.
  const startsWith = items.find((i) =>
    i.str.trim().toLowerCase().startsWith(labelLower),
  );
  if (startsWith) {
    return {
      x: startsWith.transform[4],
      y: startsWith.transform[5],
      width: startsWith.width || 0,
      matchedStr: startsWith.str,
    };
  }

  // Strategy 2: single item equals the label (with or without the trailing colon).
  const equals = items.find((i) => {
    const t = i.str.trim().toLowerCase();
    return t === labelLower || t === labelLowerNoColon;
  });
  if (equals) {
    return {
      x: equals.transform[4],
      y: equals.transform[5],
      width: equals.width || 0,
      matchedStr: equals.str,
    };
  }

  // Strategy 3: adjacent items concatenated start with the label
  //   (e.g. "Signature" + ":" + " " split across runs).
  for (let i = 0; i < items.length; i++) {
    let combined = items[i].str.trim().toLowerCase();
    if (combined.length === 0) continue;
    let widthSum = items[i].width || 0;
    let combinedRaw = items[i].str;
    for (let j = i + 1; j < Math.min(i + 5, items.length); j++) {
      combined += items[j].str.trim().toLowerCase();
      widthSum += items[j].width || 0;
      combinedRaw += items[j].str;
      if (combined.startsWith(labelLower)) {
        return {
          x: items[i].transform[4],
          y: items[i].transform[5],
          width: widthSum,
          matchedStr: combinedRaw,
        };
      }
      // Stop expanding once we've outgrown the label length to keep it cheap.
      if (combined.length > labelLower.length + 4) break;
    }
  }

  return null;
}

/** `data:image/png;base64,...` → raw PNG bytes. */
function dataUrlToPngBytes(dataUrl: string): Uint8Array {
  const idx = dataUrl.indexOf(',');
  if (idx < 0) throw new Error('signature_data is not a data URL');
  const b64 = dataUrl.slice(idx + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * Thrown by stampManagementSignature when neither §5.2 nor §5.3 can be auto-
 * detected in the PDF and no manual overrides were supplied. Carries the same
 * message the function previously threw as a plain Error so callers that
 * surface err.message keep showing the same text. The callsite in
 * BermPlanCard checks `instanceof NoSignaturePagesFoundError` to offer the
 * manual page-picker fallback rather than match on the message string.
 */
export class NoSignaturePagesFoundError extends Error {
  constructor() {
    super(
      'Neither the Approval by Management page (§5.2) nor the Substantial Harm Criteria page (§5.3) was found in this PDF.',
    );
    this.name = 'NoSignaturePagesFoundError';
  }
}

/** ISO YYYY-MM-DD → "mm/dd/yy" matching Israel's hand-written sample. */
export function formatPeDateShort(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso;
  return `${m[2]}/${m[3]}/${m[1].slice(2)}`;
}

/**
 * Stamp signature + PE-stamp date onto §5.2 and §5.3 of an SPCC plan PDF.
 * Returns the merged bytes ready to re-upload to Supabase Storage.
 *
 * Calibration notes:
 *   - SIG_WIDTH/HEIGHT picked so the saved signature fits within the
 *     underline width without overflow on either page. 110×22 is the same
 *     ratio inspections use.
 *   - X gaps after each label match the recertification template's
 *     calibration pass (~6pt). Tweak per-template if the line doesn't
 *     line up — the position function returns the underline start.
 *   - Y nudge raises the signature image so its baseline sits on the
 *     underline rather than on top of it (PNG images draw bottom-up).
 */
export async function stampManagementSignature(opts: {
  sourcePdfBytes: ArrayBuffer;
  signatureDataUrl: string;
  peStampDateIso: string; // YYYY-MM-DD
  /**
   * Optional 0-based page indices to use instead of auto-detection. Supplied
   * by the manual page-picker fallback in BermPlanCard when text-based
   * detection can't find §5.2/§5.3 (added 2026-05-22). When provided, both
   * fields override the corresponding auto-detected value:
   *   - undefined or absent → auto-detect for that section as before
   *   - null               → explicitly skip stamping that section
   *   - number             → use this 0-based page index
   * If at least one override is a non-null number we trust the user and
   * skip the "neither page found" guard — the user has explicitly pointed
   * at a page.
   */
  overrides?: {
    managementApprovalIndex?: number | null;
    substantialHarmIndex?: number | null;
  };
}): Promise<Uint8Array> {
  const { sourcePdfBytes, signatureDataUrl, peStampDateIso, overrides } = opts;
  const dateLabel = formatPeDateShort(peStampDateIso);

  // If the caller provided overrides, honor them; only run auto-detection for missing fields.
  let pages: { managementApprovalIndex: number | null; substantialHarmIndex: number | null };
  if (overrides) {
    const needsAuto =
      overrides.managementApprovalIndex === undefined ||
      overrides.substantialHarmIndex === undefined;
    const auto = needsAuto
      ? await findSignaturePagesInPDF(sourcePdfBytes)
      : { managementApprovalIndex: null, substantialHarmIndex: null };
    pages = {
      managementApprovalIndex:
        overrides.managementApprovalIndex === undefined
          ? auto.managementApprovalIndex
          : overrides.managementApprovalIndex,
      substantialHarmIndex:
        overrides.substantialHarmIndex === undefined
          ? auto.substantialHarmIndex
          : overrides.substantialHarmIndex,
    };
  } else {
    pages = await findSignaturePagesInPDF(sourcePdfBytes);
  }

  if (pages.managementApprovalIndex === null && pages.substantialHarmIndex === null) {
    throw new NoSignaturePagesFoundError();
  }

  // Two doc handles: pdfjs for text-position scanning, pdf-lib for stamping.
  const pdfjsDoc = await pdfjsLib.getDocument({ ...pdfjsDocumentDefaults, data: sourcePdfBytes.slice(0) }).promise;
  const pdfDoc = await PDFDocument.load(sourcePdfBytes);
  const sigImage = await pdfDoc.embedPng(dataUrlToPngBytes(signatureDataUrl));
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  // Width is fixed so the signature fits inside the underline; height is
  // derived from the source PNG's natural aspect ratio so the signature isn't
  // squashed or stretched. Cap the height so a very tall signature (e.g. one
  // with a big looped descender) doesn't overrun the row above.
  // Sized up 30% from the original 110×32 baseline per Israel — the stamped
  // signature was reading too small relative to the printed name below it.
  const SIG_WIDTH = 143;
  const SIG_MAX_HEIGHT = 42;
  const sigAspect = sigImage.height / sigImage.width;
  let SIG_HEIGHT = SIG_WIDTH * sigAspect;
  let SIG_DRAW_WIDTH = SIG_WIDTH;
  if (SIG_HEIGHT > SIG_MAX_HEIGHT) {
    SIG_HEIGHT = SIG_MAX_HEIGHT;
    SIG_DRAW_WIDTH = SIG_MAX_HEIGHT / sigAspect;
  }
  const SIG_X_GAP = 6;
  const SIG_VERTICAL_NUDGE = -9; // negative = lower; tunes baseline alignment (Israel: down 5pt from -4)
  const DATE_X_GAP = 6;
  const DATE_FONT_SIZE = 10;

  let stampsApplied = 0;
  const missReport: string[] = [];

  const stampPage = async (zeroBasedIndex: number, sectionLabel: string) => {
    const page = pdfDoc.getPage(zeroBasedIndex);
    const sigPos = await findLabelAnchor(pdfjsDoc, zeroBasedIndex + 1, 'Signature:');
    const datePos = await findLabelAnchor(pdfjsDoc, zeroBasedIndex + 1, 'Date:');

    // Two distinct page layouts exist in real SPCC plans:
    //
    //   STACKED (§5.2 Approval by Management): "Signature:" sits on its own
    //     line; "Date:" is a separate row well below it. The matched text
    //     items for each label typically include the underline as part of the
    //     same text run (e.g. "Date: __________"), so we can compute an
    //     underline midpoint by splitting that item proportionally.
    //
    //   INLINE (§5.3 Substantial Harm Criteria): "Signature:" and "Date:" are
    //     on the SAME line, with the underlines drawn as separate graphics
    //     (not as text characters). The matched item for each is just the
    //     label by itself, so the proportional-split trick is useless — we
    //     have to derive each underline's extent from the surrounding layout
    //     instead.
    //
    // Detect inline layout by checking whether Signature and Date were
    // matched on (approximately) the same baseline, with Date to the right
    // of Signature.
    const inlineLayout =
      sigPos !== null &&
      datePos !== null &&
      Math.abs(sigPos.y - datePos.y) < 5 &&
      datePos.x > sigPos.x;

    const pageWidth = page.getWidth();
    const PAGE_RIGHT_PADDING = 60; // approx page-right margin in points

    if (sigPos) {
      let drawX: number;
      if (inlineLayout) {
        // Signature underline runs from just past sigPos to just before the
        // Date label. Center the stamp on that span.
        const ulStart = sigPos.x + sigPos.width + 2;
        const ulEnd = datePos!.x - 4;
        drawX = (ulStart + ulEnd) / 2 - SIG_DRAW_WIDTH / 2;
      } else {
        // Stacked layout: original behavior — sit on the underline starting
        // right after the label. The signature visually anchors to the
        // line's left side, which is how it had been signed by hand on the
        // calibration sample.
        drawX = sigPos.x + sigPos.width + SIG_X_GAP;
      }
      page.drawImage(sigImage, {
        x: drawX,
        y: sigPos.y + SIG_VERTICAL_NUDGE,
        width: SIG_DRAW_WIDTH,
        height: SIG_HEIGHT,
      });
      stampsApplied++;
    } else {
      missReport.push(`${sectionLabel}: "Signature:" label not found`);
    }

    if (datePos) {
      const dateTextWidth = font.widthOfTextAtSize(dateLabel, DATE_FONT_SIZE);
      let drawX: number;

      if (inlineLayout) {
        // Date underline runs from just past datePos to the page right
        // margin. Center the date text on that span.
        const ulStart = datePos.x + datePos.width + 2;
        const ulEnd = pageWidth - PAGE_RIGHT_PADDING;
        drawX = (ulStart + ulEnd) / 2 - dateTextWidth / 2;
      } else {
        // Stacked layout: if the matched item also contains the underline
        // (e.g. "Date: __________"), proportionally split the item width to
        // find the underline midpoint and center on it. Otherwise fall back
        // to placing the date just past the label.
        const matchedStr = datePos.matchedStr;
        const labelIdx = matchedStr.toLowerCase().indexOf('date:');
        const afterLabel =
          labelIdx >= 0 ? matchedStr.slice(labelIdx + 'date:'.length) : '';
        const hasUnderline =
          afterLabel.length > 2 && /[_\s]/.test(afterLabel);

        drawX = datePos.x + datePos.width + DATE_X_GAP;
        if (hasUnderline) {
          const probeSize = 10;
          const labelWidthProbe = font.widthOfTextAtSize(
            matchedStr.slice(0, labelIdx + 'date:'.length + 1),
            probeSize,
          );
          const fullWidthProbe = font.widthOfTextAtSize(matchedStr, probeSize);
          const labelProp = fullWidthProbe > 0 ? labelWidthProbe / fullWidthProbe : 0.25;
          const labelActualWidth = datePos.width * labelProp;
          const underlineStartX = datePos.x + labelActualWidth;
          const underlineWidth = datePos.width - labelActualWidth;
          const underlineMidX = underlineStartX + underlineWidth / 2;
          drawX = underlineMidX - dateTextWidth / 2;
        }
      }

      page.drawText(dateLabel, {
        x: drawX,
        y: datePos.y,
        size: DATE_FONT_SIZE,
        font,
      });
      stampsApplied++;
    } else {
      missReport.push(`${sectionLabel}: "Date:" label not found`);
    }

    if (!sigPos || !datePos) {
      // Dump the first chunk of text items so the user can paste the console
      // output back and we can calibrate to whatever the template actually
      // uses. Cheap to log; only fires on misses.
      try {
        const p = await pdfjsDoc.getPage(zeroBasedIndex + 1);
        const content = await p.getTextContent();
        const items = (content.items as Array<{ str?: string }>)
          .map((it) => (it.str ?? '').trim())
          .filter((s) => s.length > 0)
          .slice(0, 80);
        // eslint-disable-next-line no-console
        console.warn(
          `[managementSignaturePDF] ${sectionLabel} (page ${zeroBasedIndex + 1}) — labels missed. First text items:`,
          items,
        );
      } catch {
        /* logging best-effort */
      }
    }
  };

  try {
    if (pages.managementApprovalIndex !== null) {
      await stampPage(pages.managementApprovalIndex, '§5.2 Approval by Management');
    }
    if (pages.substantialHarmIndex !== null) {
      await stampPage(pages.substantialHarmIndex, '§5.3 Substantial Harm Criteria');
    }
  } finally {
    await pdfjsDoc.destroy().catch(() => {});
  }

  if (stampsApplied === 0) {
    throw new Error(
      `Couldn't find any "Signature:" or "Date:" labels on §5.2 or §5.3 of this PDF, so nothing was stamped. The template may differ from the expected layout. Details: ${missReport.join('; ')}. Open the browser console for the list of text items extracted from the matched pages.`,
    );
  }

  return pdfDoc.save();
}

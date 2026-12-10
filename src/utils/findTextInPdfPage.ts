import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

/**
 * Find the bounding box of a target string inside a single PDF page's text
 * content, normalized to 0..1 against the page viewport (top-left origin to
 * match the LDAR editor's coordinate system).
 *
 * Used by the LDAR editor to locate "FACILITY SITE PLAN" inside the title
 * block of the source PDF so an overlay can cover it and substitute
 * "LDAR OBSERVATION PLAN" in the exported version.
 *
 * Returns null if the text isn't found in a single pdfjs text item. We
 * don't currently support multi-item matches because real-world title
 * blocks have "FACILITY SITE PLAN" rendered as one drawing-call.
 *
 * @param pdfPage    A pdfjs PDFPageProxy (already loaded).
 * @param searchText Case-insensitive substring to find.
 */
export interface TextBoundingBox {
  /** Normalized 0..1 with origin at top-left of the page. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** The actual text the match was found in (may be a longer string
   *  containing the search substring). */
  matchedText: string;
}

export async function findTextInPdfPage(
  pdfPage: pdfjsLib.PDFPageProxy,
  searchText: string,
): Promise<TextBoundingBox | null> {
  const viewport = pdfPage.getViewport({ scale: 1 });
  const textContent = await pdfPage.getTextContent();
  const target = searchText.toLowerCase().trim();
  if (!target) return null;

  for (const raw of textContent.items as Array<Record<string, unknown>>) {
    const str = typeof raw.str === 'string' ? raw.str : '';
    const transform = raw.transform as number[] | undefined;
    if (!str || !transform || transform.length < 6) continue;
    if (!str.toLowerCase().includes(target)) continue;
    return textItemToBoundingBox(raw, transform, str, viewport);
  }

  return null;
}

/**
 * Find a date value in the bottom portion of the page, matching common
 * formats (`M/D/YY`, `MM/DD/YYYY`, etc). Used to locate the "DATE:" value
 * cell of the title block so the export can substitute today's date.
 *
 * Restricted to the bottom 30% of the page by default — most facility
 * site plans have date cells in the title block at the very bottom, and
 * limiting the search prevents false positives from other dates that
 * might appear elsewhere on the page.
 */
export async function findDateInPdfPage(
  pdfPage: pdfjsLib.PDFPageProxy,
  options: { minNormalizedY?: number } = {},
): Promise<TextBoundingBox | null> {
  const minY = options.minNormalizedY ?? 0.7;
  const viewport = pdfPage.getViewport({ scale: 1 });
  const textContent = await pdfPage.getTextContent();
  // Match standalone date cells ("6/5/26", "3-24-2023") as well as combined
  // "DATE: 10/25/21" single-item cells in CAD title blocks.
  const datePattern = /^\s*(date\s*:?\s*)?((\d{1,2})[/-](\d{1,2})[/-](\d{2,4}))\s*$/i;

  for (const raw of textContent.items as Array<Record<string, unknown>>) {
    const str = typeof raw.str === 'string' ? raw.str : '';
    const transform = raw.transform as number[] | undefined;
    if (!str || !transform || transform.length < 6) continue;
    const m = str.match(datePattern);
    if (!m) continue;
    const prefix = m[1] || '';
    const dateOnly = m[2];
    const box = textItemToBoundingBox(raw, transform, str, viewport);
    // Only accept matches in the bottom band — title-block dates only.
    const normalizedBaseline = box.y + box.h * 0.85;
    if (normalizedBaseline < minY) continue;
    if (prefix.length > 0 && str.trim().length > 0) {
      const ratio = prefix.trimStart().length / str.trim().length;
      const shiftX = box.w * ratio;
      return {
        x: box.x + shiftX,
        y: box.y,
        w: Math.max(0.01, box.w - shiftX),
        h: box.h,
        matchedText: dateOnly,
      };
    }
    return { ...box, matchedText: dateOnly };
  }
  return null;
}

/**
 * Shared helper: convert a pdfjs text item into a normalized 0..1
 * bounding box with origin at the page's top-left.
 *
 * The Y math is the tricky bit. pdfjs reports `transform[5]` (ty) as the
 * BASELINE position in PDF coords (origin bottom-left, Y axis up).
 * `item.height` (or |scaleY|) is the typographic height of the glyphs.
 * To convert to image coords (origin top-left, Y axis down):
 *   imageY_baseline = viewport.height - ty
 *   imageY_top_of_text = imageY_baseline - itemHeight
 *
 * Earlier this function used `viewport.height - ty - itemHeight * 0.15`
 * which placed the rect's TOP near the BASELINE — then the height
 * (1.2 * itemHeight) extended downward and covered the line below.
 * The fix is conceptually trivial: subtract the full itemHeight to
 * land at the actual top of the text, with a small bleed for ascenders.
 */
function multiplyMatrix(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function textItemToBoundingBox(
  raw: Record<string, unknown>,
  transform: number[],
  str: string,
  viewport: { width: number; height: number; transform?: number[] },
): TextBoundingBox {
  // Project PDF user-space text matrix through viewport.transform when available
  // so rotated pages (/Rotate 90 / 270) and shifted CropBoxes land accurately.
  const vTransform = Array.isArray(viewport.transform) && viewport.transform.length >= 6
    ? viewport.transform
    : [1, 0, 0, -1, 0, viewport.height];
  const mat = multiplyMatrix(vTransform, transform);

  const glyphScale = Math.hypot(mat[2], mat[3]) || Math.hypot(mat[0], mat[1]) || 12;
  const vx = mat[4];
  const vy = mat[5];
  const itemHeight =
    typeof raw.height === 'number' && raw.height > 0 ? raw.height : glyphScale;
  const itemWidth =
    typeof raw.width === 'number' && raw.width > 0
      ? raw.width
      : str.length * itemHeight * 0.55;

  // `vy` is the baseline in top-left viewport coords (Y down).
  const baselineImgY = vy;
  const topImgY = baselineImgY - itemHeight - itemHeight * 0.05;
  const coverH = itemHeight * 1.15;

  return {
    x: vx / viewport.width,
    y: topImgY / viewport.height,
    w: itemWidth / viewport.width,
    h: coverH / viewport.height,
    matchedText: str,
  };
}

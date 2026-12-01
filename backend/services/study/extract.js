// Text extraction for uploaded study materials.
//
//   PDF with a text layer → pdfjs reads each page's text (free, no AI).
//   Scanned PDF pages / photos → the model reads the image (ocr.js).
//
// Pages whose text layer has fewer than MIN_TEXT_CHARS characters are
// treated as scanned and sent to OCR (up to MAX_OCR_PAGES per file).

export const MIN_TEXT_CHARS = 30;

/** Collapse runs of spaces/blank lines; keep single newlines for structure. */
export function normalizeText(s) {
  return String(s ?? '')
    .replace(/\r/g, '')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

let pdfjsPromise = null;
function loadPdfjs() {
  // Lazy: only paid for when a PDF is actually processed.
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

/**
 * Text of every page of a PDF.
 * @param {Buffer|Uint8Array} buffer
 * @param {{ maxPages?: number }} opts
 * @returns {Promise<{ pageCount: number, pages: string[] }>}  pages[i] = text of page i+1
 * @throws  Error with code 'BAD_PDF' or 'TOO_MANY_PAGES'
 */
export async function extractPdfPages(buffer, { maxPages = Infinity } = {}) {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    await task.destroy();
    throw Object.assign(new Error('Not a readable PDF'), { code: 'BAD_PDF', cause: err });
  }
  try {
    if (doc.numPages > maxPages) {
      throw Object.assign(new Error(`PDF has ${doc.numPages} pages`), { code: 'TOO_MANY_PAGES', pageCount: doc.numPages });
    }
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        text += item.str;
        text += item.hasEOL ? '\n' : ' ';
      }
      pages.push(normalizeText(text));
      page.cleanup();
    }
    return { pageCount: doc.numPages, pages };
  } finally {
    await task.destroy();   // frees the document and its worker (pdfjs v6)
  }
}

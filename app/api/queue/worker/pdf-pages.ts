/**
 * Text of a PDF, one entry per page that has any. Replaces LangChain's
 * PDFLoader, whose package pulled in dozens of unused integrations and their
 * security advisories. Same pdf.js build, options and line-break rule.
 */
export interface PdfPage {
  pageNumber: number;
  text: string;
}

interface TextItem {
  str?: string;
  transform: number[];
}

export async function loadPdfPages(buffer: Buffer): Promise<PdfPage[]> {
  const pdfjs = await import('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');
  const { getDocument } = pdfjs.default ?? pdfjs;

  const pdf = await getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
    // An uploaded PDF must not be able to run code through a crafted font.
    isEvalSupported: false,
    useSystemFonts: true,
  }).promise;

  try {
    const pages: PdfPage[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const { items } = (await page.getTextContent()) as { items: TextItem[] };
      if (items.length === 0) continue;

      let lastY: number | undefined;
      let text = '';
      for (const item of items) {
        if (item.str === undefined) continue;
        const y = item.transform[5];
        text += !lastY || lastY === y ? item.str : `\n${item.str}`;
        lastY = y;
      }
      pages.push({ pageNumber, text });
    }
    return pages;
  } finally {
    await pdf.destroy();
  }
}

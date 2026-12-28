import { PDFDocument } from "pdf-lib";
import { createCanvas } from "@napi-rs/canvas";

export type ExtractedBlockType =
  | "heading"
  | "paragraph"
  | "table"
  | "figure"
  | "toc"
  | "reference"
  | "front_matter";

export type ExtractedBlock = {
  type: ExtractedBlockType;
  page: number;
  sectionPath: string;
  figureNumber?: number;
  caption?: string;
  markdown: string;
  validated: boolean;
  validationWarnings: string[];
};

export type PageText = {
  page: number;
  text: string;
};

const ALLOWED_TYPES = new Set<ExtractedBlockType>([
  "heading",
  "paragraph",
  "table",
  "figure",
  "toc",
  "reference",
  "front_matter",
]);

export function validateExtractedBlocks(
  value: unknown,
  pageTextByPage: Map<number, string>,
): ExtractedBlock[] {
  if (!Array.isArray(value)) {
    throw new Error("Layout extraction returned invalid JSON: expected an array");
  }

  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object") {
      throw new Error(`Layout extraction block ${index + 1} is invalid`);
    }
    const block = raw as Record<string, unknown>;
    if (
      typeof block.type !== "string" ||
      !ALLOWED_TYPES.has(block.type as ExtractedBlockType)
    ) {
      throw new Error(`Layout extraction block ${index + 1} has invalid type`);
    }
    if (
      typeof block.page !== "number" ||
      !Number.isInteger(block.page) ||
      block.page < 1
    ) {
      throw new Error(`Layout extraction block ${index + 1} has invalid page`);
    }
    if (typeof block.markdown !== "string" || block.markdown.trim().length === 0) {
      throw new Error(`Layout extraction block ${index + 1} has missing markdown`);
    }
    if (block.figureNumber !== undefined && typeof block.figureNumber !== "number") {
      throw new Error(`Layout extraction block ${index + 1} has invalid figureNumber`);
    }
    if (block.caption !== undefined && typeof block.caption !== "string") {
      throw new Error(`Layout extraction block ${index + 1} has invalid caption`);
    }

    const markdown = block.markdown.trim();
    const pdfText = pageTextByPage.get(block.page) || "";
    const warnings: string[] = [];
    const pdfNumbers: string[] = pdfText.match(/\d+(?:[.,]\d+)*/g) ?? [];
    const markdownNumbers: string[] = markdown.match(/\d+(?:[.,]\d+)*/g) ?? [];
    const missingPdfNumbers = pdfNumbers.filter((number) =>
      !markdownNumbers.includes(number),
    );
    const newMarkdownNumbers = markdownNumbers.filter((number) =>
      !pdfNumbers.includes(number),
    );
    if (missingPdfNumbers.length > 0) {
      warnings.push(`PDF numbers missing from markdown: ${missingPdfNumbers.join(", ")}`);
    }
    if (newMarkdownNumbers.length > 0) {
      warnings.push(`New numbers not found in PDF text: ${newMarkdownNumbers.join(", ")}`);
    }

    return {
      type: block.type as ExtractedBlockType,
      page: block.page,
      sectionPath:
        typeof block.sectionPath === "string" ? block.sectionPath : "",
      figureNumber:
        typeof block.figureNumber === "number" ? block.figureNumber : undefined,
      caption:
        typeof block.caption === "string" ? block.caption : undefined,
      markdown,
      validated: warnings.length === 0,
      validationWarnings: warnings,
    };
  });
}

export async function createPageBatchPdf(
  sourceBytes: Uint8Array,
  startPage: number,
  endPage: number,
): Promise<Buffer> {
  const source = await PDFDocument.load(sourceBytes);
  const batch = await PDFDocument.create();
  const indices = Array.from(
    { length: endPage - startPage + 1 },
    (_, index) => startPage - 1 + index,
  ).filter((index) => index >= 0 && index < source.getPageCount());
  const copied = await batch.copyPages(source, indices);
  copied.forEach((page) => batch.addPage(page));
  return Buffer.from(await batch.save());
}

export async function extractPdfPageText(sourceBytes: Uint8Array): Promise<PageText[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument({
    data: sourceBytes,
  });
  const document = await loadingTask.promise;
  const pages: PageText[] = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
    const page = await document.getPage(pageNumber);
    const textContent = await page.getTextContent();
    const text = textContent.items
      .filter((item) => "str" in item)
      .map((item) => (item as { str: string }).str)
      .join(" ");
    pages.push({ page: pageNumber, text });
  }
  await document.cleanup();
  await loadingTask.destroy();
  return pages;
}

export async function renderPdfPages(
  sourceBytes: Uint8Array,
  pageNumbers: number[],
  scale = 1.2,
): Promise<{ page: number; mimeType: "image/png"; data: string }[]> {
  if (pageNumbers.length > 3) {
    throw new Error("At most 3 PDF pages can be rendered per question");
  }
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjs.getDocument({ data: sourceBytes });
  const document = await loadingTask.promise;
  const images: { page: number; mimeType: "image/png"; data: string }[] = [];

  for (const pageNumber of pageNumbers) {
    if (pageNumber < 1 || pageNumber > document.numPages) continue;
    const page = await document.getPage(pageNumber);
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(
      Math.ceil(viewport.width),
      Math.ceil(viewport.height),
    );
    const context = canvas.getContext("2d");
    await page.render({
      canvasContext: context,
      viewport,
    } as never).promise;
    images.push({
      page: pageNumber,
      mimeType: "image/png",
      data: canvas.toBuffer("image/png").toString("base64"),
    });
  }

  await document.cleanup();
  await loadingTask.destroy();
  return images;
}

export async function extractLayoutBatchWithGemini({
  pdfBatch,
  pageText,
  startPage,
  endPage,
}: {
  pdfBatch: Buffer;
  pageText: PageText[];
  startPage: number;
  endPage: number;
}): Promise<unknown> {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY or GOOGLE_API_KEY is required");
  const model =
    process.env.GEMINI_LAYOUT_MODEL ||
    process.env.GEMINI_VISION_MODEL ||
    "gemini-3.8-flash";

  const prompt = `Convert pages ${startPage}-${endPage} into structured JSON.
Return only a JSON array. Each block must be:
{"type":"heading|paragraph|table|figure|toc|reference|front_matter","page":number,"sectionPath":"string","figureNumber":number?,"caption":"string?","markdown":"string"}

Rules:
- Preserve tables as Markdown tables with values and footnotes.
- For figures, include the caption, axes, units, legend, printed values and main trend.
- Do not guess unreadable values. Mark estimates as "approximate".
- Preserve headings and paragraph boundaries.
- Use pdf text for validation context, but use the document images as authoritative for layout and values.

PDF text context:
${pageText.map((page) => `[PAGE ${page.page}]\\n${page.text}`).join("\\n\\n")}`;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { inlineData: { mimeType: "application/pdf", data: pdfBatch.toString("base64") } },
            { text: prompt },
          ],
        }],
      }),
    },
  );
  if (!response.ok) {
    throw new Error(`Layout extraction failed with HTTP ${response.status}`);
  }
  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (typeof text !== "string") {
    throw new Error("Layout extraction returned no JSON text");
  }
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  return JSON.parse(cleaned);
}

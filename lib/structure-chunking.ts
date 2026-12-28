import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import type { ExtractedBlock } from "./layout-extraction";
import type { TextSegment } from "@/types";

export type ChunkVariant = "pdfjs-350" | "markdown-350" | "structure-aware";

export type StructureChunk = TextSegment & {
  chunkType?: ExtractedBlock["type"];
  sectionPath?: string;
  pageStart: number;
  pageEnd: number;
  figureNumber?: number;
};

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function splitOrdinaryText(
  text: string,
  startPage: number,
  sectionPath: string,
  heading: string | undefined,
): { text: string; pageStart: number; pageEnd: number }[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const chunks: { text: string; pageStart: number; pageEnd: number }[] = [];
  for (let start = 0; start < words.length; start += 350 - 40) {
    const slice = words.slice(start, start + 350);
    const suffix = heading ? `Section: ${sectionPath}\n${heading}\n` : `Section: ${sectionPath}\n`;
    chunks.push({
      text: `${suffix}${slice.join(" ")}`,
      pageStart: startPage,
      pageEnd: startPage,
    });
    if (slice.length < 350) break;
  }
  return chunks;
}

export function chunkPdfjsPages(
  pages: { pageNum: number; text: string }[],
): StructureChunk[] {
  const chunks: StructureChunk[] = [];
  let index = 0;
  let words: string[] = [];
  let pageStart = pages[0]?.pageNum || 1;
  for (const page of pages) {
    const pageWords = page.text.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) pageStart = page.pageNum;
    words.push(...pageWords);
    while (words.length >= 350) {
      const slice = words.slice(0, 350);
      const text = slice.join(" ");
      chunks.push({
        text,
        segmentIndex: index++,
        pageNumber: pageStart,
        pageStart,
        pageEnd: page.pageNum,
        wordCount: countWords(text),
        chunkType: "paragraph",
      });
      words = words.slice(310);
    }
  }
  if (words.length > 0) {
    const text = words.join(" ");
    chunks.push({
      text,
      segmentIndex: index++,
      pageNumber: pageStart,
      pageStart,
      pageEnd: pages.at(-1)?.pageNum || pageStart,
      wordCount: countWords(text),
      chunkType: "paragraph",
    });
  }
  return chunks;
}

export function chunkMarkdownBlocks(
  blocks: ExtractedBlock[],
): StructureChunk[] {
  const chunks: StructureChunk[] = [];
  let index = 0;
  for (const block of blocks) {
    if (block.type === "toc") continue;
    if (block.type === "table" || block.type === "figure") {
      const caption =
        block.type === "figure"
          ? `${block.figureNumber ? `Figure ${block.figureNumber}` : "Figure"}${block.caption ? `: ${block.caption}` : ""}`
          : block.caption;
      const text = [caption, block.markdown].filter(Boolean).join("\n\n");
      chunks.push({
        text,
        segmentIndex: index++,
        pageNumber: block.page,
        pageStart: block.page,
        pageEnd: block.page,
        heading: caption || undefined,
        section: block.sectionPath || undefined,
        sectionPath: block.sectionPath || undefined,
        figureNumber: block.figureNumber,
        chunkType: block.type,
        wordCount: countWords(text),
      });
      continue;
    }

    const pieces = splitOrdinaryText(
      block.markdown,
      block.page,
      block.sectionPath,
      block.type === "heading" ? block.markdown : undefined,
    );
    for (const piece of pieces) {
      chunks.push({
        text: piece.text,
        segmentIndex: index++,
        pageNumber: piece.pageStart,
        pageStart: piece.pageStart,
        pageEnd: piece.pageEnd,
        heading: block.type === "heading" ? block.markdown : undefined,
        section: block.sectionPath || undefined,
        sectionPath: block.sectionPath || undefined,
        chunkType: block.type,
        wordCount: countWords(piece.text),
      });
    }
  }
  return chunks;
}

export async function chunkStructureAware(
  blocks: ExtractedBlock[],
): Promise<StructureChunk[]> {
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: 350,
    chunkOverlap: 40,
    lengthFunction: countWords,
  });
  const chunks: StructureChunk[] = [];
  let index = 0;
  let activeSection = "";

  for (const block of blocks) {
    if (block.type === "heading") {
      activeSection = block.sectionPath || block.markdown;
      continue;
    }
    if (block.type === "toc") continue;

    if (block.type === "table") {
      const text = [block.caption ? `Table: ${block.caption}` : "Table", block.markdown]
        .filter(Boolean)
        .join("\n\n");
      chunks.push({
        text,
        segmentIndex: index++,
        pageNumber: block.page,
        pageStart: block.page,
        pageEnd: block.page,
        heading: block.caption,
        section: activeSection,
        sectionPath: activeSection,
        chunkType: "table",
        wordCount: countWords(text),
      });
      continue;
    }

    if (block.type === "figure") {
      const text = [
        block.figureNumber ? `Figure ${block.figureNumber}` : "Figure",
        block.caption,
        block.markdown,
      ].filter(Boolean).join("\n\n");
      chunks.push({
        text,
        segmentIndex: index++,
        pageNumber: block.page,
        pageStart: block.page,
        pageEnd: block.page,
        heading: block.caption,
        section: activeSection,
        sectionPath: activeSection,
        figureNumber: block.figureNumber,
        chunkType: "figure",
        wordCount: countWords(text),
      });
      continue;
    }

    if (block.type === "reference") {
      const pieces = await splitter.splitText(block.markdown);
      for (const piece of pieces) {
        chunks.push({
          text: `Section: ${activeSection}\n${piece}`,
          segmentIndex: index++,
          pageNumber: block.page,
          pageStart: block.page,
          pageEnd: block.page,
          section: activeSection,
          sectionPath: activeSection,
          chunkType: "reference",
          wordCount: countWords(piece),
        });
      }
      continue;
    }

    if (block.type === "front_matter") continue;
    const pieces = await splitter.splitText(block.markdown);
    for (const piece of pieces) {
      chunks.push({
        text: `Section: ${activeSection}\n${piece}`,
        segmentIndex: index++,
        pageNumber: block.page,
        pageStart: block.page,
        pageEnd: block.page,
        section: activeSection,
        sectionPath: activeSection,
        chunkType: block.type,
        wordCount: countWords(piece),
      });
    }
  }
  return chunks;
}

'use server';

import { CreateBook, IBook, TextSegment } from "@/types";
import { connectToDatabase } from "@/database/mongoose";
import { generateSlug, serializeData } from "@/lib/utils";
import Book from "@/database/models/book.model";
import BookSegment from "@/database/models/book-segment.model";
import { del } from '@vercel/blob';
import { getCache, setCache, deleteCache, invalidatePrefix } from "@/lib/redis";
import { correctTranscriptWithVocabulary, retrieve } from "@/lib/retrieval";
import { auth } from "@clerk/nextjs/server";
import { ownedBookFilter, ownedSegmentFilter } from "@/lib/book-access";
import ExtractedBlock from "@/database/models/extracted-block.model";
import {
    createPageBatchPdf,
    extractLayoutBatchWithGemini,
    extractPdfPageText,
    validateExtractedBlocks,
    renderPdfPages,
    type ExtractedBlock as LayoutBlock,
} from "@/lib/layout-extraction";
import {
    embedText,
    embedTextBatch,
    formatEmbeddingDocument,
} from "@/lib/embedding";

async function getAuthenticatedUserId(): Promise<string | null> {
    const { userId } = await auth();
    return userId;
}

/**
 * Fetches a single book document from MongoDB by its unique URL slug.
 * Uses Redis caching to reduce database lookups.
 * 
 * @param {string} slug Book unique URL slug
 * @returns {Promise<{ success: boolean; data: IBook | null; error?: any }>}
 */
export const getBookBySlug = async (slug: string) => {
    try {
        const userId = await getAuthenticatedUserId();
        if (!userId) {
            return { success: false, data: null, error: "Unauthorized" };
        }

        const cacheKey = `book:${userId}:slug:${slug.toLowerCase()}`;

        // 1. Try Redis Cache
        const cachedBook = await getCache<IBook>(cacheKey);
        if (cachedBook) {
            return {
                success: true,
                data: cachedBook,
            };
        }

        // 2. Fetch from Database on Cache Miss
        await connectToDatabase();

        const book = await Book.findOne(ownedBookFilter(userId, { slug })).lean();

        if (!book) {
            return {
                success: false,
                data: null,
            };
        }

        const serialized = serializeData(book);

        // 3. Cache result in Redis (TTL: 1 hour)
        await setCache(cacheKey, serialized, 3600);

        return {
            success: true,
            data: serialized,
        };

    } catch (e) {
        console.error("Error fetching book by slug:", e);

        return {
            success: false,
            data: null,
            error: e,
        };
    }
};

/**
 * Retrieves all book documents from MongoDB ordered by creation date descending.
 * Uses Redis caching to serve the library dashboard instantly.
 * 
 * @returns {Promise<{ success: boolean; data?: IBook[]; error?: any }>}
 */
export const getAllBooks = async () => {
    try {
        const userId = await getAuthenticatedUserId();
        if (!userId) {
            return { success: false, error: "Unauthorized" };
        }

        const cacheKey = `books:${userId}:all`;

        // 1. Try Redis Cache
        const cachedBooks = await getCache<IBook[]>(cacheKey);
        if (cachedBooks) {
            return {
                success: true,
                data: cachedBooks,
            };
        }

        // 2. Fetch from Database on Cache Miss
        await connectToDatabase();

        const books = await Book.find(ownedBookFilter(userId))
            .sort({ createdAt: -1 })
            .lean();

        const serialized = serializeData(books);

        // 3. Cache result in Redis (TTL: 15 minutes)
        await setCache(cacheKey, serialized, 900);

        return {
            success: true,
            data: serialized,
        };

    } catch (e) {
        console.error("Error connecting to the Database:", e);

        return {
            success: false,
            error: e,
        };
    }
};

/**
 * Checks if a book with the given title already exists in the database.
 * 
 * @param {string} title Book title to check
 * @returns {Promise<{ exists: boolean; data: IBook | null; error?: any }>}
 */
export const checkBookExists = async (title: string) => {
    try {
        const userId = await getAuthenticatedUserId();
        if (!userId) {
            return { exists: false, data: null, error: "Unauthorized" };
        }

        await connectToDatabase();

        const slug = generateSlug(title);

        const existingBook = await Book.findOne(ownedBookFilter(userId, { slug })).lean();

        if (existingBook) {
            return {
                exists: true,
                data: serializeData(existingBook),
            };
        }

        return {
            exists: false,
            data: null,
        };

    } catch (e) {
        console.error("Error checking book exists: ", e);

        return {
            exists: false,
            data: null,
            error: e,
        };
    }
};

/**
 * Creates a new Book entry in MongoDB with generated slug and initial totalSegments count.
 * 
 * @param {CreateBook} data Object containing book metadata and Blob URLs
 * @returns {Promise<{ success: boolean; data?: IBook; alreadyExists?: boolean; error?: any }>}
 */
export const createBook = async (data: CreateBook) => {
    try {
        const userId = await getAuthenticatedUserId();
        if (!userId) {
            return { success: false, error: "Unauthorized" };
        }

        await connectToDatabase();

        const slug = generateSlug(data.title);


        const existingBook = await Book.findOne(ownedBookFilter(userId, { slug })).lean();

        if (existingBook) {
            return {
                success: true,
                data: serializeData(existingBook),
                alreadyExists: true,
            };
        }

        // TODO: Check subscription limits before creating a book

        const book = await Book.create({
            ...data,
            clerkId: userId,
            slug,
            totalSegments: 0,
            activeIngestionVersion: 1,
            activeEmbeddingModel: "gemini-embedding-001",
        });

        // Invalidate Redis books list cache
        await deleteCache([
            `books:${userId}:all`,
            `book:${userId}:slug:${slug.toLowerCase()}`,
        ]);

        return {
            success: true,
            data: serializeData(book),
        };

    } catch (e) {
        console.error("Error creating book: ", e);

        return {
            success: false,
            error: e,
        };
    }
};

/**
 * Deletes a book by ID, along with its stored Vercel Blob files and associated BookSegments.
 * 
 * @param {string} bookId Mongoose ObjectId string of target book
 * @returns {Promise<{ success: boolean; message: string; error?: any }>} Delete result status
 */
export const deleteBook = async (bookId: string) => {
    try {
        const userId = await getAuthenticatedUserId();
        if (!userId) {
            return { success: false, message: "Unauthorized" };
        }

        await connectToDatabase();

        const book = await Book.findOne(ownedBookFilter(userId, { _id: bookId }));
        if (!book) {
            return {
                success: false,
                message: "Book not found",
            };
        }

        // Attempt to clean up stored Blob files
        try {
            if (book.fileBlobKey) {
                await del(book.fileBlobKey);
            } else if (book.fileURL) {
                await del(book.fileURL);
            }

            if (book.coverBlobKey) {
                await del(book.coverBlobKey);
            } else if (book.coverURL && !book.coverURL.startsWith('data:')) {
                await del(book.coverURL);
            }
        } catch (blobErr) {
            console.warn("Notice: Blob file cleanup skipped/failed:", blobErr);
        }

        // Delete all associated book segments from database
        await BookSegment.deleteMany(ownedSegmentFilter(userId, { bookId }));

        // Delete book document
        await Book.deleteOne(ownedBookFilter(userId, { _id: bookId }));

        // Invalidate Redis caches
        await deleteCache([
            `books:${userId}:all`,
            `book:${userId}:slug:${book.slug?.toLowerCase()}`,
        ]);

        return {
            success: true,
            message: "Book deleted successfully",
        };

    } catch (e) {
        console.error("Error deleting book: ", e);

        return {
            success: false,
            message: "Failed to delete book",
            error: e,
        };
    }
};


/**
 * Helper to generate text embedding via Gemini API
 */
async function generateEmbedding(
    text: string,
    model: string = "gemini-embedding-2",
    dimensions: number = 768,
): Promise<number[] | null> {
    try {
        return await embedText(text, "query", {
            model,
            dimensions,
        });
    } catch (error) {
        console.error("Vector embedding API call failed:", error);
        return null;
    }
}

function layoutBlocksToChunks(blocks: LayoutBlock[]) {
    const chunks: (TextSegment & {
        chunkType?: LayoutBlock["type"];
        figureNumber?: number;
    })[] = [];
    let segmentIndex = 0;

    for (const block of blocks) {
        if (block.type === "toc") continue;
        if (block.type === "table" || block.type === "figure") {
            const markdown = block.caption
                ? `Figure ${block.figureNumber || ""}: ${block.caption}\n\n${block.markdown}`.trim()
                : block.markdown;
            const words = markdown.split(/\s+/).filter(Boolean);
            chunks.push({
                text: markdown,
                segmentIndex,
                pageNumber: block.page,
                heading: block.caption || undefined,
                section: block.sectionPath || undefined,
                wordCount: words.length,
                chunkType: block.type,
                figureNumber: block.figureNumber,
            });
            segmentIndex++;
            continue;
        }

        const words = block.markdown.split(/\s+/).filter(Boolean);
        for (let start = 0; start < words.length; start += 350) {
            const slice = words.slice(start, start + 350);
            chunks.push({
                text: slice.join(" "),
                segmentIndex,
                pageNumber: block.page,
                heading: block.type === "heading" ? block.markdown : undefined,
                section: block.sectionPath || undefined,
                wordCount: slice.length,
                chunkType: block.type,
            });
            segmentIndex++;
        }
    }

    return chunks;
}

export const getBookIngestionStatus = async (bookId: string) => {
    const userId = await getAuthenticatedUserId();
    if (!userId) return { success: false, error: "Unauthorized" };
    await connectToDatabase();
    const book = await Book.findOne(
        ownedBookFilter(userId, { _id: bookId }),
    ).select({
        ingestionStatus: 1,
        ingestionError: 1,
        ingestionProgress: 1,
        ingestionStartedAt: 1,
        ingestionCompletedAt: 1,
        activeIngestionVersion: 1,
    }).lean();
    if (!book) return { success: false, error: "Book not found" };
    return { success: true, data: book };
};

export const ingestBookLayout = async (bookId: string) => {
    const userId = await getAuthenticatedUserId();
    if (!userId) return { success: false, error: "Unauthorized" };

    await connectToDatabase();
    const book = await Book.findOne(
        ownedBookFilter(userId, { _id: bookId }),
    );
    if (!book) return { success: false, error: "Book not found" };
    if (book.ingestionStatus === "completed") {
        const blockCount = await ExtractedBlock.countDocuments(
            ownedSegmentFilter(userId, {
                bookId,
                ingestionVersion: book.activeIngestionVersion || 2,
            }),
        );
        if (blockCount > 0) {
            return {
                success: true,
                data: {
                    ingestionVersion: book.activeIngestionVersion || 2,
                    blockCount,
                    chunkCount: 0,
                    reusedExistingExtraction: true,
                },
            };
        }
    }

    await Book.updateOne(
        ownedBookFilter(userId, { _id: bookId }),
        {
            ingestionStatus: "extracting",
            ingestionError: undefined,
            ingestionProgress: 0,
            ingestionStartedAt: new Date(),
        },
    );

    try {
        const response = await fetch(book.fileURL);
        if (!response.ok) {
            throw new Error(`Could not read stored PDF: HTTP ${response.status}`);
        }
        const sourceBytes = new Uint8Array(await response.arrayBuffer());
        const pdfTextPages = await extractPdfPageText(sourceBytes);
        const pageCount = pdfTextPages.length;
        const pageTextByPage = new Map(
            pdfTextPages.map((page) => [page.page, page.text]),
        );
        const extractedBlocks: LayoutBlock[] = [];
        const batchSize = 3;

        for (let start = 1; start <= pageCount; start += batchSize) {
            const end = Math.min(start + batchSize - 1, pageCount);
            const batchPages = pdfTextPages.filter(
                (page) => page.page >= start && page.page <= end,
            );
            let batchBlocks: unknown;
            let lastError: unknown;
            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    const batchPdf = await createPageBatchPdf(sourceBytes, start, end);
                    batchBlocks = await extractLayoutBatchWithGemini({
                        pdfBatch: batchPdf,
                        pageText: batchPages,
                        startPage: start,
                        endPage: end,
                    });
                    break;
                } catch (error) {
                    lastError = error;
                    await new Promise((resolve) => setTimeout(resolve, attempt * 750));
                }
            }
            if (batchBlocks === undefined) {
                throw lastError instanceof Error
                    ? lastError
                    : new Error("Layout extraction batch failed");
            }
            extractedBlocks.push(
                ...validateExtractedBlocks(batchBlocks, pageTextByPage),
            );
            await Book.updateOne(
                ownedBookFilter(userId, { _id: bookId }),
                { ingestionProgress: Math.round((end / pageCount) * 100) },
            );
        }

        const ingestionVersion = (book.activeIngestionVersion || 1) + 1;
        await ExtractedBlock.deleteMany(
            ownedSegmentFilter(userId, { bookId, ingestionVersion }),
        );
        await BookSegment.deleteMany(
            ownedSegmentFilter(userId, { bookId, ingestionVersion }),
        );

        await ExtractedBlock.insertMany(
            extractedBlocks.map((block) => ({
                clerkId: userId,
                bookId,
                ingestionVersion,
                ...block,
            })),
        );

        const chunks = layoutBlocksToChunks(extractedBlocks);
        if (chunks.length > 0) {
            await BookSegment.insertMany(
                chunks.map((chunk) => ({
                    clerkId: userId,
                    bookId,
                    content: chunk.text,
                    segmentIndex: chunk.segmentIndex,
                    pageNumber: chunk.pageNumber || 1,
                    pageStart: chunk.pageNumber || 1,
                    pageEnd: chunk.pageNumber || 1,
                    heading: chunk.heading,
                    section: chunk.section,
                    chunkType: chunk.chunkType,
                    sectionPath: chunk.section,
                    figureNumber: chunk.figureNumber,
                    ingestionVersion,
                    wordCount: chunk.wordCount,
                })),
            );
        }

        await Book.updateOne(
            ownedBookFilter(userId, { _id: bookId }),
            {
                activeIngestionVersion: ingestionVersion,
                totalSegments: chunks.length,
                ingestionStatus: "completed",
                ingestionError: undefined,
                ingestionProgress: 100,
                ingestionCompletedAt: new Date(),
            },
        );

        return {
            success: true,
            data: {
                ingestionVersion,
                blockCount: extractedBlocks.length,
                chunkCount: chunks.length,
            },
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : "Ingestion failed";
        await Book.updateOne(
            ownedBookFilter(userId, { _id: bookId }),
            {
                ingestionStatus: "failed",
                ingestionError: message,
            },
        );
        return { success: false, error: message };
    }
};

export const retryBookIngestion = ingestBookLayout;

export const reembedBookChunks = async (
    bookId: string,
    dimensions: number = 768,
    chunkVariant: "pdfjs-350" | "markdown-350" | "structure-aware" = "structure-aware",
) => {
    const userId = await getAuthenticatedUserId();
    if (!userId) return { success: false, error: "Unauthorized" };
    if (![768, 3072].includes(dimensions)) {
        return { success: false, error: "Dimensions must be 768 or 3072" };
    }

    await connectToDatabase();
    const book = await Book.findOne(
        ownedBookFilter(userId, { _id: bookId }),
    );
    if (!book) return { success: false, error: "Book not found" };

    const sourceVersion = book.activeIngestionVersion || 1;
    const sourceChunks = await BookSegment.find(
        ownedSegmentFilter(userId, { bookId, ingestionVersion: sourceVersion }),
    ).sort({ segmentIndex: 1 }).lean();
    if (sourceChunks.length === 0) {
        return { success: false, error: "No source chunks found" };
    }

    let targetChunks = sourceChunks;
    if (chunkVariant === "structure-aware") {
        const extractedBlocks = await ExtractedBlock.find(
            ownedSegmentFilter(userId, { bookId, ingestionVersion: sourceVersion }),
        ).sort({ page: 1 }).lean();
        if (extractedBlocks.length > 0) {
            const chunks = await import("@/lib/structure-chunking").then((module) =>
                module.chunkStructureAware(
                    extractedBlocks.map((block) => ({
                        type: block.type,
                        page: block.page,
                        sectionPath: block.sectionPath || "",
                        figureNumber: block.figureNumber,
                        caption: block.caption,
                        markdown: block.markdown,
                        validated: block.validated,
                        validationWarnings: block.validationWarnings || [],
                    })),
                ),
            );
            targetChunks = chunks.map((chunk) => ({
                ...chunk,
                bookId,
                clerkId: userId,
            })) as typeof sourceChunks;
        }
    }

    const model = "gemini-embedding-2";
    const documentTexts = targetChunks.map((chunk) =>
        formatEmbeddingDocument(
            book.title,
            chunk.sectionPath || chunk.section || "",
            chunk.content || chunk.text,
        ),
    );
    const vectors = await embedTextBatch(documentTexts, "document", {
        model,
        dimensions,
    }, 8);

    if (vectors.length !== targetChunks.length) {
        return { success: false, error: "Embedding batch returned incomplete vectors" };
    }
    if (vectors.some((vector) => vector.length !== dimensions)) {
        return { success: false, error: "Embedding dimension mismatch" };
    }

    const targetVersion = sourceVersion + 1;
    const existing = await BookSegment.findOne(
        ownedSegmentFilter(userId, { bookId, ingestionVersion: targetVersion }),
    ).lean();
    if (existing) {
        return { success: false, error: `Ingestion version ${targetVersion} already exists` };
    }

    await BookSegment.insertMany(
        targetChunks.map((chunk, index) => ({
            clerkId: userId,
            bookId,
            content: chunk.content || chunk.text,
            segmentIndex: chunk.segmentIndex,
            pageNumber: chunk.pageNumber || 1,
            pageStart: chunk.pageStart || chunk.pageNumber || 1,
            pageEnd: chunk.pageEnd || chunk.pageNumber || 1,
            heading: chunk.heading,
            section: chunk.section || chunk.sectionPath,
            sectionPath: chunk.sectionPath || chunk.section,
            chunkType: chunk.chunkType,
            figureNumber: chunk.figureNumber,
            embedding: vectors[index],
            ingestionVersion: targetVersion,
            embeddingModel: model,
            embeddingDimensions: dimensions,
            wordCount: chunk.wordCount || (chunk.content || chunk.text).split(/\s+/).length,
        })),
    );

    await Book.updateOne(
        ownedBookFilter(userId, { _id: bookId }),
        {
            activeIngestionVersion: targetVersion,
            activeEmbeddingModel: model,
            activeEmbeddingDimensions: dimensions,
            totalSegments: targetChunks.length,
        },
    );
    await invalidatePrefix(`qa:${userId}:${bookId}:`);
    await invalidatePrefix(`retrieval:${userId}:${bookId}:`);

    return {
        success: true,
        data: {
            ingestionVersion: targetVersion,
            chunkCount: targetChunks.length,
            embeddingModel: model,
            embeddingDimensions: dimensions,
        },
    };
};

export const embedFigurePages = async (
    bookId: string,
    dimensions: number = 768,
) => {
    const userId = await getAuthenticatedUserId();
    if (!userId) return { success: false, error: "Unauthorized" };
    if (![768, 3072].includes(dimensions)) {
        return { success: false, error: "Dimensions must be 768 or 3072" };
    }

    await connectToDatabase();
    const book = await Book.findOne(
        ownedBookFilter(userId, { _id: bookId }),
    );
    if (!book) return { success: false, error: "Book not found" };

    const ingestionVersion = book.activeIngestionVersion || 1;
    const figureSegments = await BookSegment.find(
        ownedSegmentFilter(userId, {
            bookId,
            ingestionVersion,
            $or: [
                { chunkType: "figure" },
                { figureNumber: { $exists: true } },
            ],
        }),
    ).lean();

    if (figureSegments.length === 0) {
        return { success: true, data: { embeddedPages: 0 } };
    }

    const pdfResponse = await fetch(book.fileURL);
    if (!pdfResponse.ok) {
        return { success: false, error: `Could not read stored PDF: HTTP ${pdfResponse.status}` };
    }
    const pdfBytes = new Uint8Array(await pdfResponse.arrayBuffer());
    const { renderPdfPages } = await import("@/lib/layout-extraction");
    const model = "gemini-embedding-2";
    let embeddedPages = 0;

    for (const segment of figureSegments) {
        const pageNumber = segment.pageNumber || segment.pageStart || 1;
        const [rendered] = await renderPdfPages(pdfBytes, [pageNumber]);
        if (!rendered) continue;
        const pageApiKey =
            process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
        if (!pageApiKey) {
            return { success: false, error: "GEMINI_API_KEY or GOOGLE_API_KEY is required" };
        }

        const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent?key=${pageApiKey}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    model: `models/${model}`,
                    content: {
                        parts: [
                            {
                                inlineData: {
                                    mimeType: "image/png",
                                    data: rendered.data,
                                },
                            },
                        ],
                    },
                    outputDimensionality: dimensions,
                }),
            },
        );
        if (!response.ok) {
            return {
                success: false,
                error: `Page embedding failed with HTTP ${response.status}`,
            };
        }
        const data = await response.json();
        const values =
            data?.embedding?.values ||
            data?.embeddings?.[0]?.values;
        if (!Array.isArray(values) || values.length !== dimensions) {
            return {
                success: false,
                error: `Page embedding dimension mismatch: ${Array.isArray(values) ? values.length : 0} != ${dimensions}`,
            };
        }

        await BookSegment.updateOne(
            ownedSegmentFilter(userId, {
                bookId,
                ingestionVersion,
                segmentIndex: segment.segmentIndex,
            }),
            {
                pageImageEmbedding: values,
                pageImageEmbeddingModel: model,
                pageImageEmbeddingDimensions: dimensions,
            },
        );
        embeddedPages++;
    }

    await invalidatePrefix(`qa:${userId}:${bookId}:`);
    await invalidatePrefix(`retrieval:${userId}:${bookId}:`);
    return {
        success: true,
        data: {
            embeddedPages,
            embeddingModel: model,
            embeddingDimensions: dimensions,
        },
    };
};

/**
 * Bulk inserts parsed text segments for a book, generates vector embeddings if Gemini API key is active,
 * and updates the totalSegments count on the Book document.
 * 
 * @param {string} bookId Target Book ObjectId
 * @param {TextSegment[]} segments Array of text segments containing page and heading metadata
 * @returns {Promise<{ success: boolean; data?: { segmentsCreated: number }; error?: any }>}
 */
export const saveBookSegments = async (
    bookId: string,
    segments: TextSegment[]
) => {
    let userId: string | null = null;
    try {
        userId = await getAuthenticatedUserId();
        if (!userId) {
            return { success: false, error: "Unauthorized" };
        }

        await connectToDatabase();

        const ownedBook = await Book.findOne(
            ownedBookFilter(userId, { _id: bookId }),
        ).lean();
        if (!ownedBook) {
            return { success: false, error: "Book not found" };
        }

        console.log(`Saving ${segments.length} book segments with page metadata and vector embeddings...`);

        // Generate vector embeddings if Gemini API key exists
        const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
        let embeddings: (number[] | null)[] = [];

        if (apiKey && segments.length > 0) {
            console.log("Generating vector embeddings for book segments...");
            try {
                // Generate embeddings in parallel batches
                embeddings = await Promise.all(
                    segments.map(seg => generateEmbedding(seg.text))
                );
            } catch (embedErr) {
                console.error("Failed to generate vector embeddings during ingestion:", embedErr);
            }
        }

        const segmentsToInsert = segments.map(
            ({ text, segmentIndex, pageNumber, heading, section, wordCount }, idx) => ({
                clerkId: userId,
                bookId,
                content: text,
                segmentIndex,
                pageNumber: pageNumber || 1,
                heading: heading || undefined,
                section: section || undefined,
                embedding: embeddings[idx] || undefined,
                ingestionVersion: 1,
                embeddingModel: embeddings[idx] ? "gemini-embedding-001" : undefined,
                embeddingDimensions: embeddings[idx]?.length || undefined,
                wordCount: wordCount || text.split(/\s+/).length,
            })
        );

        await BookSegment.insertMany(segmentsToInsert);

        await Book.updateOne(ownedBookFilter(userId, { _id: bookId }), {
            totalSegments: segments.length,
        });

        console.log("Book segments with vector embeddings and page metadata saved successfully");

        return {
            success: true,
            data: {
                segmentsCreated: segments.length,
            },
        };

    } catch (e) {
        console.error("Error saving book segments: ", e);

        if (userId) {
            await Book.updateOne(
                ownedBookFilter(userId, { _id: bookId }),
                {
                    ingestionStatus: "failed",
                    ingestionError: e instanceof Error ? e.message : "Segment saving failed",
                },
            );
        }

        return {
            success: false,
            error: e,
        };
    }
};

/**
 * Executes a Retrieval-Augmented Generation (RAG) query against a book's stored text segments.
 * Performs speech transcript correction, history-aware query rewriting, hybrid keyword + vector search,
 * and passes grounded context to Gemini LLM with enforced page citations.
 * 
 * @param {string} bookId Target Book ObjectId
 * @param {string} question User prompt or voice transcript
 * @param {{ role: string; content: string }[]} [conversationHistory] Prior conversation messages
 * @returns {Promise<{ success: boolean; answer: string; citations: { pageNumber: number; text: string }[]; error?: any }>}
 */
export const askBookQuestion = async (
    bookId: string, 
    question: string,
    conversationHistory: { role: string; content: string }[] = []
) => {

    try {
        const userId = await getAuthenticatedUserId();
        if (!userId) {
            return {
                success: false,
                answer: "Unauthorized.",
                citations: []
            };
        }

        const isStandalone = !conversationHistory || conversationHistory.length === 0;
        const normalizedQ = question.trim().toLowerCase();

        await connectToDatabase();

        const book = await Book.findOne(
            ownedBookFilter(userId, { _id: bookId }),
        ).lean();
        if (!book) {
            return {
                success: false,
                answer: "Book not found in database.",
                citations: []
            };
        }

        const activeIngestionVersion = book.activeIngestionVersion || 1;
        const activeEmbeddingModel =
            book.activeEmbeddingModel || "gemini-embedding-001";
        const activeEmbeddingDimensions =
            book.activeEmbeddingDimensions || 768;
        const cacheKey = isStandalone
            ? `qa:${userId}:${bookId}:v${activeIngestionVersion}:${activeEmbeddingModel}:${activeEmbeddingDimensions}:${normalizedQ}`
            : null;

        // 1. Try Redis Cache for standalone questions
        if (cacheKey) {
            const cachedResult = await getCache<{ success: boolean; answer: string; citations: { pageNumber: number; text: string }[] }>(cacheKey);
            if (cachedResult) {
                return cachedResult;
            }
        }

        // 2. Transcript vocabulary correction
        const allSegments = await BookSegment.find(
            ownedSegmentFilter(userId, {
                bookId,
                $or: [
                    { ingestionVersion: activeIngestionVersion },
                    ...(activeIngestionVersion === 1
                        ? [{ ingestionVersion: { $exists: false } }]
                        : []),
                ],
            }),
        )
            .sort({ segmentIndex: 1 })
            .lean();

        if (!allSegments || allSegments.length === 0) {
            return {
                success: false,
                answer: "No text content was found for this book. If this is an image-based/scanned PDF, please ensure it has selectable text.",
                citations: []
            };
        }

        const mismatchedSegments = allSegments.filter((segment) => {
            if (!segment.embedding || segment.embedding.length === 0) return false;
            if (segment.embeddingDimensions && segment.embeddingDimensions !== activeEmbeddingDimensions) {
                return true;
            }
            return segment.embedding.length !== activeEmbeddingDimensions;
        });
        if (mismatchedSegments.length > 0) {
            return {
                success: false,
                answer: "The book embedding model or dimensions do not match the active retrieval version.",
                citations: [],
            };
        }

        const retrieval = await retrieve({
            segments: allSegments.map((segment) => ({
                segmentIndex: segment.segmentIndex,
                pageNumber: segment.pageNumber,
                content: segment.content,
                heading: segment.heading,
                embedding: segment.embedding,
                chunkType: segment.chunkType,
                sectionPath: segment.sectionPath,
                pageStart: segment.pageStart,
                pageEnd: segment.pageEnd,
                figureNumber: segment.figureNumber,
            })),
            question,
            history: conversationHistory,
            bookTitle: book.title,
            bookAuthor: book.author,
            embed: async (query) => {
                const vector = await generateEmbedding(
                    query,
                    activeEmbeddingModel,
                    activeEmbeddingDimensions,
                );
                return vector;
            },
            pageSearch:
                process.env.PAGE_IMAGE_SEARCH_ENABLED === "true"
                    ? { enabled: true }
                    : undefined,
        });
        const correctedQuery = correctTranscriptWithVocabulary(
            question,
            book.title,
            book.author,
            allSegments,
        );
        const standaloneQuery = retrieval.standaloneQuery;
        const selectedSegments = retrieval.results
            .map((result) => allSegments.find((segment) =>
                segment.segmentIndex === result.segmentIndex
            ))
            .filter((segment): segment is typeof allSegments[number] => Boolean(segment));

        // Build context with page numbers and headings
        const contextText = selectedSegments
            .map(s => `[Page ${s.pageNumber || 1}${s.heading ? ` | Heading: ${s.heading}` : ''}]\n${s.content}`)
            .join("\n\n---\n\n");

        // 3. Grounded Gemini Prompt with Page Citation Rules
        const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

        if (apiKey) {
            try {
                const promptText = `You are a document question-answering voice assistant for the book "${book.title}" by ${book.author}.

Instructions & Grounding Rules:
1. Answer the user's question directly, accurately, genuinely, and comprehensively based on the provided book context.
2. ALWAYS cite exact page numbers using bracket notation like [Page X] whenever referencing information so the user can click to jump to that page.
3. If the user asks for a summary or general question, synthesize an insightful overview using the provided document excerpts.
4. Format your response for clear reading and smooth voice speech delivery.

Retrieved Document Context:
---
${contextText.slice(0, 30000)}
---

User Question: "${correctedQuery}"
${standaloneQuery !== correctedQuery ? `(Rewritten Query Context: "${standaloneQuery}")` : ''}`;

                const visualSegments = selectedSegments.filter((segment) =>
                    segment.chunkType === "table" ||
                    segment.chunkType === "figure" ||
                    segment.figureNumber !== undefined,
                );
                const visualPages = Array.from(new Set(
                    visualSegments
                        .map((segment) => segment.pageNumber || segment.pageStart || 1)
                        .filter((page) => page >= 1),
                )).slice(0, 3);
                let visualPagesData: { page: number; mimeType: "image/png"; data: string }[] = [];
                if (visualPages.length > 0) {
                    try {
                        const pdfResponse = await fetch(book.fileURL);
                        if (pdfResponse.ok) {
                            visualPagesData = await renderPdfPages(
                                new Uint8Array(await pdfResponse.arrayBuffer()),
                                visualPages,
                            );
                        }
                    } catch (visualError) {
                        console.warn("Page-image context could not be rendered:", visualError);
                    }
                }

                const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${apiKey}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{
                            parts: [
                                ...visualPagesData.map((image) => ({
                                    inlineData: {
                                        mimeType: image.mimeType,
                                        data: image.data,
                                    },
                                })),
                                { text: promptText },
                            ],
                        }],
                    })
                });

                if (res.ok) {
                    const data = await res.json();
                    const aiAnswer = data?.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (aiAnswer) {
                        const citations = selectedSegments.map(s => ({
                            pageNumber: s.pageNumber || 1,
                            text: s.content.slice(0, 150) + '...'
                        }));

                        const result = {
                            success: true,
                            answer: aiAnswer,
                            citations,
                        };

                        if (cacheKey) {
                            await setCache(cacheKey, result, 1800);
                        }

                        return result;
                    }
                }
            } catch (llmErr) {
                console.error("Gemini LLM call failed:", llmErr);
            }
        }

        // Fallback grounded answer with citation
        const bestSeg = selectedSegments[0];
        const pageNum = bestSeg?.pageNumber || 1;

        return {
            success: true,
            answer: `According to **"${book.title}"** (Page ${pageNum}):\n\n${bestSeg ? bestSeg.content.slice(0, 500) : 'Information available in uploaded segments.'}\n\n[Page ${pageNum}]`,
            citations: [{ pageNumber: pageNum, text: bestSeg ? bestSeg.content.slice(0, 150) : '' }]
        };

    } catch (e) {
        console.error("Error asking book question:", e);
        return {
            success: false,
            answer: "An error occurred while processing your question. Please try again.",
            citations: [],
            error: e,
        };
    }
};
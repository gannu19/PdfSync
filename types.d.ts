import { Document, Types } from 'mongoose';
import { ReactNode } from 'react';
import { Control, FieldPath, FieldValues } from 'react-hook-form';
import { LucideIcon } from 'lucide-react';
import z from 'zod';
import { UploadSchema } from '@/lib/zod';

// ============================================
// DATABASE MODELS
// ============================================

export interface IBook extends Document {
    _id: string;
    clerkId: string;
    title: string;
    slug: string;
    author: string;
    persona?: string;
    fileURL: string;
    fileBlobKey: string;
    coverURL?: string;
    coverBlobKey?: string;
    fileSize: number;
    totalSegments: number;
    activeIngestionVersion: number;
    activeEmbeddingModel?: string;
    activeEmbeddingDimensions?: number;
    ingestionStatus?: "idle" | "extracting" | "completed" | "failed";
    ingestionError?: string;
    ingestionStartedAt?: Date;
    ingestionCompletedAt?: Date;
    ingestionProgress?: number;
    createdAt: Date;
    updatedAt: Date;
}

export interface IBookSegment extends Document {
    clerkId: string;
    bookId: Types.ObjectId;
    content: string;
    segmentIndex: number;
    pageNumber?: number;
    heading?: string;
    section?: string;
    embedding?: number[];
    ingestionVersion: number;
    embeddingModel?: string;
    embeddingDimensions?: number;
    chunkType?: "heading" | "paragraph" | "table" | "figure" | "toc" | "reference" | "front_matter";
    sectionPath?: string;
    pageStart?: number;
    pageEnd?: number;
    figureNumber?: number;
    pageImageEmbedding?: number[];
    pageImageEmbeddingModel?: string;
    pageImageEmbeddingDimensions?: number;
    wordCount: number;
    createdAt: Date;
    updatedAt: Date;
}

export interface IVoiceSession extends Document {
    _id: string;
    clerkId: string;
    bookId: Types.ObjectId;
    startedAt: Date;
    endedAt?: Date;
    durationSeconds: number;
    billingPeriodStart: Date;
    createdAt: Date;
    updatedAt: Date;
}

// ============================================
// FORM & INPUT TYPES
// ============================================

export type BookUploadFormValues = z.infer<typeof UploadSchema>;

export interface CreateBook {
    title: string;
    author: string;
    persona?: string;
    fileURL: string;
    fileBlobKey: string;
    coverURL?: string;
    coverBlobKey?: string;
    fileSize: number;
}

export interface TextSegment {
    text: string;
    segmentIndex: number;
    pageNumber?: number;
    heading?: string;
    section?: string;
    embedding?: number[];
    wordCount: number;
}

export interface BookCardProps {
    id?: string;
    title: string;
    author: string;
    coverURL?: string;
    slug: string;
    onDelete?: (id: string) => void;
}

export interface Messages {
    role: string;
    content: string;
}

export interface ShadowBoxProps {
    children: ReactNode;
    className?: string;
}

export interface VoiceSelectorProps {
    disabled?: boolean;
    className?: string;
    value?: string;
    onChange: (voiceId: string) => void;
}

export interface InputFieldProps<T extends FieldValues> {
    control: Control<T>;
    name: FieldPath<T>;
    label: string;
    placeholder?: string;
    disabled?: boolean;
}

export interface FileUploadFieldProps<T extends FieldValues> {
    control: Control<T>;
    name: FieldPath<T>;
    label: string;
    acceptTypes: string[];
    disabled?: boolean;
    icon: LucideIcon;
    placeholder: string;
    hint: string;
}
import { Schema, model, models } from "mongoose";

const ExtractedBlockSchema = new Schema({
    clerkId: { type: String, required: true, index: true },
    bookId: { type: Schema.Types.ObjectId, ref: "Book", required: true, index: true },
    ingestionVersion: { type: Number, required: true, index: true },
    type: {
        type: String,
        required: true,
        enum: ["heading", "paragraph", "table", "figure", "toc", "reference", "front_matter"],
    },
    page: { type: Number, required: true, index: true },
    sectionPath: { type: String },
    figureNumber: { type: Number },
    caption: { type: String },
    markdown: { type: String, required: true },
    validated: { type: Boolean, default: false },
    validationWarnings: { type: [String], default: [] },
}, { timestamps: true });

ExtractedBlockSchema.index(
    { bookId: 1, ingestionVersion: 1, page: 1 },
    { unique: false },
);

const ExtractedBlock = models.ExtractedBlock || model("ExtractedBlock", ExtractedBlockSchema);

export default ExtractedBlock;

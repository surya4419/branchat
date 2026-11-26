import mongoose, { Document, Schema } from 'mongoose';

/**
 * One searchable piece (about 1,000 characters) of an uploaded document.
 * Kept in its own collection, not inside the document, because each chunk carries a
 * 768-number embedding and a long document would otherwise exceed MongoDB's 16 MB limit.
 */
export interface IDocumentChunk extends Document {
  _id: mongoose.Types.ObjectId;
  documentId: mongoose.Types.ObjectId;
  conversationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId | string;
  filename: string;
  chunkIndex: number;
  content: string;
  /** First and last page the chunk's text comes from (PDFs only). */
  pageStart?: number;
  pageEnd?: number;
  embedding?: number[];
  createdAt: Date;
  updatedAt: Date;
}

const documentChunkSchema = new Schema<IDocumentChunk>(
  {
    documentId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true },
    userId: { type: Schema.Types.Mixed, required: true },
    filename: { type: String, required: true },
    chunkIndex: { type: Number, required: true, min: 0 },
    content: { type: String, required: true },
    pageStart: { type: Number, min: 1 },
    pageEnd: { type: Number, min: 1 },
    embedding: { type: [Number], default: undefined, select: false },
  },
  { timestamps: true }
);

documentChunkSchema.index({ documentId: 1, chunkIndex: 1 });
documentChunkSchema.index({ conversationId: 1 });
documentChunkSchema.index({ userId: 1 });

export const DocumentChunkModel = mongoose.model<IDocumentChunk>('DocumentChunk', documentChunkSchema);

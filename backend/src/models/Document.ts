import mongoose, { Document, Schema } from 'mongoose';

export interface IDocument extends Document {
  _id: mongoose.Types.ObjectId;
  conversationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId | string;
  filename: string;
  fileType: string;
  /** processing: still being read and indexed; ready: usable; failed: see `error`. Legacy documents have no status (ready). */
  status?: 'processing' | 'ready' | 'failed';
  /** Why processing failed, safe to show the user. */
  error?: string;
  /** Where the uploaded file waits while it is processed (cleared when done). */
  sourcePath?: string;
  /** The full extracted text. For PDFs each page starts with a "--- Page N ---" line. */
  extractedText: string;
  /** Length of extractedText, so the status endpoint does not have to load the text. */
  textLength?: number;
  /** A short overview written for long documents (see FULL_TEXT_MAX_CHARS in context.service). */
  overview?: string;
  /** Number of pages (PDFs only). */
  pageCount?: number;
  /** How many of the document's chunks have an embedding (the rest are found by keywords only). */
  embeddedChunks?: number;
  /** Legacy: documents uploaded before chunks moved to the DocumentChunk collection. */
  chunks?: Array<{
    id: string;
    chunkIndex: number;
    content: string;
    pageNumber?: number;
  }>;
  totalChunks: number;
  createdAt: Date;
  updatedAt: Date;
  
  // Virtual properties
  id: string;
}

const documentSchema = new Schema<IDocument>({
  conversationId: {
    type: Schema.Types.ObjectId,
    required: true,
    ref: 'Conversation',
    index: true,
  },
  
  userId: {
    type: Schema.Types.Mixed, // Allow both ObjectId and string for guest users
    required: true,
    index: true,
  },
  
  filename: {
    type: String,
    required: true,
    trim: true,
  },
  
  fileType: {
    type: String,
    required: true,
    enum: ['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.bmp'],
  },
  
  status: {
    type: String,
    enum: ['processing', 'ready', 'failed'],
  },
  error: {
    type: String,
  },
  sourcePath: {
    type: String,
    select: false,
  },
  extractedText: {
    type: String,
    default: '',
  },
  textLength: {
    type: Number,
    min: 0,
  },
  overview: {
    type: String,
  },
  
  pageCount: {
    type: Number,
    min: 0,
  },
  embeddedChunks: {
    type: Number,
    min: 0,
  },
  chunks: {
    type: [{
    id: {
      type: String,
      required: true,
    },
    chunkIndex: {
      type: Number,
      required: true,
    },
    content: {
      type: String,
      required: true,
    },
    pageNumber: {
      type: Number,
    },
    }],
    default: undefined,
  },
  
  totalChunks: {
    type: Number,
    default: 0,
    min: 0,
  },
}, {
  timestamps: true,
  toJSON: {
    virtuals: true,
    transform: function(_doc, ret: any) {
      delete ret._id;
      delete ret.__v;
      return ret;
    }
  },
  toObject: {
    virtuals: true,
  }
});

// Indexes
documentSchema.index({ conversationId: 1, createdAt: -1 });
documentSchema.index({ userId: 1, conversationId: 1 });

// Ensure no unique index on 'id' field (it's a virtual, not a real field)
// This prevents the E11000 duplicate key error on id: null

// Virtual for id
documentSchema.virtual('id').get(function() {
  return this._id.toHexString();
});

// Static methods
documentSchema.statics.findByConversationId = function(conversationId: string) {
  return this.find({ conversationId: new mongoose.Types.ObjectId(conversationId) })
    .sort({ createdAt: -1 });
};

documentSchema.statics.findByUserId = function(userId: string) {
  const userIdQuery = userId.startsWith('guest_') ? userId : new mongoose.Types.ObjectId(userId);
  return this.find({ userId: userIdQuery })
    .sort({ createdAt: -1 });
};

export interface IDocumentModel extends mongoose.Model<IDocument> {
  findByConversationId(conversationId: string): Promise<IDocument[]>;
  findByUserId(userId: string): Promise<IDocument[]>;
}

export const DocumentModel = mongoose.model<IDocument, IDocumentModel>('Document', documentSchema);

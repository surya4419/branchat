import mongoose, { Document, Schema } from 'mongoose';

/**
 * A long-term memory. Two kinds exist:
 * - "conversation": a rolling summary of a main chat (one per conversation)
 * - "subchat": the summary of a sub-chat that was merged with context (one per sub-chat)
 */
export type MemoryKind = 'conversation' | 'subchat';

export interface ISummary extends Document {
  _id: mongoose.Types.ObjectId;
  /** A registered user's ObjectId, or a guest id string like "guest_..." */
  userId: mongoose.Types.ObjectId | string;
  kind: MemoryKind;
  conversationId: mongoose.Types.ObjectId;
  subchatId?: mongoose.Types.ObjectId;
  title: string;
  content: string;
  keywords: string[];
  actions: string[];
  artifacts: string[];
  embedding?: number[];
  /** Conversation memories: how many chat messages the summary covers. */
  sourceMessageCount: number;
  /** Conversation memories: timestamp of the newest message the summary covers. */
  summarizedUpTo?: Date;
  createdAt: Date;
  updatedAt: Date;
  id: string;
}

const summarySchema = new Schema<ISummary>(
  {
    userId: { type: Schema.Types.Mixed, required: true, index: true }, // ObjectId, or a guest id string
    kind: { type: String, enum: ['conversation', 'subchat'], required: true },
    conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true, index: true },
    subchatId: { type: Schema.Types.ObjectId, ref: 'Subchat' },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    content: { type: String, required: true, trim: true, maxlength: 5000 },
    keywords: [{ type: String, trim: true, lowercase: true, maxlength: 50 }],
    actions: [{ type: String, trim: true, maxlength: 500 }],
    artifacts: [{ type: String, trim: true, maxlength: 1000 }],
    embedding: { type: [Number], default: undefined, select: false },
    sourceMessageCount: { type: Number, default: 0, min: 0 },
    summarizedUpTo: { type: Date },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform(_doc, ret: Record<string, unknown>) {
        delete ret._id;
        delete ret.__v;
        delete ret.embedding;
        return ret;
      },
    },
    toObject: { virtuals: true },
  }
);

summarySchema.index({ userId: 1, createdAt: -1 });
// At most one memory per sub-chat and one per conversation.
summarySchema.index(
  { subchatId: 1 },
  { unique: true, partialFilterExpression: { kind: 'subchat', subchatId: { $type: 'objectId' } } }
);
summarySchema.index({ conversationId: 1, kind: 1 }, { unique: true, partialFilterExpression: { kind: 'conversation' } });

summarySchema.virtual('id').get(function () {
  return this._id.toHexString();
});

export const Summary = mongoose.model<ISummary>('Summary', summarySchema);

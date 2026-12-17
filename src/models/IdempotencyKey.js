import mongoose from 'mongoose';

/**
 * One document per operation sent by a form (requestId): payments and imports. Its unique key
 * makes a double click or a retried request a no-op instead of a second payment. `response` is the
 * answer of the operations that give it again to a repeated request (answerOnce).
 */
const idempotencyKeySchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  response: { type: mongoose.Schema.Types.Mixed },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 },
});

export default mongoose.model('IdempotencyKey', idempotencyKeySchema);

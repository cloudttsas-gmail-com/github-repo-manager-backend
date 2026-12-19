import mongoose from 'mongoose';

const counterSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: true,
    index: true,
  },
  type: {
    type: String,
    required: true,
    default: 'RECEIPT',
  },
  seq: {
    type: Number,
    default: 0,
  },
}, { timestamps: true });

counterSchema.index({ companyId: 1, type: 1 }, { unique: true });

/**
 * Genera e incrementa atómicamente el siguiente consecutivo para un tipo/compañía
 * @param {ObjectId|string} companyId 
 * @param {ObjectId|string} tenantId 
 * @param {string} type 
 * @param {{ session?: import('mongoose').ClientSession }} [options] Inside a transaction, the number
 *   is only taken if it commits (a concurrent one conflicts and retries)
 * @returns {Promise<number>} El nuevo número consecutivo (entero 1, 2, 3...)
 */
export async function getNextSequence(companyId, tenantId, type = 'RECEIPT', { session } = {}) {
  const counter = await mongoose.model('Counter').findOneAndUpdate(
    { companyId, type },
    { 
      $inc: { seq: 1 },
      $setOnInsert: { tenantId }
    },
    { new: true, upsert: true, ...(session ? { session } : {}) }
  );
  return counter.seq;
}

/**
 * Creates the counter of a company if it does not exist yet, outside any transaction, so the first
 * numbers taken inside concurrent transactions only update it (a conflict that retries) and never
 * insert it twice (a duplicate key that would not).
 */
export async function ensureSequence(companyId, tenantId, type = 'RECEIPT') {
  try {
    await mongoose.model('Counter').updateOne({ companyId, type }, { $setOnInsert: { tenantId, seq: 0 } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}

/**
 * Reserves `count` consecutive numbers at once (for bulk imports)
 * @returns {Promise<number>} The first number of the block
 */
export async function getSequenceBlock(companyId, tenantId, type = 'RECEIPT', count = 1) {
  const counter = await mongoose.model('Counter').findOneAndUpdate(
    { companyId, type },
    {
      $inc: { seq: count },
      $setOnInsert: { tenantId },
    },
    { new: true, upsert: true },
  );
  return counter.seq - count + 1;
}

export default mongoose.model('Counter', counterSchema);

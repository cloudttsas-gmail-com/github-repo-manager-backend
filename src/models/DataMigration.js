import mongoose from 'mongoose';

/**
 * A one-time adjustment of the stored data (services/documentTypeMigration.service.js): when it ran,
 * what it did and the previous value of everything it rewrote, to be able to give it back.
 */
const dataMigrationSchema = new mongoose.Schema({
  _id: String,
  status: { type: String, enum: ['running', 'done', 'failed'], default: 'running' },
  // Renewed while it runs: another process only takes over one that stopped
  heartbeatAt: Date,
  finishedAt: Date,
  summary: mongoose.Schema.Types.Mixed,
  error: String,
}, { timestamps: true });

const dataMigrationChangeSchema = new mongoose.Schema({
  migration: { type: String, required: true, index: true },
  collectionName: String,
  recordId: mongoose.Schema.Types.ObjectId,
  tenantId: mongoose.Schema.Types.ObjectId,
  companyId: mongoose.Schema.Types.ObjectId,
  field: String,
  from: mongoose.Schema.Types.Mixed,
  to: mongoose.Schema.Types.Mixed,
}, { timestamps: true });
dataMigrationChangeSchema.index({ field: 1, to: 1 });

export const DataMigrationChange = mongoose.model('DataMigrationChange', dataMigrationChangeSchema);
export default mongoose.model('DataMigration', dataMigrationSchema);

import crypto from 'crypto';
import ImportSnapshot from '../models/ImportSnapshot.js';

const CHUNK = 500;

// A date cell and its day as text are the same value: the fingerprint must not change with the cell's format
const stable = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : value);

/** Fingerprint of a row: its [title, value] pairs, in order */
export const rowHash = (cells) => crypto.createHash('sha1')
  .update(JSON.stringify(cells.map(([header, value]) => [String(header).trim(), stable(value)])))
  .digest('hex');

/**
 * Saves the photo of the rows an import just wrote: one per unit, replacing the one of the last import.
 * @param {{ tenantId, companyId, file, importedAt, actor, rows: Array<{ row, unitKey, cells }> }} input
 * @returns {Promise<number>} rows saved
 */
export const saveImportSnapshot = async ({ tenantId, companyId, file, importedAt, actor, rows }) => {
  const importedBy = actor ? { accountId: actor.accountId, name: actor.name } : undefined;
  for (let i = 0; i < rows.length; i += CHUNK) {
    await ImportSnapshot.bulkWrite(rows.slice(i, i + CHUNK).map(({ row, unitKey, cells }) => ({
      updateOne: {
        filter: { companyId, unitKey },
        update: { $set: { tenantId, cells, hash: rowHash(cells), file, row, importedAt, importedBy } },
        upsert: true,
      },
    })), { ordered: false });
  }
  return rows.length;
};

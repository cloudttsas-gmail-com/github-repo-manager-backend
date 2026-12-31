import Client from '../models/Client.js';
import Contract from '../models/Contract.js';
import DataMigration, { DataMigrationChange } from '../models/DataMigration.js';
import { cleanDocumentNumber, isPlaceholderId, readDocument } from '../utils/identityDocument.js';
import { errorForLog } from '../utils/logPrivacy.js';
import User from '../models/User.js';
import UserAccount from '../models/UserAccount.js';

/**
 * Gives every buyer stored before the document types their type and a clean number («A1234567
 * PASAPORTE» → pasaporte, A1234567). It runs once, by itself, when the API starts; it can be repeated:
 * what is already right is left alone. What is not one number (a note, two cédulas) stays as it is, for
 * the review to show it. Two buyers whose numbers become the same are not joined: they
 * keep their numbers and the review shows them. The previous number stays in DataMigrationChange.
 * The log only has counts, never a document.
 */
export const DOCUMENT_TYPE_MIGRATION = 'buyer-document-types';
const BATCH = 500;
const STOPPED_AFTER_MS = 5 * 60 * 1000;

/** Marks the migration as running. false when it is done or another process has it */
const claim = async () => {
  const now = new Date();
  const stopped = new Date(now.getTime() - STOPPED_AFTER_MS);
  try {
    const { upsertedCount, modifiedCount } = await DataMigration.updateOne(
      { _id: DOCUMENT_TYPE_MIGRATION, $or: [{ status: 'failed' }, { status: 'running', heartbeatAt: { $lt: stopped } }] },
      { $set: { status: 'running', heartbeatAt: now }, $unset: { error: 1 } },
      { upsert: true },
    );
    return upsertedCount + modifiedCount > 0;
  } catch (error) {
    // It exists and is not free to take
    if (error.code === 11000) return false;
    throw error;
  }
};

/** Keeps the number a record had. Repeating it after a stop adds nothing */
const keepBefore = ({ recordId, field, ...change }) => DataMigrationChange.updateOne(
  { migration: DOCUMENT_TYPE_MIGRATION, recordId, field }, { $setOnInsert: change }, { upsert: true },
);

/**
 * The buyer signs in with the clean number; the password stays the one they have. Only the spelling of
 * the same document changes, so it is right for an account that also opens another company. false when
 * another account has the number.
 */
const respellAccount = async (clientId, idNumber) => {
  const membership = await User.findOne({ clientId, role: 'cliente' }).select('accountId').lean();
  const account = membership && await UserAccount.findById(membership.accountId).select('documentoIdentidad').lean();
  const before = account?.documentoIdentidad;
  if (!before || before === idNumber || cleanDocumentNumber(before) !== idNumber) return true;
  if (await UserAccount.exists({ documentoIdentidad: idNumber, _id: { $ne: account._id } })) return false;
  await UserAccount.updateOne({ _id: account._id, documentoIdentidad: before }, { $set: { documentoIdentidad: idNumber } });
  return true;
};

const adjustClients = async (summary, { apply }) => {
  const pending = { idNumber: { $nin: [null, ''] }, documentType: { $exists: false } };
  let last = null;
  for (;;) {
    const clients = await Client.find({ ...pending, ...(last && { _id: { $gt: last } }) }).sort({ _id: 1 }).limit(BATCH)
      .select('tenantId companyId idNumber').lean();
    if (!clients.length) break;
    last = clients[clients.length - 1]._id;
    const plain = [];
    for (const client of clients) {
      const { documentType, idNumber } = readDocument(client.idNumber);
      summary.buyers += 1;
      if (!documentType) { summary[/\d/.test(idNumber) && !isPlaceholderId(idNumber) ? 'unclear' : 'withoutDocument'] += 1; continue; }
      summary.types[documentType] = (summary.types[documentType] || 0) + 1;
      const stored = { _id: client._id, idNumber: client.idNumber };
      const { tenantId, companyId } = client;
      const rewritten = idNumber !== client.idNumber;
      const taken = rewritten && await Client.exists({ tenantId, companyId, idNumber, _id: { $ne: client._id } });
      if (taken) summary.numbersTaken += 1;
      if (!rewritten || taken) {
        plain.push({ updateOne: { filter: stored, update: { $set: { documentType } }, timestamps: false } });
        continue;
      }
      summary.numbersCleaned += 1;
      if (!apply) continue;
      await keepBefore({
        collectionName: 'clients', recordId: client._id, tenantId, companyId, field: 'idNumber', from: client.idNumber, to: idNumber,
      });
      // The account first: a stop between the two leaves the buyer pending, and the next run finishes both
      if (!await respellAccount(client._id, idNumber)) summary.accessKept += 1;
      await Client.updateOne(stored, { $set: { documentType, idNumber } }, { timestamps: false });
    }
    if (apply && plain.length) await Client.bulkWrite(plain, { ordered: false });
    if (apply) await DataMigration.updateOne({ _id: DOCUMENT_TYPE_MIGRATION }, { $set: { heartbeatAt: new Date() } });
  }
};

/** The other buyers written in a contract. A signed document is a file of its own and does not change */
const adjustCoBuyers = async (summary, { apply }) => {
  const contracts = await Contract.find({ 'contractDocument.coBuyers': { $elemMatch: { idNumber: { $nin: [null, ''] }, documentType: { $exists: false } } } })
    .select('tenantId companyId contractDocument.coBuyers').lean();
  for (const { _id, tenantId, companyId, contractDocument } of contracts) {
    for (const [i, buyer] of contractDocument.coBuyers.entries()) {
      const { documentType } = buyer.documentType ? {} : readDocument(buyer.idNumber);
      if (!documentType) continue;
      summary.coBuyers += 1;
      if (!apply) continue;
      const path = `contractDocument.coBuyers.${i}`;
      const idNumber = cleanDocumentNumber(buyer.idNumber);
      if (idNumber !== buyer.idNumber) {
        await keepBefore({
          collectionName: 'contracts', recordId: _id, tenantId, companyId, field: `${path}.idNumber`, from: buyer.idNumber, to: idNumber,
        });
      }
      await Contract.updateOne({ _id, [`${path}.idNumber`]: buyer.idNumber }, { $set: { [`${path}.documentType`]: documentType, [`${path}.idNumber`]: idNumber } }, { timestamps: false });
    }
  }
};

const adjust = async ({ apply }) => {
  const summary = { buyers: 0, types: {}, numbersCleaned: 0, numbersTaken: 0, unclear: 0, withoutDocument: 0, accessKept: 0, coBuyers: 0 };
  await adjustClients(summary, { apply });
  await adjustCoBuyers(summary, { apply });
  return summary;
};

/** What the adjustment would do, without writing anything */
export const previewDocumentTypes = () => adjust({ apply: false });

/** Runs the adjustment unless it was already done. Returns its counts, or null when there was nothing to run */
export const runDocumentTypeMigration = async ({ log = console.log } = {}) => {
  if (!await claim()) return null;
  try {
    const summary = await adjust({ apply: true });
    await DataMigration.updateOne({ _id: DOCUMENT_TYPE_MIGRATION }, { $set: { status: 'done', finishedAt: new Date(), summary } });
    log(`[MIGRATION] ${DOCUMENT_TYPE_MIGRATION}: ${JSON.stringify(summary)}`);
    return summary;
  } catch (error) {
    await DataMigration.updateOne({ _id: DOCUMENT_TYPE_MIGRATION }, { $set: { status: 'failed', error: error.name } });
    console.error(`[MIGRATION] ${DOCUMENT_TYPE_MIGRATION} stopped and will be tried again:`, errorForLog(error));
    return null;
  }
};

/** Runs it at the start, and again later while it is not done: it failed, or a process that stopped had it */
export const startDocumentTypeMigration = async () => {
  let done = false;
  try {
    await runDocumentTypeMigration();
    done = Boolean(await DataMigration.exists({ _id: DOCUMENT_TYPE_MIGRATION, status: 'done' }));
  } catch (error) {
    console.error(`[MIGRATION] ${DOCUMENT_TYPE_MIGRATION} could not start:`, errorForLog(error));
  }
  if (!done) setTimeout(startDocumentTypeMigration, STOPPED_AFTER_MS + 30 * 1000).unref();
};

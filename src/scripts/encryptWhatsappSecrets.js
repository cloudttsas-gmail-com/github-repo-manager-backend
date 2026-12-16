/**
 * Encrypts the WhatsApp token, PIN and key of the projects that were saved as plain text, and takes
 * what was encrypted with an earlier key to the current one (projects and numbers of Operix).
 * It can run as many times as needed: what is already encrypted with the current key is left alone,
 * and a number connected again while it runs is not written over. A value that cannot be read (its
 * key is missing) is reported and stays as it was. It never prints a value.
 *
 * Usage (MONGODB_URI and PLATFORM_SECRETS_KEY from the environment or .env):
 *   npm run migrate:whatsapp-secrets                       only counts, writes nothing
 *   npm run migrate:whatsapp-secrets -- --apply            encrypts
 *   npm run migrate:whatsapp-secrets -- --apply --decrypt  back to plain text in the projects, only
 *                                                          before returning to an API that cannot read them
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import Company from '../models/Company.js';
import PlatformWhatsappNumber from '../models/PlatformWhatsappNumber.js';
import { assertPlatformSecretsKey, decryptSecret, encryptSecret, isCurrent, isEncrypted, readSecret } from '../utils/secretBox.js';

const PROJECT_FIELDS = ['integrations.whatsappAccessToken', 'integrations.whatsappPin', 'integrations.whatsappApiKey'];
const PLATFORM_FIELDS = ['accessTokenEncrypted', 'pinEncrypted'];

const toCurrentKey = { pending: (value) => !isCurrent(value), convert: (value) => encryptSecret(readSecret(value)) };
const toPlainText = { pending: isEncrypted, convert: decryptSecret };

const valueAt = (doc, path) => path.split('.').reduce((value, key) => value?.[key], doc);

const migrate = async (Model, fields, { pending, convert }, { apply, label, log }) => {
  const docs = await Model.find({ $or: fields.map((field) => ({ [field]: { $nin: [null, ''] } })) }).select(fields.join(' ')).lean();
  let changed = 0;
  let failed = 0;
  for (const doc of docs) {
    const values = fields.map((field) => [field, valueAt(doc, field)]).filter(([, value]) => value && pending(value));
    let written = 0;
    for (const [field, value] of values) {
      let next;
      try {
        next = convert(value);
      } catch (error) {
        failed += 1;
        log(`[MIGRATION] ${label} ${doc._id}: ${field} could not be read and stays as it was (${error.message})`);
        continue;
      }
      if (!apply) { written += 1; continue; }
      // Only while it still holds the value that was read
      const result = await Model.updateOne({ _id: doc._id, [field]: value }, { $set: { [field]: next } }, { timestamps: false });
      written += result.modifiedCount;
    }
    if (written) log(`[MIGRATION] ${label} ${doc._id}: ${written} value(s)${apply ? ' written' : ' to write'}`);
    changed += written;
  }
  log(`[MIGRATION] ${label}: ${docs.length} with credentials, ${changed} value(s)${apply ? ' written' : ' to write'}, ${failed} unreadable`);
  return { changed, failed };
};

export const migrateWhatsappSecrets = async ({ apply = false, decrypt = false, log = console.log } = {}) => {
  assertPlatformSecretsKey();
  const projects = await migrate(Company, PROJECT_FIELDS, decrypt ? toPlainText : toCurrentKey, { apply, label: 'Project', log });
  // The numbers of Operix were always encrypted: they only change of key
  const platform = decrypt ? { changed: 0, failed: 0 } : await migrate(PlatformWhatsappNumber, PLATFORM_FIELDS, toCurrentKey, { apply, label: 'Operix number', log });
  return { changed: projects.changed + platform.changed, failed: projects.failed + platform.failed };
};

if (process.argv[1]?.endsWith('encryptWhatsappSecrets.js')) {
  dotenv.config();
  const apply = process.argv.includes('--apply');
  const run = async () => {
    if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
    assertPlatformSecretsKey();
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
    const { failed } = await migrateWhatsappSecrets({ apply, decrypt: process.argv.includes('--decrypt') });
    if (failed) process.exitCode = 1;
    if (!apply) console.log('[MIGRATION] Nothing was written. Run it again with --apply to write.');
  };
  run()
    .catch((error) => {
      console.error('[MIGRATION] Failed:', error.message);
      process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
}

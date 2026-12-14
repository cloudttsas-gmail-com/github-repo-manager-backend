import mongoose from 'mongoose';
import Company from '../models/Company.js';

/**
 * A project's automatic WhatsApp messages stay paused while the data imported into it is reviewed.
 * The pause lives on the project (`importReview`); no field means no pause. It never stops what a
 * person sends by hand, nor the access code.
 */

// skipReason of an automatic notice left out because its project was paused
export const IMPORT_REVIEW_SKIP = 'import_review';

// A document or an object with `_id` gives its id; an object without one (not a saved project) gives none
const idOf = (companyOrId) => {
  if (companyOrId && typeof companyOrId === 'object' && !(companyOrId instanceof mongoose.Types.ObjectId)) return companyOrId._id;
  return companyOrId;
};

/**
 * Whether the project is paused. Always read from the database: a partial project object
 * (e.g. selected with only `name`) cannot say, so it is never trusted.
 */
export const isImportReviewPaused = async (companyOrId) => {
  const id = idOf(companyOrId);
  if (!id || !mongoose.isValidObjectId(id)) return false;
  return Boolean(await Company.exists({ _id: id, 'importReview.pausedAt': { $exists: true } }));
};

/**
 * Pauses the project. A project already paused keeps the date and the author of its first pause.
 * A project that does not exist is not paused: { paused: false, already: false }.
 */
export const pauseForImport = async (companyId, { actor, file } = {}) => {
  const result = await Company.updateOne(
    { _id: companyId, 'importReview.pausedAt': { $exists: false } },
    { $set: { importReview: { pausedAt: new Date(), by: actor, file } } },
  );
  if (result.matchedCount === 0 && !(await Company.exists({ _id: companyId }))) return { paused: false, already: false };
  return { paused: true, already: result.modifiedCount === 0 };
};

/** Lifts the pause atomically. `resumed` is false when it was not paused any more; `review` is what was lifted. */
export const resumeImportReview = async (companyId) => {
  const before = await Company.findOneAndUpdate(
    { _id: companyId, 'importReview.pausedAt': { $exists: true } },
    { $unset: { importReview: 1 } },
    { new: false, projection: { importReview: 1 } },
  ).lean();
  return { resumed: Boolean(before), review: before?.importReview || null };
};

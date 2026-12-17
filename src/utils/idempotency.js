import IdempotencyKey from '../models/IdempotencyKey.js';
import AppError from './AppError.js';

/**
 * Claims the operation id a payment form sends (requestId) before anything is
 * changed. Returns a release function for when the operation fails, so it can
 * be retried. Requests without an id keep working as before.
 */
export const claimPaymentRequest = async (scope, requestId) => {
  if (!requestId) return async () => {};
  const key = `${scope}:${String(requestId).slice(0, 100)}`;
  try {
    await IdempotencyKey.create({ key });
  } catch (error) {
    if (error?.code === 11000) {
      throw new AppError('Este pago ya fue enviado. Revisa el historial antes de intentarlo de nuevo.', 409);
    }
    throw error;
  }
  return async () => {
    await IdempotencyKey.deleteOne({ key }).catch(() => {});
  };
};

const REPEATED_WAIT_MS = 4 * 60 * 1000;
const REPEATED_POLL_MS = 500;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Runs `work` once per request id. A browser or a proxy may send the same request twice without anyone
 * asking for it: the repeated one waits for the first and gets its answer. `work` resolves { status, body }.
 * A request without an id runs as before.
 */
export const answerOnce = async (scope, requestId, work) => {
  if (!requestId) return work();
  const key = `${scope}:${String(requestId).slice(0, 100)}`;
  try {
    await IdempotencyKey.create({ key });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const limit = Date.now() + REPEATED_WAIT_MS;
    while (Date.now() < limit) {
      const first = await IdempotencyKey.findOne({ key }).select('response').lean();
      if (!first) break;
      if (first.response) return first.response;
      await wait(REPEATED_POLL_MS);
    }
    throw new AppError('Este envío se repitió y el primero no terminó. Revisa los datos antes de intentarlo de nuevo.', 409);
  }
  try {
    const response = await work();
    // The work is already done: not being able to keep its answer never turns it into a failure
    await IdempotencyKey.updateOne({ key }, { $set: { response } }).catch(() => {});
    return response;
  } catch (error) {
    await IdempotencyKey.deleteOne({ key }).catch(() => {});
    throw error;
  }
};

/**
 * Runs `work` while nobody else runs one with the same key; the others get a 409 with `message`. A key
 * older than `staleMs` belongs to a process that died and does not count.
 */
export const runAlone = async (key, work, { message, staleMs = 10 * 60 * 1000 }) => {
  await IdempotencyKey.deleteOne({ key, createdAt: { $lt: new Date(Date.now() - staleMs) } });
  let claim;
  try {
    claim = await IdempotencyKey.create({ key });
  } catch (error) {
    if (error?.code === 11000) throw new AppError(message, 409);
    throw error;
  }
  try {
    return await work();
  } finally {
    await IdempotencyKey.deleteOne({ _id: claim._id }).catch(() => {});
  }
};

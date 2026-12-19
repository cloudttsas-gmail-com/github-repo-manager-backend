import Quota, { QUOTA_CANCELLED } from '../models/Quota.js';
import Contract from '../models/Contract.js';
import AppError from '../utils/AppError.js';
import { assertContractOpen } from './contractTermination.service.js';
import { spreadOverpayments } from './importOverpayment.service.js';

const MAX_REASON = 1000;

/** The state a quota takes with what it received: paid when it covers its value, else by its due date. */
const statusFor = (quota, amountPaid) => {
  if (amountPaid >= (quota.value || 0)) return 'pagado';
  return quota.dueDate && new Date(quota.dueDate) < new Date() ? 'mora' : 'pendiente';
};

/**
 * «Corregir valor pagado»: sets by hand what one quota received. The value the contract fixes for
 * the quota never changes; its state follows the new amount and the correction is kept in the quota
 * (from, to, reason, who) besides the audit log. The payments themselves are not touched.
 * @returns {Promise<{ quota, from: number, to: number }>}
 */
const reasonOf = (reason) => {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw new AppError('Escribe el motivo de la corrección', 400);
  if (text.length > MAX_REASON) throw new AppError(`El motivo no puede pasar de ${MAX_REASON} caracteres`, 400);
  return text;
};

/** The quota and its open contract, or the error the user sees */
const openQuota = async ({ quotaId, tenantId, companyId }) => {
  const quota = await Quota.findOne({ _id: quotaId, tenantId, companyId });
  if (!quota) throw new AppError('Cuota no encontrada', 404);
  if (quota.status === QUOTA_CANCELLED) throw new AppError('La cuota está anulada: su valor pagado no se corrige', 400);
  const contract = await Contract.findOne({ _id: quota.contract, tenantId, companyId });
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  assertContractOpen(contract, 'Este contrato está terminado: sus cuotas ya no se corrigen.');
  return quota;
};

export const correctQuotaPaidAmount = async ({ quotaId, tenantId, companyId, amountPaid, reason, user }) => {
  const text = reasonOf(reason);
  const amount = typeof amountPaid === 'string' && amountPaid.trim() === '' ? NaN : Number(amountPaid);
  if (amountPaid === null || typeof amountPaid === 'boolean' || !Number.isFinite(amount) || amount < 0) {
    throw new AppError('El valor pagado debe ser un número mayor o igual a 0', 400);
  }

  const quota = await openQuota({ quotaId, tenantId, companyId });

  const from = quota.amountPaid || 0;
  const to = Math.round(amount * 100) / 100;
  if (from === to) throw new AppError('La cuota ya tiene ese valor pagado', 400);

  quota.amountPaid = to;
  quota.status = statusFor(quota, to);
  quota.paidAmountCorrections.push({ from, to, reason: text, by: user?._id, byName: user?.name || user?.fullName });
  await quota.save();
  return { quota, from, to };
};

/**
 * «Llevar el excedente a las siguientes cuotas»: what one quota received above its value goes, as a
 * payment in the app does, to the quotas of the contract that still owe something (initial quotas
 * first, then by number). No quota changes its value and the contract's total paid stays: what does
 * not fit once every quota is paid stays on the quota. Each quota keeps the correction (from, to,
 * reason, who), as «Corregir valor pagado» does. The payments themselves are not touched.
 * @returns {Promise<{ quota, moves: { number, type, amount }[], left: number }>}
 */
export const spreadQuotaExcess = async ({ quotaId, tenantId, companyId, reason, user }) => {
  const text = reasonOf(reason);
  const quota = await openQuota({ quotaId, tenantId, companyId });
  if (!((quota.amountPaid || 0) - (quota.value || 0) >= 1)) throw new AppError('Esta cuota no tiene pagado más de su valor', 400);

  // The plan's quotas (not the charges of a concept) that can still take money
  const quotas = await Quota.find({ contract: quota.contract, tenantId, companyId, concept: { $in: [null, ''] }, status: { $ne: QUOTA_CANCELLED } });
  const before = new Map(quotas.map((q) => [String(q._id), q.amountPaid || 0]));
  const plain = quotas.map((q) => ({ id: String(q._id), type: q.type, number: q.number, value: q.value || 0, amountPaid: q.amountPaid || 0 }));
  const source = plain.find((q) => q.id === String(quota._id));
  // Only this quota's excess moves: the others keep what they have
  const others = plain.filter((q) => q !== source).map((q) => ({ ...q, amountPaid: Math.min(q.amountPaid, q.value) }));
  const extraOf = new Map(plain.filter((q) => q !== source).map((q) => [q.id, Math.max(0, q.amountPaid - q.value)]));
  const { moves, leftover } = spreadOverpayments([source, ...others]);
  if (!moves.length) throw new AppError('Las demás cuotas del contrato ya están pagadas: no hay a dónde llevar el excedente', 400);
  const left = leftover.get(source) || 0;
  source.amountPaid += left;

  const by = { by: user?._id, byName: user?.name || user?.fullName };
  const note = `${text} (excedente de la cuota ${quota.type === 'inicial' ? 'inicial ' : ''}#${quota.number})`;
  const changed = [source, ...others].filter((q) => q.amountPaid + (extraOf.get(q.id) || 0) !== before.get(q.id));
  for (const item of changed) {
    const doc = quotas.find((q) => String(q._id) === item.id);
    const from = doc.amountPaid || 0;
    const to = Math.round((item.amountPaid + (extraOf.get(item.id) || 0)) * 100) / 100;
    doc.amountPaid = to;
    doc.status = statusFor(doc, to);
    doc.paidAmountCorrections.push({ from, to, reason: note, ...by });
    await doc.save();
  }
  return {
    quota: quotas.find((q) => String(q._id) === source.id),
    moves: moves.map((m) => ({ number: m.to.number, type: m.to.type, amount: m.amount })),
    left,
  };
};

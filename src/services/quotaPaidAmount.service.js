import Quota, { QUOTA_CANCELLED } from '../models/Quota.js';
import Contract from '../models/Contract.js';
import AppError from '../utils/AppError.js';
import { assertContractOpen } from './contractTermination.service.js';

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
export const correctQuotaPaidAmount = async ({ quotaId, tenantId, companyId, amountPaid, reason, user }) => {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw new AppError('Escribe el motivo de la corrección', 400);
  if (text.length > MAX_REASON) throw new AppError(`El motivo no puede pasar de ${MAX_REASON} caracteres`, 400);
  const amount = typeof amountPaid === 'string' && amountPaid.trim() === '' ? NaN : Number(amountPaid);
  if (amountPaid === null || typeof amountPaid === 'boolean' || !Number.isFinite(amount) || amount < 0) {
    throw new AppError('El valor pagado debe ser un número mayor o igual a 0', 400);
  }

  const quota = await Quota.findOne({ _id: quotaId, tenantId, companyId });
  if (!quota) throw new AppError('Cuota no encontrada', 404);
  if (quota.status === QUOTA_CANCELLED) throw new AppError('La cuota está anulada: su valor pagado no se corrige', 400);
  const contract = await Contract.findOne({ _id: quota.contract, tenantId, companyId });
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  assertContractOpen(contract, 'Este contrato está terminado: sus cuotas ya no se corrigen.');

  const from = quota.amountPaid || 0;
  const to = Math.round(amount * 100) / 100;
  if (from === to) throw new AppError('La cuota ya tiene ese valor pagado', 400);

  quota.amountPaid = to;
  quota.status = statusFor(quota, to);
  quota.paidAmountCorrections.push({ from, to, reason: text, by: user?._id, byName: user?.name || user?.fullName });
  await quota.save();
  return { quota, from, to };
};

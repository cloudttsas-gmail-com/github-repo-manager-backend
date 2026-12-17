import mongoose from 'mongoose';
import Contract from '../models/Contract.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import Quota, { UNPAID_QUOTA_STATUSES } from '../models/Quota.js';
import AppError from '../utils/AppError.js';
import { overdueCutoff } from '../utils/businessDays.js';
import { importedDueDate } from '../utils/importedDueDate.js';
import { graceRules } from './businessCalendar.service.js';
import { assertContractOpen } from './contractTermination.service.js';
import { historyAuthor, pushHistory } from './paymentPlan.service.js';
import { addMonthsClamped, fromCalendarDate, toCalendarDate, toISODate } from './paymentPlanRules.js';

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

const isoDay = (date) => (date ? toISODate(toCalendarDate(date)) : null);

const readDay = (value, label) => {
  if (value === undefined || value === null || value === '') return null;
  const [year, month, day] = YMD.test(value) ? value.split('-').map(Number) : [];
  const date = year ? fromCalendarDate({ y: year, m: month - 1, d: day }) : null;
  if (!date || isoDay(date) !== value || year < MIN_YEAR || year > MAX_YEAR) throw new AppError(`La ${label} no es válida`, 400);
  return date;
};

/**
 * Corrects the dates an import read wrong: contract date, start of the quotas and payment day.
 * The import derives the rest from them, so it follows: the due date of the regular quotas that still
 * have the imported one (a quota moved by hand stays) and the date of the imported payments, which is the
 * due date of their quota or, for the initial ones, the contract date. Money never changes.
 * Returns { contract, changes, movedQuotas, movedPayments }.
 */
export const editImportedDates = async ({ tenantId, companyId, contractId, contractDate, startDate, paymentDay, req }) => {
  const scope = { tenantId, companyId };
  const nextContract = readDay(contractDate, 'fecha del contrato');
  const nextStart = readDay(startDate, 'fecha de inicio de las cuotas');
  const nextDay = paymentDay === undefined || paymentDay === null || paymentDay === '' ? null : Number(paymentDay);
  if (nextDay !== null && !(Number.isInteger(nextDay) && nextDay >= 1 && nextDay <= 31)) throw new AppError('El día de pago debe estar entre 1 y 31', 400);

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      const contract = await Contract.findOne({ _id: contractId, ...scope }).session(session);
      if (!contract) throw new AppError('Contrato no encontrado', 404);
      assertContractOpen(contract);
      if (contract.excelRowId == null) throw new AppError('Estas fechas solo se corrigen en contratos importados de Excel', 400);

      const before = { contractDate: isoDay(contract.contractDate), startDate: isoDay(contract.startDate), paymentDay: contract.paymentDay || null };
      const start = nextStart || contract.startDate;
      const day = nextDay || contract.paymentDay || null;
      const planChanges = Boolean(start) && (isoDay(start) !== before.startDate || day !== before.paymentDay);
      const dateChanges = nextContract && isoDay(nextContract) !== before.contractDate;
      if (!planChanges && !dateChanges) throw new AppError('No hay ninguna fecha distinta para guardar', 400);

      const quotas = await Quota.find({ contract: contract._id, ...scope }).session(session);
      const payments = await PaymentAttempt.find({ ...scope, contractId: contract._id, source: 'import', status: 'APROBADO' }).session(session);
      const paymentOf = new Map(payments.filter((p) => p.quotas.length === 1).map((p) => [String(p.quotas[0].quotaId), p]));
      let movedQuotas = 0;
      let movedPayments = 0;
      const movePayment = async (quota, from, to) => {
        const payment = paymentOf.get(String(quota._id));
        // One whose date someone corrected by hand stays
        if (!payment || isoDay(payment.fechaPago) !== isoDay(from)) return;
        payment.fechaPago = to;
        await payment.save({ session });
        quota.paymentDate = to;
        movedPayments += 1;
      };

      if (planChanges) {
        const base = toCalendarDate(start);
        const cutoff = overdueCutoff(new Date(), graceRules(companyId));
        for (const quota of quotas.filter((q) => q.type !== 'inicial' && !q.concept && q.number > 0)) {
          const imported = contract.startDate ? importedDueDate(contract.startDate, contract.paymentDay, quota.number) : null;
          if (imported && isoDay(quota.dueDate) !== isoDay(imported)) continue;
          const due = fromCalendarDate(addMonthsClamped(base, quota.number - 1, day || base.d));
          await movePayment(quota, quota.dueDate, due);
          quota.dueDate = due;
          if (UNPAID_QUOTA_STATUSES.includes(quota.status)) quota.status = due < cutoff ? 'mora' : 'pendiente';
          await quota.save({ session });
          movedQuotas += 1;
        }
        contract.startDate = fromCalendarDate(base);
        if (day) contract.paymentDay = day;
      }
      if (dateChanges) {
        for (const quota of quotas.filter((q) => q.type === 'inicial')) {
          if (!contract.contractDate) break;
          await movePayment(quota, contract.contractDate, nextContract);
          if (quota.isModified()) await quota.save({ session });
        }
        contract.contractDate = nextContract;
      }

      const after = { contractDate: isoDay(contract.contractDate), startDate: isoDay(contract.startDate), paymentDay: contract.paymentDay || null };
      pushHistory(contract, {
        kind: 'import_correction',
        summary: `Fechas importadas corregidas: ${movedQuotas} ${movedQuotas === 1 ? 'cuota cambió' : 'cuotas cambiaron'} de vencimiento`,
        changes: { before, after, movedQuotas, movedPayments },
        ...historyAuthor(req),
      });
      await contract.save({ session });
      result = { contract, changes: { before, after }, movedQuotas, movedPayments };
    });
    return result;
  } finally {
    await session.endSession();
  }
};

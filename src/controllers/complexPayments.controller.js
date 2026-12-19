import { catchAsync } from '../utils/catchAsync.js';
import { logAudit } from '../utils/auditLogger.js';
import {
  listPayments, previewPayment, registerPayment, reversePayment,
} from '../services/complex/unitPayments.service.js';
import { paymentReceipt } from '../services/complex/unitStatement.service.js';
import { buildUnitReceiptPdf } from '../utils/unitReceipt.js';

const MODULE = 'COMPLEX_PAYMENTS';

/** Who acts: the scope of the complex plus the account, kept on what is registered or reversed. */
const actorScope = (user) => ({ tenantId: user.tenantId, companyId: user.companyId, accountId: user.accountId || user._id || null });

/** Logs an action on a payment inside its transaction. */
export const paymentAudit = (req, action) => (session, payment, details) => logAudit(req, {
  action, module: MODULE, targetId: String(payment._id), session, details,
});

export const getPayments = catchAsync(async (req, res) => {
  const { payments, pagination } = await listPayments(req.user, req.query);
  res.json({ success: true, data: payments, pagination });
});

export const postPaymentPreview = catchAsync(async (req, res) => {
  res.json({ success: true, data: await previewPayment(req.user, req.body) });
});

export const postPayment = catchAsync(async (req, res) => {
  const data = await registerPayment(actorScope(req.user), req.body, { audit: paymentAudit(req, 'REGISTER_UNIT_PAYMENT') });
  res.status(201).json({ success: true, data });
});

export const postReversePayment = catchAsync(async (req, res) => {
  const data = await reversePayment(actorScope(req.user), req.params.id, {
    reason: req.body?.reason, audit: paymentAudit(req, 'REVERSE_UNIT_PAYMENT'), onCreditApplied: paymentAudit(req, 'APPLY_UNIT_CREDIT'),
  });
  res.json({ success: true, data });
});

/** The receipt of a payment: a PDF, or its data with `?format=json`. */
export const getPaymentReceipt = catchAsync(async (req, res) => {
  const { logo, ...data } = await paymentReceipt(req.user, req.params.id);
  if (req.query.format === 'json') return res.json({ success: true, data });
  const pdf = await buildUnitReceiptPdf({ ...data, logo });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename=recibo-${data.receiptNumber || data._id}.pdf`);
  return res.send(pdf);
});

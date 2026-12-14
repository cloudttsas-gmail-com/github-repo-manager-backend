import mongoose from 'mongoose';

const { ObjectId } = mongoose.Schema.Types;

/**
 * A WhatsApp notice to a buyer that Operix sends on its own (plan de pagos, quota reminders,
 * rejected payment). It waits in this queue until the project's contact hours (Ley 2300) and is
 * checked again right before it goes out: opt-out, a payment already made or in review, and, for
 * collection reminders, the weekly limit.
 */
const scheduledNoticeSchema = new mongoose.Schema({
  tenantId: { type: ObjectId, ref: 'Tenant', required: true },
  companyId: { type: ObjectId, ref: 'Company', required: true },
  // Missing only in a held notice to someone of the team (commissions, deadline change)
  clientId: { type: ObjectId, ref: 'Client' },
  contractId: { type: ObjectId, ref: 'Contract' },
  quotaId: { type: ObjectId, ref: 'Quota' },
  paymentAttemptId: { type: ObjectId, ref: 'PaymentAttempt' },
  // The notice (operix_<notice>); the queued ones are plan_pagos, plan_actualizado, cuota_por_vencer,
  // cuota_vencida and pago_rechazado, the held ones may be any notice the project turned off
  notice: { type: String, required: true },
  // One notice per key: the same reminder of a quota is never queued twice
  key: { type: String, required: true, unique: true },
  // Collection reminders count for the weekly limit of Ley 2300; the other notices answer what the buyer or the team did
  collection: { type: Boolean, default: false },
  // Data fixed when the notice was queued (the reason of a rejection, the amount reported…)
  values: { type: mongoose.Schema.Types.Mixed, default: {} },
  // held: the project had this notice turned off; it waits for someone to send it by hand (noticeManual.service.js)
  status: { type: String, enum: ['queued', 'held', 'sending', 'sent', 'skipped', 'failed'], default: 'queued' },
  // A held notice that was meant to go out right away (welcome, receipt…): `values` and `phone` are all it needs
  immediate: { type: Boolean, default: false },
  // Queued by a person (manual batch send from Destinatarios de avisos, or a held notice sent by hand):
  // the queue sends it even if the notice is off in the project or the buyer is left out of the automatic one
  manual: { type: Boolean, default: false },
  // Bogotá day (YYYY-MM-DD) of the manual decision: one manual send per contract (or quota) and day
  manualDay: String,
  // Who sent it by hand (or, for a reminder skipped because it went by hand, who decided it)
  sentBy: { accountId: ObjectId, name: String, email: String, role: String, ip: String },
  skipReason: String,
  error: String,
  scheduledAt: { type: Date, default: Date.now },
  // Set when the notice is claimed, so a message whose fate is unknown still counts for the weekly limit
  sentAt: Date,
  phone: String,
  // Meta template that went out (a «por vencer» due on a Sunday or holiday may use operix_cuota_por_vencer_festivo)
  template: String,
  waMessageId: String,
}, { timestamps: true });

scheduledNoticeSchema.index({ status: 1, scheduledAt: 1 });
scheduledNoticeSchema.index({ companyId: 1, notice: 1, status: 1 });
scheduledNoticeSchema.index({ tenantId: 1, companyId: 1, clientId: 1, collection: 1, sentAt: 1 });

const ScheduledNotice = mongoose.model('ScheduledNotice', scheduledNoticeSchema);

export default ScheduledNotice;

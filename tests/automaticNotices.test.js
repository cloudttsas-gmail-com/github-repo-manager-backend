import 'dotenv/config';
import crypto from 'crypto';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import ScheduledNotice from '../src/models/ScheduledNotice.js';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import AuditLog from '../src/models/AuditLog.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { isWithinContactHours, resolveContactPolicy } from '../src/services/contactPolicy.service.js';
import { isBusinessDay } from '../src/utils/businessDays.js';
import {
  planQuotaReminders, processScheduledNotices, queuePaymentPlanNotice, queueRejectedPaymentNotice, resolveReminders, validateReminders,
} from '../src/services/automaticNotices.service.js';
import { DEFAULT_TEMPLATES, quotaNumberText, sendCompanyNotice } from '../src/services/whatsappTemplates.service.js';
import { projectAccountants } from '../src/services/commission.service.js';
import { registerPortalUserForClient, resendWelcomeNotification } from '../src/utils/clientAuthHelper.js';
import { mediaMessageText } from '../src/controllers/whatsapp.controller.js';

const stamp = Date.now();
const password = 'Password123!';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// A morning a few weeks ahead, inside the legal hours, whose neighbour days (the quotas below fall
// due from 1 day before to 3 days after) are business days: a holiday there moves a due date and
// the reminders with it, so the cases would depend on the day the suite runs
const bogotaYmd = (date) => new Date(date.getTime() - 5 * HOUR).toISOString().slice(0, 10);
const calmAround = (at) => [-1, 0, 1, 2, 3].every((d) => isBusinessDay(bogotaYmd(new Date(at.getTime() + d * DAY))));
const firstOpenMorning = (from) => {
  let at = new Date(from);
  while (!isWithinContactHours(at, resolveContactPolicy()) || new Date(at.getTime() - 5 * HOUR).getUTCHours() !== 10 || !calmAround(at)) at = new Date(at.getTime() + HOUR);
  return at;
};
const NOW = firstOpenMorning(Date.now() + 21 * DAY);
const SUNDAY = (() => {
  let at = new Date(NOW.getTime() + DAY);
  while (new Date(at.getTime() - 5 * HOUR).getUTCDay() !== 0) at = new Date(at.getTime() + DAY);
  return at;
})();
const fromNow = (days) => new Date(NOW.getTime() + days * DAY);

const bodyOf = (components) => components.find((c) => c.type === 'body').parameters.map((p) => p.text);

describe('Automatic WhatsApp notices (plan, reminders, rejected payment)', () => {
  let org;
  let otherCompany;
  const sent = [];
  const original = {};
  const buyers = {};
  // Ids are unique in Meta, even after a test empties `sent`
  let sentCount = 0;

  const buyer = async (key, phone, extra = {}) => {
    const client = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: `Comprador ${key}`, idNumber: `N${key}${stamp}`, phone, ...extra });
    const contract = await Contract.create({ tenantId: org.tenantId, companyId: org.companyId, client: client._id, lot: new mongoose.Types.ObjectId(), totalValue: 1000000 });
    buyers[key] = { client, contract };
    return buyers[key];
  };
  const quota = (key, dueInDays, extra = {}) => Quota.create({
    tenantId: org.tenantId, companyId: org.companyId, contract: buyers[key].contract._id, number: 4, type: 'normal', value: 300000,
    status: 'pendiente', dueDate: fromNow(dueInDays), ...extra,
  });
  const company = () => Company.findById(org.companyId);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner notices', fullName: 'Owner notices', email: `owner.${stamp}@notices.test`, password, confirmPassword: password,
      tenantName: `Tenant notices ${stamp}`, companyName: `Company notices ${stamp}`,
    });
    org = { token: res.body.data.accessToken, companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId) };
    await Company.updateOne({ _id: org.companyId }, {
      slug: `notices-${stamp}`,
      'integrations.whatsappConnectedAt': new Date(), 'integrations.whatsappAccessToken': 'token', 'integrations.whatsappPhoneId': `nphone${stamp}`,
      reminders: { enabled: true, daysBefore: 3 },
    });
    otherCompany = await Company.create({ tenantId: org.tenantId, name: `Otro proyecto ${stamp}`, slug: `otro-${stamp}` });

    original.sendTemplateMessage = whatsappService.sendTemplateMessage;
    original.notifications = process.env.ENABLE_NOTIFICATIONS;
    original.secret = process.env.META_APP_SECRET;
    process.env.ENABLE_NOTIFICATIONS = 'true';
    whatsappService.sendTemplateMessage = async (account, to, name, language, components) => {
      sent.push({ to, name, components });
      sentCount += 1;
      return { messages: [{ id: `wamid.n${sentCount}.${stamp}` }] };
    };

    await buyer('soon', '3002220001');
    await quota('soon', 2);
    await buyer('late', '3002220002');
    await quota('late', -8);
    await buyer('ancient', '3002220003');
    await quota('ancient', -100);
    await buyer('optout', '3002220004', { contactConsent: { status: 'baja' } });
    await quota('optout', -1);
    await buyer('paid', '3002220005');
    await quota('paid', -1, { status: 'pagado', amountPaid: 300000 });
  });

  afterAll(async () => {
    whatsappService.sendTemplateMessage = original.sendTemplateMessage;
    if (original.notifications === undefined) delete process.env.ENABLE_NOTIFICATIONS; else process.env.ENABLE_NOTIFICATIONS = original.notifications;
    if (original.secret === undefined) delete process.env.META_APP_SECRET; else process.env.META_APP_SECRET = original.secret;
    const tenantIds = [org?.tenantId].filter(Boolean);
    const conversations = await Conversation.find({ tenantId: { $in: tenantIds.map(String) } }).select('_id').lean();
    await Message.deleteMany({ conversationId: { $in: conversations.map((c) => c._id) } });
    await Conversation.deleteMany({ tenantId: { $in: tenantIds.map(String) } });
    await ScheduledNotice.deleteMany({ tenantId: { $in: tenantIds } });
    await PaymentAttempt.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /notices\.test$/ });
  });

  it('numbers initial quotas apart from ordinary ones', () => {
    expect(quotaNumberText({ type: 'normal', number: 5 })).toBe('5');
    expect(quotaNumberText({ type: 'inicial', number: 2 })).toBe('inicial 2');
    expect(quotaNumberText({ type: 'inicial', number: 0 })).toBe('de separación');
  });

  it('keeps reminders off by default and only accepts the offered days', () => {
    expect(resolveReminders()).toEqual({ enabled: false, daysBefore: 3 });
    expect(() => validateReminders({ daysBefore: 4 })).toThrow();
    expect(validateReminders({ enabled: true, daysBefore: 5 })).toEqual({ enabled: true, daysBefore: 5 });
  });

  it('has a template for the team commission notice', () => {
    expect(DEFAULT_TEMPLATES.operix_aviso_comision.category).toBe('UTILITY');
  });

  it('plans one reminder per quota and step, never for old debts, paid quotas or twice', async () => {
    const queued = await planQuotaReminders(await company(), NOW);
    expect(queued).toBe(3);
    expect(await planQuotaReminders(await company(), NOW)).toBe(0);
    const notices = await ScheduledNotice.find({ companyId: org.companyId }).lean();
    const byClient = Object.fromEntries(notices.map((n) => [String(n.clientId), n.notice]));
    expect(byClient[String(buyers.soon.client._id)]).toBe('cuota_por_vencer');
    expect(byClient[String(buyers.late.client._id)]).toBe('cuota_vencida');
    expect(byClient[String(buyers.optout.client._id)]).toBe('cuota_vencida');
    expect(byClient[String(buyers.ancient.client._id)]).toBeUndefined();
    expect(byClient[String(buyers.paid.client._id)]).toBeUndefined();
    expect(notices.every((n) => n.collection)).toBe(true);
  });

  it('waits outside the contact hours and sends inside them, skipping opted-out buyers', async () => {
    sent.length = 0;
    await processScheduledNotices(() => SUNDAY);
    expect(sent).toHaveLength(0);

    await processScheduledNotices(() => NOW);
    const names = sent.map((s) => s.name).sort();
    expect(names).toEqual(['operix_cuota_por_vencer', 'operix_cuota_vencida']);
    const soon = sent.find((s) => s.name === 'operix_cuota_por_vencer');
    expect(soon.to).toBe('+573002220001');
    expect(bodyOf(soon.components).slice(0, 2)).toEqual(['Comprador soon', '4']);
    expect(bodyOf(soon.components)[3]).toBe('$300.000');
    expect(soon.components.find((c) => c.type === 'button').parameters[0].text).toBe(`notices-${stamp}/payments`);

    const optedOut = await ScheduledNotice.findOne({ clientId: buyers.optout.client._id }).lean();
    expect(optedOut).toMatchObject({ status: 'skipped', skipReason: 'opted_out' });
    const late = await ScheduledNotice.findOne({ clientId: buyers.late.client._id }).lean();
    expect(late.status).toBe('sent');
    expect(late.waMessageId).toMatch(/^wamid\.n/);
  });

  it('keeps the weekly limit of Ley 2300 across reminders', async () => {
    const another = await quota('late', -15, { number: 5 });
    await ScheduledNotice.create({
      tenantId: org.tenantId, companyId: org.companyId, clientId: buyers.late.client._id, contractId: buyers.late.contract._id, quotaId: another._id,
      notice: 'cuota_vencida', key: `test:${another._id}`, collection: true, scheduledAt: NOW,
    });
    sent.length = 0;
    await processScheduledNotices(() => NOW);
    expect(sent).toHaveLength(0);
    const skipped = await ScheduledNotice.findOne({ key: `test:${another._id}` }).lean();
    expect(skipped).toMatchObject({ status: 'skipped', skipReason: 'weekly_limit' });
  });

  it('leaves out of the automatic, manual and campaign sends the buyers the team excluded, without touching their opt-out', async () => {
    const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
    const q = `companyId=${org.companyId}`;
    const auto = await buyer('exauto', '3002220021');
    await quota('exauto', -8);
    const both = await buyer('exboth', '3002220022');
    await quota('exboth', -8);
    const free = await buyer('exfree', '3002220023');
    await quota('exfree', -8);
    const put = (body) => auth(request(app).put(`/api/whatsapp/client-exclusions?${q}`)).send(body);
    try {
      expect((await put({ clientIds: [String(auto.client._id)], notice: 'cuota_vencida', mode: 'auto' })).statusCode).toBe(400);
      expect((await put({ clientIds: [String(auto.client._id)], notice: 'codigo', mode: 'auto', reason: 'x' })).statusCode).toBe(400);
      expect((await put({ clientIds: [String(otherCompany._id)], notice: 'all', mode: 'both', reason: 'x' })).statusCode).toBe(404);
      const one = await put({ clientIds: [String(auto.client._id)], notice: 'cuota_vencida', mode: 'auto', reason: 'Acuerdo de pago en curso' });
      expect(one.statusCode).toBe(200);
      expect((await put({ clientIds: [String(both.client._id)], notice: 'all', mode: 'both', reason: 'Proceso jurídico' })).statusCode).toBe(200);
      expect(await AuditLog.findOne({ action: 'WHATSAPP_CLIENT_EXCLUDED', tenantId: org.tenantId }).lean()).toBeTruthy();
      const saved = await Client.findById(auto.client._id).lean();
      expect(saved.noticeExclusions).toMatchObject([{ notice: 'cuota_vencida', mode: 'auto', reason: 'Acuerdo de pago en curso' }]);
      const tokenRole = JSON.parse(Buffer.from(org.token.split('.')[1], 'base64url').toString()).role;
      expect(saved.noticeExclusions[0].by).toMatchObject({ role: tokenRole });
      expect(saved.noticeExclusions[0].by.email).toBeTruthy();
      expect(typeof saved.noticeExclusions[0].by.ip).toBe('string');
      expect(saved.noticeExclusions[0].by.ip.length).toBeGreaterThan(0);
      expect(saved.contactConsent?.status || 'sin_registro').toBe('sin_registro');

      const options = await auth(request(app).get('/api/whatsapp/client-exclusions/options'));
      expect(options.body.data.options[0]).toMatchObject({ notice: 'all' });
      expect(options.body.data.options.map((o) => o.notice)).not.toContain('codigo');

      sent.length = 0;
      await processScheduledNotices(() => NOW, { plan: true });
      const reached = sent.filter((x) => x.name === 'operix_cuota_vencida').map((x) => x.to);
      expect(reached).toContain('+573002220023');
      expect(reached).not.toContain('+573002220021');
      expect(reached).not.toContain('+573002220022');
      expect(await ScheduledNotice.findOne({ clientId: auto.client._id, notice: 'cuota_vencida' }).lean()).toMatchObject({ status: 'held' });
      expect(await ScheduledNotice.findOne({ clientId: both.client._id, notice: 'cuota_vencida' }).lean()).toMatchObject({ status: 'skipped', skipReason: 'client_excluded' });

      // Right-away notices: dropped for «both», kept for a manual send for «auto»
      const company0 = await company();
      expect(await sendCompanyNotice({ company: company0, to: '3002220022', clientId: both.client._id, notice: 'bienvenida', values: { clientName: 'x' } }))
        .toMatchObject({ success: false, held: false, clientExcluded: true });
      await put({ clientIds: [String(auto.client._id)], notice: 'bienvenida', mode: 'auto', reason: 'Ya lo saludamos' });
      expect(await sendCompanyNotice({ company: company0, to: '3002220021', clientId: auto.client._id, notice: 'bienvenida', values: { clientName: 'x' } }))
        .toMatchObject({ success: false, held: true, clientExcluded: true });
      expect(sent.filter((x) => x.name === 'operix_bienvenida')).toHaveLength(0);

      // In «Enviar manualmente» a buyer excluded from the manual sends is not listed, only counted
      await ScheduledNotice.create({
        tenantId: org.tenantId, companyId: org.companyId, clientId: both.client._id, notice: 'cuota_vencida', key: `exboth-held:${stamp}`,
        status: 'held', immediate: true, phone: '+573002220022', values: { clientName: 'Comprador exboth' },
      });
      const held = await auth(request(app).get(`/api/whatsapp/notices/cuota_vencida/held?${q}`));
      expect(held.statusCode).toBe(200);
      expect(held.body.data.items.map((i) => i.phone)).toContain('+573002220021');
      expect(held.body.data.items.map((i) => i.phone)).not.toContain('+573002220022');
      expect(held.body.data.excluded).toEqual([{ clientId: String(both.client._id), name: 'Comprador exboth' }]);
      const bothHeld = await ScheduledNotice.findOne({ key: `exboth-held:${stamp}` }).lean();
      const { sendHeldNotices } = await import('../src/services/noticeManual.service.js');
      expect(await sendHeldNotices(company0, 'cuota_vencida', [String(bothHeld._id)], { name: 'Test' }, NOW))
        .toEqual([{ id: String(bothHeld._id), result: 'skipped', reason: 'client_excluded' }]);

      // Envíos leave out a buyer excluded from every notice
      const { buildAudience } = await import('../src/services/campaignAudience.service.js');
      const audience = await buildAudience({
        tenantId: org.tenantId, companyId: org.companyId, filters: { mora: 'all', clientIds: [String(both.client._id), String(free.client._id)] },
        exclusions: { pendingPayment: false, openPromise: false }, category: 'UTILITY', policy: { weeklyLimit: 99 }, contacts: new Map(),
      }, NOW);
      expect(audience.reasons.get(String(both.client._id))).toBe('client_excluded');
      expect(audience.recipients.map((r) => String(r.client._id))).toEqual([String(free.client._id)]);

      const back = await put({ clientIds: [String(both.client._id)], notice: 'all', mode: null });
      expect(back.statusCode).toBe(200);
      expect((await Client.findById(both.client._id).lean()).noticeExclusions).toEqual([]);
    } finally {
      await Client.updateMany({ _id: { $in: [auto.client._id, both.client._id] } }, { $unset: { noticeExclusions: 1 } });
      await ScheduledNotice.updateMany({ companyId: org.companyId, status: 'held' }, { status: 'skipped', skipReason: 'test' });
    }
  });

  it('holds what a turned-off notice would send, lists it as it would arrive and sends it only to the picked numbers', async () => {
    const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
    const q = `companyId=${org.companyId}`;
    const another = await quota('late', -8, { number: 6 });
    await ScheduledNotice.create({
      tenantId: org.tenantId, companyId: org.companyId, clientId: buyers.soon.client._id, contractId: buyers.soon.contract._id, quotaId: another._id,
      notice: 'cuota_vencida', key: `off:${another._id}`, collection: true, scheduledAt: NOW,
    });
    const off = await auth(request(app).put(`/api/whatsapp/notices/cuota_vencida?${q}`)).send({ enabled: false, reason: 'test reason' });
    expect(off.statusCode).toBe(200);
    expect(off.body.data).toMatchObject({ notice: 'cuota_vencida', enabled: false });
    expect(off.body.data.label).toMatch(/Recordatorios de cobro de cuotas vencidas que este proyecto/);
    const savedTemplates = whatsappService.getTemplates;
    whatsappService.getTemplates = async () => [{
      name: 'operix_cuota_vencida', language: 'es', status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Hola {{1}}, la cuota {{2}} de {{3}} venció el {{4}} y debe {{5}}. Escríbenos.' }, { type: 'FOOTER', text: 'Inmobiliaria' }],
    }];
    try {
      // The queue and the planning keep it instead of sending it
      const m1 = await buyer('manual1', '3002220011');
      await quota('manual1', -8);
      const m2 = await buyer('manual2', '3002220012');
      await quota('manual2', -8);
      sent.length = 0;
      await processScheduledNotices(() => NOW, { plan: true });
      expect(sent.filter((x) => x.name === 'operix_cuota_vencida')).toHaveLength(0);
      expect(await ScheduledNotice.findOne({ key: `off:${another._id}` }).lean()).toMatchObject({ status: 'held' });
      expect(await ScheduledNotice.countDocuments({ companyId: org.companyId, notice: 'cuota_vencida', status: 'held', clientId: { $in: [m1.client._id, m2.client._id] } })).toBe(2);

      // Right-away notices are kept too
      const direct = await sendCompanyNotice({ company: await company(), to: '3002220001', notice: 'cuota_vencida', values: { clientName: 'Directo' } });
      expect(direct).toMatchObject({ success: false, provider: 'off', held: true });
      expect(await ScheduledNotice.findOne({ companyId: org.companyId, immediate: true, status: 'held' }).lean()).toMatchObject({ phone: '3002220001' });

      const switches = await auth(request(app).get(`/api/whatsapp/notices?${q}`));
      expect(switches.statusCode).toBe(200);
      const row = switches.body.data.switches.find((n) => n.notice === 'cuota_vencida');
      expect(row.enabled).toBe(false);
      expect(row.held).toBeGreaterThanOrEqual(3);
      expect(switches.body.data.switches.find((n) => n.notice === 'codigo').locked).toMatch(/No se puede apagar/);

      const held = await auth(request(app).get(`/api/whatsapp/notices/cuota_vencida/held?${q}`));
      expect(held.statusCode).toBe(200);
      const manual1 = held.body.data.items.find((i) => i.name === 'Comprador manual1');
      expect(manual1.phone).toBe('+573002220011');
      expect(manual1.text).toMatch(/^Hola Comprador manual1, la cuota 4 de .* venció el .* y debe \$300\.000\. Escríbenos\.$/);
      expect(manual1.footer).toBe('Inmobiliaria');
      expect(held.body.data.label).toMatch(/Recordatorios de cobro/);

      // Outside the contact hours a collection reminder does not go out by hand either
      const { sendHeldNotices } = await import('../src/services/noticeManual.service.js');
      await expect(sendHeldNotices(await company(), 'cuota_vencida', [manual1.id], { name: 'Test' }, SUNDAY)).rejects.toThrow(/horario de contacto/);

      // Only the picked one goes out
      sent.length = 0;
      const { sendHeldNotices: sendNow } = await import('../src/services/noticeManual.service.js');
      const results = await sendNow(await company(), 'cuota_vencida', [manual1.id], { name: 'Test' }, NOW);
      expect(results).toEqual([{ id: manual1.id, result: 'sent' }]);
      expect(sent.map((x) => x.to)).toEqual(['+573002220011']);
      expect(await ScheduledNotice.findById(manual1.id).lean()).toMatchObject({ status: 'sent', sentBy: { name: 'Test' } });
      const manual2 = held.body.data.items.find((i) => i.name === 'Comprador manual2');
      expect((await ScheduledNotice.findById(manual2.id).lean()).status).toBe('held');
      // A second send of the same one does nothing
      expect(await sendNow(await company(), 'cuota_vencida', [manual1.id], { name: 'Test' }, NOW)).toEqual([{ id: manual1.id, result: 'missing' }]);

      const empty = await auth(request(app).post(`/api/whatsapp/notices/cuota_vencida/held/send?${q}`)).send({ ids: [] });
      expect(empty.statusCode).toBe(400);
      expect((await auth(request(app).put(`/api/whatsapp/notices/codigo?${q}`)).send({ enabled: false })).statusCode).toBe(400);
      expect((await auth(request(app).put(`/api/whatsapp/notices/nada?${q}`)).send({ enabled: false })).statusCode).toBe(404);
      expect(await AuditLog.findOne({ action: 'WHATSAPP_NOTICE_OFF', tenantId: org.tenantId }).lean()).toBeTruthy();
    } finally {
      whatsappService.getTemplates = savedTemplates;
      await auth(request(app).put(`/api/whatsapp/notices/cuota_vencida?${q}`)).send({ enabled: true });
      await ScheduledNotice.updateMany({ companyId: org.companyId, status: 'held' }, { status: 'skipped', skipReason: 'test' });
    }
    expect((await company()).disabledNotices).not.toContain('cuota_vencida');
  });

  it('tells the buyer why a reported payment was rejected, through the API', async () => {
    const attempt = await PaymentAttempt.create({
      tenantId: org.tenantId, companyId: org.companyId, contractId: buyers.soon.contract._id, clientId: buyers.soon.client._id,
      amount: 250000, banco: 'Banco', paymentMethod: 'transferencia', fechaPago: fromNow(-1), status: 'PENDIENTE', appliedToQuotas: false, quotaValue: 300000,
    });
    const res = await request(app).put(`/api/payments/${attempt._id}/reject?companyId=${org.companyId}`)
      .set('Authorization', `Bearer ${org.token}`).send({ rejectedReason: 'El comprobante no es legible.' });
    expect(res.statusCode).toBe(200);
    const notice = await ScheduledNotice.findOne({ paymentAttemptId: attempt._id }).lean();
    expect(notice).toMatchObject({ notice: 'pago_rechazado', collection: false, status: 'queued' });
    expect(notice.values).toMatchObject({ amount: '$250.000', reason: 'El comprobante no es legible' });
    // Never twice for the same payment
    expect(await queueRejectedPaymentNotice(await PaymentAttempt.findById(attempt._id))).toBeNull();

    sent.length = 0;
    await processScheduledNotices(() => NOW);
    // Not a collection message: the weekly limit does not hold it back
    const rejected = sent.find((s) => s.name === 'operix_pago_rechazado');
    expect(bodyOf(rejected.components)).toEqual(['Comprador soon', expect.any(String), '$250.000', expect.any(String), 'El comprobante no es legible']);
  });

  it('sends the payment plan with its PDF', async () => {
    const quotas = [await quota('ancient', 30, { number: 1 }), await quota('ancient', 60, { number: 2 })];
    const queued = await queuePaymentPlanNotice({ company: await company(), client: buyers.ancient.client, contract: buyers.ancient.contract, quotas });
    expect(queued.values.quotaCount).toBe('2');
    sent.length = 0;
    await processScheduledNotices(() => NOW);
    const plan = sent.find((s) => s.name === 'operix_plan_pagos');
    expect(plan.components.find((c) => c.type === 'header').parameters[0].document.filename).toBe('Plan de pagos.pdf');
    expect(bodyOf(plan.components)[0]).toBe('Comprador ancient');
  });

  it('turns reminders on from the contact rules, only with CONFIG_TENANT', async () => {
    const res = await request(app).put(`/api/campaigns/policy?companyId=${org.companyId}`)
      .set('Authorization', `Bearer ${org.token}`).send({ reminders: { enabled: false, daysBefore: 5 } });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.reminders).toMatchObject({ enabled: false, daysBefore: 5 });
    const bad = await request(app).put(`/api/campaigns/policy?companyId=${org.companyId}`)
      .set('Authorization', `Bearer ${org.token}`).send({ reminders: { daysBefore: 9 } });
    expect(bad.statusCode).toBe(400);
  });

  it('never deletes the templates of the automatic notices', async () => {
    const res = await request(app).delete(`/api/whatsapp/templates/operix_pago_recibido?companyId=${org.companyId}`)
      .set('Authorization', `Bearer ${org.token}`);
    expect(res.statusCode).toBe(403);
  });

  it('tells the accountants of the commission project only', async () => {
    const member = async (companyId, tag) => {
      const account = await UserAccount.create({ email: `${tag}.${stamp}@notices.test`, passwordHash: password, fullName: `Contador ${tag}`, status: 'active' });
      const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'contador', status: 'active' });
      await UserCompany.create({ userId: user._id, companyId, tenantId: org.tenantId, role: 'contador' });
      return generateAccessToken({ accountId: account._id, userId: user._id, tenantId: org.tenantId, role: 'contador', companies: [String(companyId)] });
    };
    await member(org.companyId, 'here');
    await member(otherCompany._id, 'there');
    const accountants = await projectAccountants({ tenantId: org.tenantId, companyId: org.companyId });
    expect(accountants.map((a) => a.accountId.fullName)).toEqual(['Contador here']);
  });

  it('keeps the notices a buyer got in the chat of the project, with their delivery status', async () => {
    const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
    const { client } = await buyer('chat', '300 222 0031', { validationToken: 'old' });
    const chat = async () => (await auth(request(app).get(`/api/whatsapp/history/${client._id}?companyId=${org.companyId}`))).body.data;
    const values = { clientName: 'Comprador chat', validationUrl: 'https://app.test/p/x/validate-client?token=private-token' };
    const savedTemplates = whatsappService.getTemplates;
    whatsappService.getTemplates = async () => [{
      name: 'operix_validar_datos', language: 'es', status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Hola {{1}}, confirma tus datos.' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Confirmar mis datos' }] }],
    }];
    try {
      const result = await sendCompanyNotice({ company: await company(), to: client.phone, clientId: client._id, notice: 'validar_datos', values });
      expect(result.success).toBe(true);
      const [message, ...rest] = await chat();
      expect(rest).toHaveLength(0);
      expect(message).toMatchObject({
        direction: 'outbound', type: 'template', context: 'notice', status: 'sent', waId: result.data.messages[0].id,
        rendered: { text: 'Hola Comprador chat, confirma tus datos.', buttons: ['Confirmar mis datos'] },
      });
      // The private link of the button is for the buyer only
      expect(JSON.stringify(message)).not.toContain('private-token');

      const list = (await auth(request(app).get(`/api/whatsapp/conversations?companyId=${org.companyId}`))).body.data;
      const mine = list.filter((c) => String(c.clientId?._id) === String(client._id));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ waId: '573002220031', lastMessage: 'Aviso: Confirmar datos', unreadCount: 0 });

      // A second notice goes to the same chat; the access code never does
      await sendCompanyNotice({ company: await company(), to: client.phone, chatClientId: client._id, notice: 'bienvenida', values });
      await sendCompanyNotice({ company: await company(), to: client.phone, clientId: client._id, notice: 'codigo', values: { code: '482913' } });
      const all = await chat();
      expect(all.map((x) => x.templateName)).toEqual(['operix_validar_datos', 'operix_bienvenida']);
      expect(JSON.stringify(all)).not.toContain('482913');

      // A notice Meta refuses is not in the chat
      const send = whatsappService.sendTemplateMessage;
      whatsappService.sendTemplateMessage = async () => { throw new Error('refused'); };
      try {
        await sendCompanyNotice({ company: await company(), to: client.phone, clientId: client._id, notice: 'bienvenida', values });
      } finally { whatsappService.sendTemplateMessage = send; }
      expect(await chat()).toHaveLength(2);
    } finally {
      whatsappService.getTemplates = savedTemplates;
    }
  });

  it('a new buyer gets the welcome by WhatsApp, with the address of their project', async () => {
    const client = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Comprador nuevo', idNumber: `NEW${stamp}`, phone: '3002220041' });
    sent.length = 0;
    await registerPortalUserForClient(client, org.tenantId, org.companyId);
    expect(sent.map((x) => x.name)).toEqual(['operix_bienvenida']);
    expect(JSON.stringify(sent[0].components)).toContain(`notices-${stamp}`);
  });

  it('asking the buyer to confirm the data sends a link of this project', async () => {
    const client = await Client.findOne({ tenantId: org.tenantId, phone: '3002220041' });
    sent.length = 0;
    await resendWelcomeNotification(client, org.tenantId, org.companyId);
    expect(sent.map((x) => x.name)).toEqual(['operix_validar_datos']);
    expect(JSON.stringify(sent[0].components)).toContain(client.validationToken);
  });

  it('keeps the reminders of the queue in the chat of their buyer', async () => {
    const reminder = await ScheduledNotice.findOne({ clientId: buyers.soon.client._id, status: 'sent', notice: 'cuota_por_vencer' }).lean();
    const message = await Message.findOne({ waId: reminder.waMessageId }).lean();
    expect(message).toMatchObject({ templateName: 'operix_cuota_por_vencer', context: 'notice' });
    const conversation = await Conversation.findById(message.conversationId).lean();
    expect(String(conversation.clientId)).toBe(String(buyers.soon.client._id));
  });

  it('says what really went out when the welcome is resent', async () => {
    const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
    const q = `companyId=${org.companyId}`;
    const { client } = await buyer('resend', '3002220032');
    const resend = (id) => auth(request(app).post(`/api/clients/resend-welcome/${id}?${q}`));
    const ok = await resend(client._id);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toMatchObject({ message: 'Bienvenida reenviada por WhatsApp.', data: { sent: ['WhatsApp'], held: false } });
    await auth(request(app).put(`/api/whatsapp/notices/validar_datos?${q}`)).send({ enabled: false, reason: 'test reason' });
    try {
      const held = await resend(client._id);
      expect(held.statusCode).toBe(200);
      expect(held.body.data).toEqual({ sent: [], held: true });
      expect(held.body.message).toBe('El WhatsApp no salió: este proyecto tiene apagado el aviso. Quedó en Plantillas WA › «Enviar manualmente».');

      // It waits for the team as long as its link opens: one that expired, or was used, is not sent
      const waiting = async () => (await auth(request(app).get(`/api/whatsapp/notices/validar_datos/held?${q}`))).body.data;
      const { items } = await waiting();
      expect(items.map((i) => i.clientId)).toEqual([String(client._id)]);
      await Client.updateOne({ _id: client._id }, { validationTokenExpiresAt: new Date(Date.now() - 1000) });
      sent.length = 0;
      const byHand = await auth(request(app).post(`/api/whatsapp/notices/validar_datos/held/send?${q}`)).send({ ids: [items[0].id] });
      expect(byHand.body.data.results).toEqual([{ id: items[0].id, result: 'skipped', reason: 'link_closed' }]);
      expect(sent).toHaveLength(0);
      expect((await waiting()).items).toHaveLength(0);
    } finally {
      await auth(request(app).put(`/api/whatsapp/notices/validar_datos?${q}`)).send({ enabled: true });
      await ScheduledNotice.updateMany({ companyId: org.companyId, status: 'held' }, { status: 'skipped', skipReason: 'test' });
    }
    const nobody = await buyer('nocontact', undefined);
    const none = await resend(nobody.client._id);
    expect(none.statusCode).toBe(502);
    expect(none.body.message).toBe('El comprador no tiene celular ni correo.');
  });

  it('says what a photo or an audio is instead of its type', () => {
    expect(mediaMessageText({ type: 'image', image: { caption: 'comprobante' } })).toMatch(/^📎 Foto: comprobante/);
    expect(mediaMessageText({ type: 'audio', audio: { voice: true } })).toMatch(/^📎 Nota de voz/);
    expect(mediaMessageText({ type: 'document', document: { filename: 'recibo.pdf' } })).toMatch(/Documento: recibo\.pdf/);
    expect(mediaMessageText({ type: 'reaction', reaction: { emoji: '👍' } })).toBe('Reacción: 👍');
  });

  it('keeps a message from a number that is not a buyer and has no chat', async () => {
    process.env.META_APP_SECRET = 'app-secret-for-notice-tests';
    const from = `57315${String(stamp).slice(-7)}`;
    const raw = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ value: { metadata: { phone_number_id: `nphone${stamp}` }, messages: [{ from, id: `wamid.in.${stamp}`, type: 'text', text: { body: 'Hola, quiero información' } }] } }] }],
    });
    const signature = `sha256=${crypto.createHmac('sha256', process.env.META_APP_SECRET).update(raw).digest('hex')}`;
    const res = await request(app).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signature).send(raw);
    expect(res.statusCode).toBe(200);
    let conv = null;
    for (let i = 0; i < 40 && !conv; i += 1) {
      conv = await Conversation.findOne({ tenantId: org.tenantId, waId: from }).lean();
      if (!conv) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(conv).toMatchObject({ lastMessage: 'Hola, quiero información', unreadCount: 1 });
    expect(conv.clientId).toBeUndefined();
  });
});

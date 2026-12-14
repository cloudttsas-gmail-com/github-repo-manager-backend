import 'dotenv/config';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import AuditLog from '../src/models/AuditLog.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Lot from '../src/models/Lot.js';
import ScheduledNotice from '../src/models/ScheduledNotice.js';
import StatementDelivery from '../src/models/StatementDelivery.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { planQuotaReminders, processScheduledNotices } from '../src/services/automaticNotices.service.js';
import { sendNoticeBatch } from '../src/services/noticeBatch.service.js';

const stamp = Date.now();
const password = 'Password123!';
const actor = { accountId: new mongoose.Types.ObjectId(), name: 'Laura Gómez', email: 'laura@batch.test', role: 'cartera', ip: '10.0.0.9' };

// Tuesday 17 Nov 2026, 10:00 in Bogotá (16 Nov is the last holiday nearby)
const NOW = new Date('2026-11-17T15:00:00Z');
const TODAY = '2026-11-17';
// Tuesday 17 Nov 2026, 20:00 in Bogotá: after the weekday hours; the next window is Wednesday 7:00
const OUTSIDE = new Date('2026-11-18T01:00:00Z');
const WINDOW = new Date('2026-11-18T12:00:00Z');
const day = (ymd) => new Date(`${ymd}T12:00:00-05:00`);

describe('Manual batch send of a notice', () => {
  let org;
  let project;
  let seq = 0;
  const sent = [];
  const original = {};

  const newProject = async (extra = {}) => {
    seq += 1;
    project = await Company.create({
      tenantId: org.tenantId, name: `Lote ${stamp} ${seq}`, slug: `lote-${stamp}-${seq}`,
      integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: 'token', whatsappPhoneId: `bphone${stamp}${seq}` },
      ...extra,
    });
    return project;
  };
  const person = (name, extra = {}) => Client.create({
    tenantId: org.tenantId, companyId: project._id, name, idNumber: `B${stamp}${seq += 1}`,
    phone: `31${String(stamp).slice(-5)}${String(seq).padStart(3, '0')}`, ...extra,
  });
  const sale = async (client, quotas = []) => {
    const lot = await Lot.create({ tenantId: org.tenantId, companyId: project._id, lotNumber: String(seq += 1), manzana: 'B' });
    const contract = await Contract.create({ tenantId: org.tenantId, companyId: project._id, client: client._id, lot: lot._id, totalValue: 1000000 });
    const created = await Promise.all(quotas.map(([number, due]) => Quota.create({
      tenantId: org.tenantId, companyId: project._id, contract: contract._id, number, type: 'normal', value: 300000, status: 'pendiente', dueDate: day(due),
    })));
    return { client, contract, quotas: created };
  };
  const overdue = async (name, extra) => sale(await person(name, extra), [[2, '2026-11-03']]);
  const sentTo = (client) => sent.filter((m) => m.to.endsWith(String(client.phone).slice(-10)));
  const turnOff = (notice) => Company.findByIdAndUpdate(project._id, {
    $addToSet: { disabledNotices: notice },
    $set: { [`noticeSwitchChanges.${notice}`]: { enabled: false, reason: 'Acuerdo con la junta', by: { name: 'Pedro Paz', role: 'admin', email: 'p@batch.test', ip: '1.1.1.1' }, at: NOW } },
  }, { new: true });
  const ids = (...sales) => sales.map((s) => String(s.contract._id));

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner batch', fullName: 'Owner batch', email: `owner.${stamp}@batch.test`, password, confirmPassword: password,
      tenantName: `Tenant batch ${stamp}`, companyName: `Company batch ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId) };

    original.sendTemplateMessage = whatsappService.sendTemplateMessage;
    original.getTemplates = whatsappService.getTemplates;
    original.notifications = process.env.ENABLE_NOTIFICATIONS;
    original.allowed = process.env.WHATSAPP_ALLOWED_RECIPIENTS;
    process.env.ENABLE_NOTIFICATIONS = 'true';
    delete process.env.WHATSAPP_ALLOWED_RECIPIENTS;
    whatsappService.getTemplates = async () => [];
    whatsappService.sendTemplateMessage = async (account, to, name, language, components) => {
      sent.push({ to, name, components });
      return { messages: [{ id: `wamid.b${sent.length}.${stamp}` }] };
    };
  });

  afterAll(async () => {
    whatsappService.sendTemplateMessage = original.sendTemplateMessage;
    whatsappService.getTemplates = original.getTemplates;
    if (original.notifications === undefined) delete process.env.ENABLE_NOTIFICATIONS; else process.env.ENABLE_NOTIFICATIONS = original.notifications;
    if (original.allowed === undefined) delete process.env.WHATSAPP_ALLOWED_RECIPIENTS; else process.env.WHATSAPP_ALLOWED_RECIPIENTS = original.allowed;
    const tenantIds = [org?.tenantId].filter(Boolean);
    await ScheduledNotice.deleteMany({ tenantId: { $in: tenantIds } });
    await StatementDelivery.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Lot.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /batch\.test$/ });
  });

  it('sends inside contact hours and records who sent it', async () => {
    await newProject();
    const ana = await overdue('Ana Mora');
    const res = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: ids(ana), unchecked: 2 }, actor, NOW);

    expect(res.rows).toEqual([{ contractId: String(ana.contract._id), result: 'sent' }]);
    expect(res.counts).toMatchObject({ sent: 1, queued: 0, skipped: 0 });
    expect(res.nextWindow).toBeNull();
    expect(sentTo(ana.client)).toHaveLength(1);
    expect(sentTo(ana.client)[0].name).toBe('operix_cuota_vencida');

    const doc = await ScheduledNotice.findOne({ key: `cuota_vencida_manual:${ana.contract._id}:${TODAY}` }).lean();
    expect(doc).toMatchObject({ status: 'sent', manual: true, collection: true, notice: 'cuota_vencida' });
    expect(String(doc.quotaId)).toBe(String(ana.quotas[0]._id));
    expect(doc.sentBy).toMatchObject({ name: actor.name, email: actor.email, role: actor.role, ip: actor.ip });
    expect(String(doc.sentBy.accountId)).toBe(String(actor.accountId));
    expect(res.audit).toEqual({
      action: 'WHATSAPP_NOTICE_BATCH',
      module: 'WHATSAPP',
      details: { notice: 'cuota_vencida', included: 1, unchecked: 2, skipped: 0, force: false, nextReminder: 'send' },
    });

    // Once per contract and day: a second batch never sends it again
    const again = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: ids(ana) }, actor, NOW);
    expect(again.rows).toEqual([{ contractId: String(ana.contract._id), result: 'skipped', reason: 'already_sent_today' }]);
    expect(sentTo(ana.client)).toHaveLength(1);
  });

  it('queues outside contact hours and sends later even with the notice off', async () => {
    await newProject();
    const beto = await overdue('Beto Cola');
    // Left out of the automatic send only: a person deciding to send it still reaches him
    const ciro = await overdue('Ciro Auto', { noticeExclusions: [{ notice: 'cuota_vencida', mode: 'auto', reason: 'Acuerdo', by: { name: 'Otro' }, at: NOW }] });
    await turnOff('cuota_vencida');
    project = await Company.findById(project._id);

    const res = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: ids(beto, ciro), force: true }, actor, OUTSIDE);
    expect(res.counts).toMatchObject({ sent: 0, queued: 2, skipped: 0 });
    expect(res.rows.map((r) => r.result)).toEqual(['queued', 'queued']);
    expect(res.nextWindow.toISOString()).toBe(WINDOW.toISOString());
    expect(res.audit.details).toMatchObject({ force: true, included: 2 });
    expect(sentTo(beto.client)).toHaveLength(0);

    const queued = await ScheduledNotice.find({ contractId: { $in: [beto.contract._id, ciro.contract._id] } }).lean();
    expect(queued).toHaveLength(2);
    queued.forEach((doc) => {
      expect(doc).toMatchObject({ status: 'queued', manual: true });
      expect(doc.scheduledAt.toISOString()).toBe(WINDOW.toISOString());
    });

    await processScheduledNotices(() => WINDOW);
    const after = await ScheduledNotice.find({ contractId: { $in: [beto.contract._id, ciro.contract._id] } }).lean();
    expect(after.map((d) => d.status)).toEqual(['sent', 'sent']);
    expect(sentTo(beto.client)).toHaveLength(1);
    expect(sentTo(ciro.client)).toHaveLength(1);
  });

  it('refuses a turned-off notice without force and returns who turned it off and why', async () => {
    await newProject();
    const dora = await overdue('Dora Off');
    project = await turnOff('cuota_vencida');

    const error = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: ids(dora) }, actor, NOW).catch((e) => e);
    expect(error.statusCode).toBe(409);
    expect(error.data).toEqual({
      project: { enabled: false, change: { enabled: false, reason: 'Acuerdo con la junta', by: { name: 'Pedro Paz', role: 'admin', email: 'p@batch.test' }, at: NOW } },
    });
    expect(await ScheduledNotice.countDocuments({ contractId: dora.contract._id })).toBe(0);
    expect(sentTo(dora.client)).toHaveLength(0);
  });

  it('consumes the held notice of the same quota', async () => {
    await newProject();
    const eva = await overdue('Eva Retenida');
    const held = await ScheduledNotice.create({
      tenantId: org.tenantId, companyId: project._id, clientId: eva.client._id, contractId: eva.contract._id, quotaId: eva.quotas[0]._id,
      notice: 'cuota_vencida', key: `cuota_vencida:${eva.quotas[0]._id}:8`, collection: true, status: 'held', scheduledAt: NOW,
    });

    const res = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: ids(eva) }, actor, NOW);
    expect(res.rows).toEqual([{ contractId: String(eva.contract._id), result: 'sent' }]);
    expect(sentTo(eva.client)).toHaveLength(1);

    const docs = await ScheduledNotice.find({ contractId: eva.contract._id }).lean();
    expect(docs).toHaveLength(1);
    expect(String(docs[0]._id)).toBe(String(held._id));
    expect(docs[0]).toMatchObject({ status: 'sent', manual: true, sentBy: expect.objectContaining({ name: actor.name }) });

    // The converted notice counts as today's manual send of the contract
    const again = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: ids(eva) }, actor, NOW);
    expect(again.rows[0]).toMatchObject({ result: 'skipped', reason: 'already_sent_today' });
    expect(sentTo(eva.client)).toHaveLength(1);
  });

  it('skip next reminder blocks the automatic one', async () => {
    await newProject();
    const fito = await sale(await person('Fito Salta'), [[4, '2026-11-19']]);
    const gina = await sale(await person('Gina Igual'), [[4, '2026-11-19']]);

    const res = await sendNoticeBatch(project, 'cuota_por_vencer', { contractIds: ids(fito), nextReminder: 'skip' }, actor, NOW);
    expect(res.rows).toEqual([{ contractId: String(fito.contract._id), result: 'sent' }]);
    expect(res.audit.details.nextReminder).toBe('skip');
    const same = await sendNoticeBatch(project, 'cuota_por_vencer', { contractIds: ids(gina) }, actor, NOW);
    expect(same.rows[0].result).toBe('sent');

    const manual = await ScheduledNotice.findOne({ key: `cuota_por_vencer_manual:${fito.quotas[0]._id}:${TODAY}` }).lean();
    expect(manual).toMatchObject({ status: 'sent', manual: true });
    const automatic = await ScheduledNotice.findOne({ key: `cuota_por_vencer:${fito.quotas[0]._id}:2026-11-19` }).lean();
    expect(automatic).toMatchObject({ status: 'skipped', skipReason: 'sent_by_hand', sentBy: expect.objectContaining({ name: actor.name }) });

    const withReminders = { ...project.toObject(), reminders: { enabled: true, daysBefore: 3 } };
    await planQuotaReminders(withReminders, NOW);
    expect(await ScheduledNotice.countDocuments({ quotaId: fito.quotas[0]._id, status: 'queued' })).toBe(0);
    expect((await ScheduledNotice.findOne({ key: `cuota_por_vencer:${fito.quotas[0]._id}:2026-11-19` }).lean()).status).toBe('skipped');
    // «Enviarlo igual»: the automatic reminder of the other quota is still planned
    expect(await ScheduledNotice.countDocuments({ key: `cuota_por_vencer:${gina.quotas[0]._id}:2026-11-19`, status: 'queued' })).toBe(1);
  });

  it('skips opted-out buyers and the weekly limit', async () => {
    await newProject();
    const hugo = await overdue('Hugo Baja', { contactConsent: { status: 'baja' } });
    const ines = await overdue('Ines Semana');
    const juan = await overdue('Juan Bien');
    // Ines already got a collection message this week
    await ScheduledNotice.create({
      tenantId: org.tenantId, companyId: project._id, clientId: ines.client._id, contractId: ines.contract._id, quotaId: ines.quotas[0]._id,
      notice: 'cuota_vencida', key: `cuota_vencida:${ines.quotas[0]._id}:8`, collection: true, status: 'sent', sentAt: new Date(NOW.getTime() - 3600000),
    });
    const stranger = new mongoose.Types.ObjectId();

    const res = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: [...ids(hugo, ines, juan), String(stranger), 'not-an-id'] }, actor, NOW);
    const byId = new Map(res.rows.map((r) => [r.contractId, r]));
    expect(byId.get(String(hugo.contract._id))).toEqual({ contractId: String(hugo.contract._id), result: 'skipped', reason: 'opted_out' });
    expect(byId.get(String(ines.contract._id))).toEqual({ contractId: String(ines.contract._id), result: 'skipped', reason: 'weekly_limit' });
    expect(byId.get(String(juan.contract._id)).result).toBe('sent');
    expect(byId.get(String(stranger))).toEqual({ contractId: String(stranger), result: 'skipped', reason: 'not_listed' });
    expect(byId.get('not-an-id')).toEqual({ contractId: 'not-an-id', result: 'skipped', reason: 'not_listed' });
    expect(res.counts).toMatchObject({ sent: 1, queued: 0, skipped: 4 });
    expect(sentTo(hugo.client)).toHaveLength(0);
    expect(sentTo(ines.client)).toHaveLength(0);
    // The opted-out buyer leaves no notice behind
    expect(await ScheduledNotice.countDocuments({ contractId: hugo.contract._id })).toBe(0);
  });

  it('skips buyers the team left out of the manual sends', async () => {
    await newProject();
    const kike = await overdue('Kike Fuera', { noticeExclusions: [{ notice: 'cuota_vencida', mode: 'manual', reason: 'Abogado', by: { name: 'Otro' }, at: NOW }] });
    const res = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: ids(kike) }, actor, NOW);
    expect(res.rows).toEqual([{ contractId: String(kike.contract._id), result: 'skipped', reason: 'manual_excluded' }]);
    expect(sentTo(kike.client)).toHaveLength(0);
    expect(await ScheduledNotice.countDocuments({ contractId: kike.contract._id })).toBe(0);
  });

  it('skips numbers not allowed in test environments', async () => {
    await newProject();
    const lola = await overdue('Lola Permitida');
    const memo = await overdue('Memo Bloqueado');
    process.env.WHATSAPP_ALLOWED_RECIPIENTS = `+57${lola.client.phone}`;
    try {
      const res = await sendNoticeBatch(project, 'cuota_vencida', { contractIds: ids(lola, memo) }, actor, NOW);
      const byId = new Map(res.rows.map((r) => [r.contractId, r]));
      expect(byId.get(String(lola.contract._id)).result).toBe('sent');
      expect(byId.get(String(memo.contract._id))).toEqual({ contractId: String(memo.contract._id), result: 'skipped', reason: 'recipient_not_allowed' });
      expect(sentTo(memo.client)).toHaveLength(0);
      expect(await ScheduledNotice.countDocuments({ contractId: memo.contract._id })).toBe(0);
    } finally {
      delete process.env.WHATSAPP_ALLOWED_RECIPIENTS;
    }
  });

  it('sends the statement once a day and only inside contact hours', async () => {
    await newProject();
    const nora = await sale(await person('Nora Estado'), [[1, '2026-12-20']]);
    const res = await sendNoticeBatch(project, 'estado_cuenta', { contractIds: ids(nora) }, actor, NOW);
    expect(res.rows).toEqual([{ contractId: String(nora.contract._id), result: 'sent' }]);
    expect(sentTo(nora.client)).toHaveLength(1);
    const delivery = await StatementDelivery.findOne({ contractId: nora.contract._id }).lean();
    expect(delivery).toMatchObject({ channel: 'whatsapp', source: 'panel', status: 'sent', sentBy: expect.objectContaining({ name: actor.name, email: actor.email }) });

    const again = await sendNoticeBatch(project, 'estado_cuenta', { contractIds: ids(nora) }, actor, NOW);
    expect(again.rows[0]).toMatchObject({ result: 'skipped', reason: 'sent_today' });

    const otto = await sale(await person('Otto Tarde'), [[1, '2026-12-20']]);
    const late = await sendNoticeBatch(project, 'estado_cuenta', { contractIds: ids(otto) }, actor, OUTSIDE);
    expect(late.rows).toEqual([{ contractId: String(otto.contract._id), result: 'skipped', reason: 'outside_contact_hours' }]);
    expect(sentTo(otto.client)).toHaveLength(0);
  });

  it('only takes dated notices and up to 200 contracts', async () => {
    await newProject();
    await expect(sendNoticeBatch(project, 'pago_recibido', { contractIds: [String(new mongoose.Types.ObjectId())] }, actor, NOW)).rejects.toMatchObject({ statusCode: 400 });
    const many = Array.from({ length: 201 }, () => String(new mongoose.Types.ObjectId()));
    await expect(sendNoticeBatch(project, 'cuota_vencida', { contractIds: many }, actor, NOW)).rejects.toMatchObject({ statusCode: 400 });
    await expect(sendNoticeBatch(project, 'cuota_vencida', { contractIds: [] }, actor, NOW)).rejects.toMatchObject({ statusCode: 400 });
  });
});

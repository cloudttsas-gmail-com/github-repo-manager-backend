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
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Lot from '../src/models/Lot.js';
import ScheduledNotice from '../src/models/ScheduledNotice.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { sendCompanyNotice } from '../src/services/whatsappTemplates.service.js';
import { deliver, planQuotaReminders, processScheduledNotices } from '../src/services/automaticNotices.service.js';
import { deliverStatement } from '../src/controllers/statement.controller.js';
import { sendTeamAccess } from '../src/services/teamAccess.service.js';
import { buildStatementSummary } from '../src/services/statementSummary.service.js';
import { evaluateLegalFollowUp } from '../src/services/legalFollowUp.service.js';
import {
  isImportReviewPaused, pauseForImport, resumeImportReview, IMPORT_REVIEW_SKIP,
} from '../src/services/importReview.service.js';

const stamp = Date.now();
const password = 'Password123!';
const first = { accountId: new mongoose.Types.ObjectId(), name: 'Laura Gómez', email: 'laura@importreview.test', role: 'cartera', ip: '10.0.0.1' };
const second = { accountId: new mongoose.Types.ObjectId(), name: 'Pedro Paz', email: 'pedro@importreview.test', role: 'admin', ip: '10.0.0.2' };

// Tuesday 17 Nov 2026, 10:00 in Bogotá
const NOW = new Date('2026-11-17T15:00:00Z');
const day = (ymd) => new Date(`${ymd}T12:00:00-05:00`);

describe('Pause of automatic messages while imported data is reviewed', () => {
  let org;
  let seq = 0;
  const sent = [];
  const original = {};

  const newProject = (extra = {}) => {
    seq += 1;
    return Company.create({
      tenantId: org.tenantId, name: `Revision ${stamp} ${seq}`, slug: `revision-${stamp}-${seq}`,
      integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: 'token', whatsappPhoneId: `rphone${stamp}${seq}` },
      ...extra,
    });
  };
  const sale = async (project, quotas) => {
    seq += 1;
    const client = await Client.create({
      tenantId: org.tenantId, companyId: project._id, name: `Comprador ${seq}`, idNumber: `IR${stamp}${seq}`, phone: `31${String(stamp).slice(-5)}${String(seq).padStart(3, '0')}`,
    });
    const lot = await Lot.create({ tenantId: org.tenantId, companyId: project._id, lotNumber: String(seq), manzana: 'R' });
    const contract = await Contract.create({
      tenantId: org.tenantId, companyId: project._id, client: client._id, lot: lot._id, totalValue: 1000000, contractDate: day('2026-01-10'),
    });
    const created = await Promise.all(quotas.map(([number, due]) => Quota.create({
      tenantId: org.tenantId, companyId: project._id, contract: contract._id, number, type: 'normal', value: 300000, status: 'pendiente', dueDate: day(due),
    })));
    return { client, contract, quotas: created };
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner review', fullName: 'Owner review', email: `owner.${stamp}@importreview.test`, password, confirmPassword: password,
      tenantName: `Tenant review ${stamp}`, companyName: `Company review ${stamp}`,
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
      return { messages: [{ id: `wamid.r${sent.length}.${stamp}` }] };
    };
  });

  beforeEach(() => { sent.length = 0; });

  afterAll(async () => {
    whatsappService.sendTemplateMessage = original.sendTemplateMessage;
    whatsappService.getTemplates = original.getTemplates;
    if (original.notifications === undefined) delete process.env.ENABLE_NOTIFICATIONS; else process.env.ENABLE_NOTIFICATIONS = original.notifications;
    if (original.allowed === undefined) delete process.env.WHATSAPP_ALLOWED_RECIPIENTS; else process.env.WHATSAPP_ALLOWED_RECIPIENTS = original.allowed;
    const tenantIds = [org?.tenantId].filter(Boolean);
    await ScheduledNotice.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Lot.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /importreview\.test$/ });
  });

  it('pauses once and keeps the first pause', async () => {
    const project = await newProject();
    expect(await isImportReviewPaused(project._id)).toBe(false);

    expect(await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' })).toEqual({ paused: true, already: false });
    expect(await pauseForImport(project._id, { actor: second, file: 'otra.xlsx' })).toEqual({ paused: true, already: true });

    const saved = await Company.findById(project._id).lean();
    expect(saved.importReview.by.name).toBe('Laura Gómez');
    expect(saved.importReview.file).toBe('cartera.xlsx');
    expect(saved.importReview.pausedAt).toBeInstanceOf(Date);
    expect(await isImportReviewPaused(project._id)).toBe(true);
    expect(await isImportReviewPaused(project)).toBe(true);
    expect(await isImportReviewPaused({ _id: project._id })).toBe(true);
  });

  it('holds back automatic notices of a paused project but never the access code', async () => {
    // The switch of the notice is off too: the old behaviour would have held it for a manual send
    const project = await newProject({ disabledNotices: ['pago_recibido'] });
    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
    const partial = await Company.findById(project._id).select('name');
    const to = '+573001112233';

    const result = await sendCompanyNotice({ company: partial, to, notice: 'pago_recibido', values: { clientName: 'Ana' } });
    expect(result).toMatchObject({ success: false, skipped: true, paused: true });
    expect(sent).toHaveLength(0);
    expect(await ScheduledNotice.countDocuments({ companyId: project._id, status: 'held' })).toBe(0);

    const code = await sendCompanyNotice({ company: await Company.findById(project._id), to, notice: 'codigo', values: { code: '123456' } });
    expect(code.success).toBe(true);
    expect(sent).toHaveLength(1);

    const forced = await sendCompanyNotice({
      company: await Company.findById(project._id), to, notice: 'pago_recibido', values: { clientName: 'Ana' }, force: true,
    });
    expect(forced.success).toBe(true);
    expect(sent).toHaveLength(2);

    // What a person starts goes out, and the project switch still applies to it as before (held, not sent)
    const byHand = await sendCompanyNotice({
      company: await Company.findById(project._id), to, notice: 'estado_cuenta', values: { clientName: 'Ana' }, manual: true,
    });
    expect(byHand.paused).toBeUndefined();
    expect(byHand.success).toBe(true);
    expect(sent).toHaveLength(3);
    const switchedOff = await sendCompanyNotice({
      company: await Company.findById(project._id), to, notice: 'pago_recibido', values: { clientName: 'Ana' }, manual: true,
    });
    expect(switchedOff).toMatchObject({ provider: 'off', skipped: true });
  });

  it('skips queued automatic notices with import_review and sends manual ones', async () => {
    // The switch is off too: an automatic notice found paused is skipped, not held
    const project = await newProject({ disabledNotices: ['cuota_vencida'] });
    const auto = await sale(project, [[1, '2026-11-03']]);
    const manual = await sale(project, [[1, '2026-11-03']]);
    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
    const base = { tenantId: org.tenantId, companyId: project._id, notice: 'cuota_vencida', collection: true, scheduledAt: NOW };
    await ScheduledNotice.create({
      ...base, clientId: auto.client._id, contractId: auto.contract._id, quotaId: auto.quotas[0]._id, key: `ir-auto:${stamp}:${seq}`,
    });
    await ScheduledNotice.create({
      ...base, clientId: manual.client._id, contractId: manual.contract._id, quotaId: manual.quotas[0]._id, key: `ir-manual:${stamp}:${seq}`, manual: true, immediate: true,
    });

    await processScheduledNotices(() => NOW);

    const autoDoc = await ScheduledNotice.findOne({ key: `ir-auto:${stamp}:${seq}` }).lean();
    expect(autoDoc).toMatchObject({ status: 'skipped', skipReason: IMPORT_REVIEW_SKIP });
    expect(IMPORT_REVIEW_SKIP).toBe('import_review');
    const manualDoc = await ScheduledNotice.findOne({ key: `ir-manual:${stamp}:${seq}` }).lean();
    expect(manualDoc.status).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0].to.endsWith(String(manual.client.phone).slice(-10))).toBe(true);
  });

  it('plans no reminders while paused', async () => {
    const project = await newProject({ reminders: { enabled: true, daysBefore: 3 } });
    const buyer = await sale(project, [[1, '2026-11-19']]);
    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
    // A project object that does not know about the pause is still held back (read from the database)
    const company = await Company.findById(project._id).select('name reminders integrations tenantId').lean();

    expect(await planQuotaReminders(company, NOW)).toBe(0);
    expect(await ScheduledNotice.countDocuments({ quotaId: buyer.quotas[0]._id })).toBe(0);

    await resumeImportReview(project._id);
    expect(await planQuotaReminders(company, NOW)).toBeGreaterThan(0);
    expect(await ScheduledNotice.countDocuments({ quotaId: buyer.quotas[0]._id })).toBeGreaterThan(0);
  });

  it('does not move contracts to para_requerimiento while paused', async () => {
    const project = await newProject();
    const buyer = await sale(project, [[1, '2026-08-03'], [2, '2026-09-03'], [3, '2026-10-03']]);
    await Quota.updateMany({ contract: buyer.contract._id }, { status: 'mora' });
    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });

    const result = await evaluateLegalFollowUp({ company: await Company.findById(project._id), now: NOW });
    expect(result).toMatchObject({ paused: true, triggered: 0, evaluated: 0 });
    expect((await Contract.findById(buyer.contract._id).lean()).legalFollowUp?.stage ?? null).toBeNull();

    await resumeImportReview(project._id);
    const after = await evaluateLegalFollowUp({ company: await Company.findById(project._id), now: NOW });
    expect(after.triggered).toBe(1);
    expect((await Contract.findById(buyer.contract._id).lean()).legalFollowUp.stage).toBe('para_requerimiento');
  });

  it('never pauses what a person sends: the statement from the panel and the team access', async () => {
    const project = await newProject();
    const buyer = await sale(project, [[1, '2026-11-03'], [2, '2026-12-03']]);
    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
    const company = await Company.findById(project._id);

    const contract = await Contract.findById(buyer.contract._id).lean();
    const quotas = await Quota.find({ contract: contract._id }).lean();
    const loaded = {
      client: await Client.findById(buyer.client._id).lean(),
      company,
      contract: { ...contract, lot: { lotNumber: '1', manzana: 'R' } },
      summary: buildStatementSummary(contract, quotas, { now: NOW }),
    };
    const delivery = await deliverStatement({ loaded, channel: 'whatsapp', source: 'panel', actor: second, now: NOW });
    expect(delivery.status).toBe('sent');
    expect(sent.filter((m) => m.name === 'operix_estado_cuenta')).toHaveLength(1);

    const account = await UserAccount.findOne({ email: `owner.${stamp}@importreview.test` });
    const membership = await User.findOne({ accountId: account._id });
    sent.length = 0;
    const access = await sendTeamAccess({
      membership,
      account: { _id: account._id, fullName: 'Owner review', email: account.email, phone: '3001234567' },
      actor: { role: 'admin', accountId: account._id, fullName: 'Owner review' },
      companyId: project._id,
    });
    expect(access.whatsapp.sent).toBe(true);
    expect(sent.filter((m) => m.name === 'operix_acceso_equipo')).toHaveLength(1);
  });

  it('does not report a missing project as paused', async () => {
    expect(await pauseForImport(new mongoose.Types.ObjectId(), { actor: first, file: 'x.xlsx' })).toEqual({ paused: false, already: false });
  });

  it('resume is idempotent', async () => {
    const project = await newProject();
    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });

    const one = await resumeImportReview(project._id);
    expect(one.resumed).toBe(true);
    expect(one.review).toMatchObject({ file: 'cartera.xlsx' });
    const two = await resumeImportReview(project._id);
    expect(two.resumed).toBe(false);
    expect(await isImportReviewPaused(project._id)).toBe(false);
    expect((await Company.findById(project._id).lean()).importReview).toBeUndefined();
  });
});

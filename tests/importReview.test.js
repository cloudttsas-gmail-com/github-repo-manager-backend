import 'dotenv/config';
import request from 'supertest';
import mongoose from 'mongoose';
import XLSX from 'xlsx';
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
import AuditLog from '../src/models/AuditLog.js';
import Campaign from '../src/models/Campaign.js';
import CampaignRecipient from '../src/models/CampaignRecipient.js';
import { processCampaigns } from '../src/services/campaignSender.service.js';
import { isWithinContactHours, resolveContactPolicy } from '../src/services/contactPolicy.service.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { PERMISSIONS, ROLE_PERMISSIONS } from '../src/config/permissions.js';
import { bogotaDay } from '../src/services/statementSummary.service.js';
import { isBusinessDay } from '../src/utils/businessDays.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { sendCompanyNotice } from '../src/services/whatsappTemplates.service.js';
import { deliver, planQuotaReminders, processScheduledNotices } from '../src/services/automaticNotices.service.js';
import { deliverStatement } from '../src/controllers/statement.controller.js';
import { sendTeamAccess } from '../src/services/teamAccess.service.js';
import { buildStatementSummary } from '../src/services/statementSummary.service.js';
import { alertRecipients, evaluateLegalFollowUp, runLegalRequirementRound } from '../src/services/legalFollowUp.service.js';
import {
  isImportReviewPaused, pauseForImport, resumeImportReview, importReviewPreview, IMPORT_REVIEW_SKIP, CAMPAIGN_HELD_NOTICE,
} from '../src/services/importReview.service.js';

const stamp = Date.now();
const password = 'Password123!';
const first = { accountId: new mongoose.Types.ObjectId(), name: 'Laura Gómez', email: 'laura@importreview.test', role: 'cartera', ip: '10.0.0.1' };
const second = { accountId: new mongoose.Types.ObjectId(), name: 'Pedro Paz', email: 'pedro@importreview.test', role: 'admin', ip: '10.0.0.2' };

// Tuesday 17 Nov 2026, 10:00 in Bogotá
const NOW = new Date('2026-11-17T15:00:00Z');
const day = (ymd) => new Date(`${ymd}T12:00:00-05:00`);

// A minimal portfolio sheet, as importPortfolioV2.test.js builds it (every buyer here is made up)
const HEAD = ['', 'ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'ESTADO DEL LOTE', 'CONTRATOS', 'CONTRATO', 'CONTRATO FIRMADO',
  'NEGOCIACIÓN', 'PRECIO LOTE', 'VALOR TOTAL', 'ASESOR', 'CEDULA ASESOR', 'CEDULA', 'NOMBRE', 'TELEFONO N1', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS',
  'VALOR CUOTA', 'DIA DE PAGO', '# CUOTA INICIAL'];
const sheetRow = (n) => {
  const values = {
    ETAPA: 'Etapa IR', MANZANA: 'C', LOTE: String(n), 'FECHA CONTRATO (SELECCIONAR)': '10-01-25', 'AREA TOTAL': 120,
    NEGOCIACIÓN: 'Crédito directo', CEDULA: `8${String(stamp).slice(-7)}${n}`, NOMBRE: `Comprador Ficticio ${n}`, 'TELEFONO N1': '3000000000',
    'NUMERO DE CUOTAS ': 6, 'FECHA INICIO CUOTAS': '05-03-25', 'VALOR CUOTA': 1000000, 'DIA DE PAGO': 5,
  };
  return HEAD.map((h) => (h in values ? values[h] : ''));
};
const sheet = (n) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, sheetRow(n)]), 'INVENTARIO');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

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
  const sale = async (project, quotas, { phone, totalValue = 1000000 } = {}) => {
    seq += 1;
    const client = await Client.create({
      tenantId: org.tenantId, companyId: project._id, name: `Comprador ${seq}`, idNumber: `IR${stamp}${seq}`, phone: phone ?? `31${String(stamp).slice(-5)}${String(seq).padStart(3, '0')}`,
    });
    const lot = await Lot.create({ tenantId: org.tenantId, companyId: project._id, lotNumber: String(seq), manzana: 'R' });
    const contract = await Contract.create({
      tenantId: org.tenantId, companyId: project._id, client: client._id, lot: lot._id, totalValue, contractDate: day('2026-01-10'),
    });
    const created = await Promise.all(quotas.map(([number, due, value = 300000]) => Quota.create({
      tenantId: org.tenantId, companyId: project._id, contract: contract._id, number, type: 'normal', value, status: 'pendiente', dueDate: day(due),
    })));
    return { client, contract, quotas: created };
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner review', fullName: 'Owner review', email: `owner.${stamp}@importreview.test`, password, confirmPassword: password,
      tenantName: `Tenant review ${stamp}`, companyName: `Company review ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId), token: res.body.data.accessToken };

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
    await CampaignRecipient.deleteMany({ tenantId: { $in: tenantIds } });
    await Campaign.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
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
    expect(result).toMatchObject({ paused: true, triggered: 0, alerts: [] });
    const held = await Contract.findById(buyer.contract._id).lean();
    expect(held.legalFollowUp?.stage ?? null).toBeNull();
    expect(held.legalFollowUp?.alertedAt).toBeUndefined();
    expect(sent).toHaveLength(0);

    await resumeImportReview(project._id);
    const after = await evaluateLegalFollowUp({ company: await Company.findById(project._id), now: NOW });
    expect(after.triggered).toBe(1);
    expect((await Contract.findById(buyer.contract._id).lean()).legalFollowUp.stage).toBe('para_requerimiento');
  });

  it('keeps clearing contracts that got current while paused', async () => {
    const project = await newProject();
    const buyer = await sale(project, [[1, '2026-08-03'], [2, '2026-09-03'], [3, '2026-10-03']]);
    await Quota.updateMany({ contract: buyer.contract._id }, { status: 'mora' });
    await evaluateLegalFollowUp({ company: await Company.findById(project._id), now: NOW });
    expect((await Contract.findById(buyer.contract._id).lean()).legalFollowUp.stage).toBe('para_requerimiento');
    sent.length = 0;

    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
    // The buyer pays every overdue quota during the review
    await Quota.updateMany({ contract: buyer.contract._id }, { status: 'pagado', amountPaid: 300000, paymentDate: day('2026-11-16') });

    const result = await evaluateLegalFollowUp({ company: await Company.findById(project._id), now: NOW });
    expect(result).toMatchObject({ paused: true, cleared: 1, triggered: 0 });
    const saved = await Contract.findById(buyer.contract._id).lean();
    expect(saved.legalFollowUp.stage).toBeNull();
    expect(saved.legalFollowUp.history.at(-1)).toMatchObject({ stage: null, from: 'para_requerimiento', auto: true });
    expect(sent).toHaveLength(0);
  });

  it('«Evaluar ahora» says the project is paused', async () => {
    await pauseForImport(org.companyId, { actor: first, file: 'cartera.xlsx' });
    try {
      const res = await request(app).post(`/api/legal-requirement/evaluate?companyId=${org.companyId}`).set('Authorization', `Bearer ${org.token}`);
      expect(res.status).toBe(200);
      expect(res.body.data.paused).toBe(true);
      expect(res.body.message).toBe('Envío automático en pausa por revisión de datos importados: no se marcaron contratos nuevos.');
    } finally {
      await resumeImportReview(org.companyId);
    }
    const res = await request(app).post(`/api/legal-requirement/evaluate?companyId=${org.companyId}`).set('Authorization', `Bearer ${org.token}`);
    expect(res.body.data.paused).toBe(false);
    expect(res.body.message).toBeUndefined();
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

  it('resume lets the legal round run again the same day', async () => {
    const project = await newProject();
    const buyer = await sale(project, [[1, '2026-08-03'], [2, '2026-09-03'], [3, '2026-10-03']]);
    await Quota.updateMany({ contract: buyer.contract._id }, { status: 'mora' });
    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });

    // The round of the day claims the project while it is paused: nothing moves
    await runLegalRequirementRound(NOW);
    expect((await Company.findById(project._id).lean()).legalRequirementRunDay).toBe(bogotaDay(NOW));
    expect((await Contract.findById(buyer.contract._id).lean()).legalFollowUp?.stage ?? null).toBeNull();

    // «Activar» gives the day back: the next round, the same day, evaluates the project
    await resumeImportReview(project._id);
    expect((await Company.findById(project._id).lean()).legalRequirementRunDay).toBeUndefined();
    await runLegalRequirementRound(NOW);
    expect((await Contract.findById(buyer.contract._id).lean()).legalFollowUp.stage).toBe('para_requerimiento');
  });

  describe('review screen and import', () => {
    const asOwner = (req) => req.set('Authorization', `Bearer ${org.token}`);
    const member = async (role, tag, project) => {
      const account = await UserAccount.create({ email: `${tag}.${stamp}@importreview.test`, passwordHash: password, fullName: `Miembro ${tag}`, status: 'active' });
      const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role, status: 'active' });
      await UserCompany.create({ userId: user._id, companyId: project._id, tenantId: org.tenantId, role });
      return generateAccessToken({ accountId: account._id, userId: user._id, tenantId: org.tenantId, role, companies: [String(project._id)] });
    };
    const reviewOf = async (project, token = org.token) => {
      const res = await request(app).get(`/api/import-review?companyId=${project._id}`).set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      return res.body.data;
    };

    it('previews what would go out without writing anything', async () => {
      // The screen works with the real clock: dates relative to today, the upcoming one on a business day
      const today = bogotaDay(new Date());
      const shift = (n) => {
        const date = new Date(`${today}T12:00:00Z`);
        date.setUTCDate(date.getUTCDate() + n);
        return date.toISOString().slice(0, 10);
      };
      let soon = 2;
      while (!isBusinessDay(shift(soon))) soon += 1;
      const project = await newProject({ reminders: { enabled: true, daysBefore: 5 } });
      await sale(project, [[1, shift(soon)]]);
      // Overdue 11 days (step 8 of cuota_vencida), 45 and 75 (past their step window): 3 overdue quotas
      const behind = await sale(project, [[1, shift(-75)], [2, shift(-45)], [3, shift(-11)]]);
      await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
      const notices = await ScheduledNotice.countDocuments({ companyId: project._id });

      const review = await reviewOf(project);
      expect(review.paused).toBe(true);
      expect(review.file).toBe('cartera.xlsx');
      expect(review.by).toEqual({ name: 'Laura Gómez', role: 'cartera' });
      expect(review.preview.reminders.cuota_por_vencer).toBe(1);
      expect(review.preview.reminders.cuota_vencida).toBe(1);
      expect(review.preview.buyers).toBe(2);
      expect(review.preview.legal).toBe(1);
      expect(typeof review.preview.window.now).toBe('boolean');

      expect(await ScheduledNotice.countDocuments({ companyId: project._id })).toBe(notices);
      expect((await Contract.findById(behind.contract._id).lean()).legalFollowUp?.stage ?? null).toBeNull();
    });

    it('counts each team alert as the real alert sends it: sellers only for their own sale', async () => {
      const project = await newProject();
      const sellers = [];
      for (const tag of ['seller-one', 'seller-two']) {
        const account = await UserAccount.create({ email: `${tag}.${stamp}@importreview.test`, passwordHash: password, fullName: `Asesor ${tag}`, phone: '3001112233', status: 'active' });
        const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'vendedor', status: 'active' });
        await UserCompany.create({ userId: user._id, companyId: project._id, tenantId: org.tenantId, role: 'vendedor' });
        sellers.push(user);
      }
      const buyer = await sale(project, [[1, '2026-08-03'], [2, '2026-09-03'], [3, '2026-10-03']]);
      await Quota.updateMany({ contract: buyer.contract._id }, { status: 'mora' });
      await Contract.updateOne({ _id: buyer.contract._id }, { sellerId: sellers[0]._id });
      const company = await Company.findById(project._id);

      const everyone = await alertRecipients(company);
      expect(everyone.filter((m) => m.role === 'vendedor')).toHaveLength(2);
      const preview = await importReviewPreview(company, NOW);
      expect(preview.legal).toBe(1);
      expect(preview.team).toBe(everyone.length - 1);
      expect(preview.team).toBe((await alertRecipients(company, await Contract.findById(buyer.contract._id).lean())).length);
    });

    it('previews no reminders without a connected WhatsApp number', async () => {
      const project = await newProject({ reminders: { enabled: true, daysBefore: 3 }, integrations: {} });
      await sale(project, [[1, '2026-11-19']]);
      await sale(project, [[1, '2026-09-03'], [2, '2026-10-03'], [3, '2026-11-03']]);
      const preview = await importReviewPreview(await Company.findById(project._id), NOW);
      expect(preview.whatsapp).toBe(false);
      expect(preview.reminders).toEqual({ cuota_por_vencer: 0, cuota_vencida: 0 });
      expect(preview.buyers).toBe(0);

      // The same project with its number connected would send them
      await Company.updateOne({ _id: project._id }, { integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: 'token', whatsappPhoneId: `rphone${stamp}x${seq}` } });
      const connected = await importReviewPreview(await Company.findById(project._id), NOW);
      expect(connected.whatsapp).toBe(true);
      expect(connected.reminders).toEqual({ cuota_por_vencer: 1, cuota_vencida: 1 });
    });

    it('lists the suspicious data', async () => {
      const project = await newProject();
      const noPhone = await sale(project, [[1, '2027-01-10']], { phone: '12345', totalValue: 300000 });
      const months = ['2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'];
      const heavy = await sale(project, months.map((m, i) => [i + 1, `${m}-03`, 100000]), { totalValue: 1300000 });
      const zero = await sale(project, [[1, '2027-01-10', 300000], [2, '2027-02-10', 0]], { totalValue: 300000 });
      const mismatch = await sale(project, [[1, '2027-01-10', 300000]], { totalValue: 1000000 });
      await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });

      const { checks } = await reviewOf(project);
      expect(checks.map((c) => c.key)).toEqual(['no_phone', 'heavy_arrears', 'zero_quota', 'sum_mismatch']);
      const byKey = Object.fromEntries(checks.map((c) => [c.key, c]));
      expect(byKey.no_phone.label).toBe('Compradores sin celular válido');
      expect(byKey.no_phone.count).toBe(1);
      expect(byKey.no_phone.items[0].clientId).toBe(String(noPhone.client._id));
      expect(byKey.heavy_arrears.count).toBe(1);
      expect(byKey.heavy_arrears.items[0]).toMatchObject({ contractId: String(heavy.contract._id), detail: '13 cuotas vencidas' });
      expect(byKey.heavy_arrears.items[0].lot).toMatch(/^Mz R - Lote \d+$/);
      expect(byKey.zero_quota.count).toBe(1);
      expect(byKey.zero_quota.items[0]).toMatchObject({ contractId: String(zero.contract._id), detail: 'Cuota 2' });
      expect(byKey.sum_mismatch.count).toBe(1);
      expect(byKey.sum_mismatch.items[0].contractId).toBe(String(mismatch.contract._id));
    });

    it('pauses on a real import unless asked not to', async () => {
      const upload = (project, n, query = '') => asOwner(request(app).post(`/api/import/excel?companyId=${project._id}${query}`)).attach('file', sheet(n), 'cartera.xlsx');

      const dry = await newProject();
      const dryRes = await upload(dry, 1, '&dryRun=true');
      expect(dryRes.status).toBe(200);
      expect(await isImportReviewPaused(dry._id)).toBe(false);

      const optOut = await newProject();
      const optOutRes = await upload(optOut, 2, '&pauseNotices=false');
      expect(optOutRes.status).toBe(200);
      expect(optOutRes.body.importReview).toBe(false);
      expect(await isImportReviewPaused(optOut._id)).toBe(false);

      const project = await newProject();
      const res = await upload(project, 3);
      expect(res.status).toBe(200);
      expect(res.body.importReview).toBe(true);
      const saved = await Company.findById(project._id).lean();
      expect(saved.importReview.pausedAt).toBeInstanceOf(Date);
      expect(saved.importReview.file).toBe('cartera.xlsx');
      expect(await AuditLog.countDocuments({ companyId: project._id, action: 'IMPORT_REVIEW_PAUSE' })).toBe(1);
      expect(await AuditLog.countDocuments({ companyId: { $in: [dry._id, optOut._id] }, action: 'IMPORT_REVIEW_PAUSE' })).toBe(0);
    });

    it('only follow-up can resume', async () => {
      const project = await newProject();
      await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
      const resume = (token) => request(app).post(`/api/import-review/resume?companyId=${project._id}`).set('Authorization', `Bearer ${token}`);

      // Every role has CARTERA_FOLLOWUP today: one is taken away for this test only
      const kept = ROLE_PERMISSIONS.vendedor;
      ROLE_PERMISSIONS.vendedor = kept.filter((p) => p !== PERMISSIONS.CARTERA_FOLLOWUP);
      try {
        const seller = await member('vendedor', 'seller-review', project);
        expect((await resume(seller)).status).toBe(403);
        const review = await reviewOf(project, seller);
        expect(review.paused).toBe(true);
        expect(review.canResume).toBe(false);
      } finally {
        ROLE_PERMISSIONS.vendedor = kept;
      }

      expect((await reviewOf(project)).canResume).toBe(true);
      const one = await resume(org.token);
      expect(one.status).toBe(200);
      expect(one.body.data.resumed).toBe(true);
      const two = await resume(org.token);
      expect(two.body.data.resumed).toBe(false);
      expect(await AuditLog.countDocuments({ companyId: project._id, action: 'IMPORT_REVIEW_RESUME' })).toBe(1);
      expect(await reviewOf(project)).toEqual({ paused: false });
    });
  });

  describe('scheduled campaigns during the review', () => {
    const TEMPLATE = { name: 'aviso_general', language: 'es', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Hola {{nombre_comprador}}' }] };
    // A moment inside the default contact hours, after now (the campaigns are due at creation)
    let at = new Date(Date.now() + 60 * 1000);
    while (!isWithinContactHours(at, resolveContactPolicy())) at = new Date(at.getTime() + 60 * 60 * 1000);
    const atNow = () => at;
    let getTemplates;

    beforeAll(() => {
      getTemplates = whatsappService.getTemplates;
      whatsappService.getTemplates = async () => [TEMPLATE];
    });
    afterAll(() => { whatsappService.getTemplates = getTemplates; });

    const campaignFor = async (project, buyer, extra = {}) => {
      const campaign = await Campaign.create({
        tenantId: org.tenantId, companyId: project._id, name: `Envío ${seq}`,
        template: { name: TEMPLATE.name, language: 'es', category: 'UTILITY' }, filters: { mora: 'all' },
        scheduledAt: new Date(Date.now() - 60 * 1000), createdBy: new mongoose.Types.ObjectId(), ...extra,
      });
      await CampaignRecipient.create({
        tenantId: org.tenantId, companyId: project._id, campaignId: campaign._id, clientId: buyer.client._id, contractId: buyer.contract._id, phone: `+57${buyer.client.phone}`,
      });
      return campaign;
    };
    // A round can be skipped while another one (started by a route) is still running: retry until it shows
    const roundUntil = async (done) => {
      for (let round = 0; round < 40; round += 1) {
        await processCampaigns(atNow);
        if (await done()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const campaignOf = (campaign) => Campaign.findById(campaign._id).lean();

    it('holds a scheduled campaign while paused and sends it after resume', async () => {
      const project = await newProject();
      const buyer = await sale(project, [[1, '2027-01-10']]);
      await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
      const campaign = await campaignFor(project, buyer);

      await roundUntil(async () => (await campaignOf(campaign)).notice === CAMPAIGN_HELD_NOTICE);
      const held = await campaignOf(campaign);
      expect(held).toMatchObject({ status: 'scheduled', notice: CAMPAIGN_HELD_NOTICE });
      expect(held.scheduledAt.getTime()).toBe(campaign.scheduledAt.getTime());
      expect(sent).toHaveLength(0);

      await resumeImportReview(project._id);
      expect((await campaignOf(campaign)).notice ?? null).toBeNull();
      await roundUntil(async () => (await campaignOf(campaign)).status === 'sent');
      expect((await campaignOf(campaign)).status).toBe('sent');
      expect(sent).toHaveLength(1);
    });

    it('send-now campaigns are not held', async () => {
      const project = await newProject();
      const buyer = await sale(project, [[1, '2027-01-10']]);
      await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
      const campaign = await campaignFor(project, buyer, { sendNow: true });

      await roundUntil(async () => (await campaignOf(campaign)).status === 'sent');
      const done = await campaignOf(campaign);
      expect(done.status).toBe('sent');
      expect(done.notice ?? null).toBeNull();
      expect(sent).toHaveLength(1);
    });

    it('cancelling a held campaign drops the held notice, and only that one', async () => {
      const project = await Company.findById(org.companyId);
      const buyer = await sale(project, [[1, '2027-01-10']]);
      const later = { scheduledAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000) };
      const held = await campaignFor(project, buyer, { ...later, notice: CAMPAIGN_HELD_NOTICE });
      const meta = await campaignFor(project, buyer, { ...later, notice: 'Meta pausó la plantilla' });
      const cancel = (campaign) => request(app).post(`/api/campaigns/${campaign._id}/cancel?companyId=${org.companyId}`).set('Authorization', `Bearer ${org.token}`);

      const res = await cancel(held);
      expect(res.status).toBe(200);
      expect(res.body.data.notice ?? null).toBeNull();
      expect(await campaignOf(held)).toMatchObject({ status: 'cancelled', notice: null });

      expect((await cancel(meta)).status).toBe(200);
      expect(await campaignOf(meta)).toMatchObject({ status: 'cancelled', notice: 'Meta pausó la plantilla' });
    });

    it('preview counts held and upcoming campaigns', async () => {
      const project = await newProject();
      const buyer = await sale(project, [[1, '2027-01-10']]);
      await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });
      await campaignFor(project, buyer);
      await campaignFor(project, buyer, { scheduledAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000) });
      // Neither a send-now one nor a cancelled one counts
      await campaignFor(project, buyer, { sendNow: true });
      await campaignFor(project, buyer, { status: 'cancelled' });

      const res = await request(app).get(`/api/import-review?companyId=${project._id}`).set('Authorization', `Bearer ${org.token}`);
      expect(res.body.data.preview.campaigns).toEqual({ held: 1, upcoming: 1 });
    });
  });

  it('plans the reminders right away when the review is activated', async () => {
    const today = bogotaDay(new Date());
    const shift = (n) => {
      const date = new Date(`${today}T12:00:00Z`);
      date.setUTCDate(date.getUTCDate() + n);
      return date.toISOString().slice(0, 10);
    };
    let soon = 2;
    while (!isBusinessDay(shift(soon))) soon += 1;
    const project = await newProject({ reminders: { enabled: true, daysBefore: 5 } });
    const buyer = await sale(project, [[1, shift(soon)]]);
    await pauseForImport(project._id, { actor: first, file: 'cartera.xlsx' });

    const res = await request(app).post(`/api/import-review/resume?companyId=${project._id}`).set('Authorization', `Bearer ${org.token}`);
    expect(res.body.data.resumed).toBe(true);
    // Planned in the background, without waiting for the hourly round
    let planned = 0;
    for (let tries = 0; tries < 60 && !planned; tries += 1) {
      planned = await ScheduledNotice.countDocuments({ quotaId: buyer.quotas[0]._id, notice: 'cuota_por_vencer' });
      if (!planned) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(planned).toBe(1);
  });
});

import 'dotenv/config';
import request from 'supertest';
import mongoose from 'mongoose';
import XLSX from 'xlsx';
import app from '../src/app.js';
import engine from './helpers/importEngine.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import Lot from '../src/models/Lot.js';
import PaymentAttempt from '../src/models/PaymentAttempt.js';
import ImportIssue from '../src/models/ImportIssue.js';
import ImportReviewMark from '../src/models/ImportReviewMark.js';
import ScheduledNotice from '../src/models/ScheduledNotice.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { couldBeSamePerson } from '../src/utils/personName.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { sendCompanyNotice } from '../src/services/whatsappTemplates.service.js';
import { planQuotaReminders, processScheduledNotices } from '../src/services/automaticNotices.service.js';
import { buildAudience } from '../src/services/campaignAudience.service.js';
import { evaluateLegalFollowUp } from '../src/services/legalFollowUp.service.js';
import { pauseForImport, resumeImportReview } from '../src/services/importReview.service.js';
import { evaluateImportReview, heldContracts } from '../src/services/importReviewChecks.service.js';
import { bogotaDay } from '../src/services/statementSummary.service.js';

const stamp = Date.now();
const password = 'Password123!';
const actor = { accountId: new mongoose.Types.ObjectId(), name: 'Laura Gómez', role: 'auxiliar_cartera' };
// Tuesday 17 Nov 2026, 10:00 in Bogotá
const NOW = new Date('2026-11-17T15:00:00Z');
const day = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
const keysOf = (row) => row.problems.filter((p) => !p.mark && p.level !== 'complete').map((p) => p.key);

const HEAD = ['ETAPA', 'MANZANA', 'LOTE', 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'ESTADO DEL LOTE', 'PRECIO LOTE', 'VALOR TOTAL', 'ASESOR', 'CEDULA', 'NOMBRE',
  'TELEFONO N1', 'CORREO ELECTRONICO', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO', 'CUOTA INICIAL 1', 'METODO DE PAGO', 'CUOTA #1', 'CUOTA #2', 'CUOTA #3', 'CUOTA #4', 'COMPORTAMIENTO CLIENTE'];
// Row n: 6 quotas of 1.000.000, all made up
const row = (n, over = {}) => {
  const values = {
    ETAPA: 'Etapa RL', MANZANA: 'K', LOTE: String(n), 'FECHA CONTRATO (SELECCIONAR)': '10-01-25', 'AREA TOTAL': 120, 'ESTADO DEL LOTE': 'Vendido',
    'PRECIO LOTE': 6000000, 'VALOR TOTAL': 6000000, CEDULA: `7${String(stamp).slice(-7)}${n}`, NOMBRE: `Comprador ${'ABCDEFGHIJKLMNOP'[n]} Ficticio${n}`, 'TELEFONO N1': `30012${String(10000 + n)}`,
    'CORREO ELECTRONICO': `c${n}@importlevels.test`, 'NUMERO DE CUOTAS ': 6, 'FECHA INICIO CUOTAS': '05-03-25', 'VALOR CUOTA': 1000000, 'DIA DE PAGO': 5, ...over,
  };
  return HEAD.map((h) => (h in values ? values[h] : ''));
};
const book = (rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), 'INVENTARIO');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

describe('Review of imported data by levels', () => {
  let org;
  let seq = 0;
  const sent = [];
  const original = {};

  const api = (method, project, path = '', token = org.token) => request(app)[method](`/api/import-review${path}${path.includes('?') ? '&' : '?'}companyId=${project._id}`)
    .set('Authorization', `Bearer ${token}`);
  const fresh = (project) => Company.findById(project._id);
  const newProject = (extra = {}) => {
    seq += 1;
    return Company.create({
      tenantId: org.tenantId, name: `Niveles ${stamp} ${seq}`, slug: `niveles-${stamp}-${seq}`, propertyType: 'lotes',
      integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: 'token', whatsappPhoneId: `lphone${stamp}${seq}` },
      reminders: { enabled: true, daysBefore: 3 },
      ...extra,
    });
  };
  // An imported sale with nothing wrong unless told: `quotas` [[number, due, value, paid]]
  const sale = async (project, { quotas = [[1, '2026-11-19', 300000]], client = {}, contract = {}, lot = {}, buyer } = {}) => {
    seq += 1;
    const base = { tenantId: org.tenantId, companyId: project._id };
    const owner = buyer || await Client.create({
      ...base, name: `Persona ${stamp.toString(36)} ${seq.toString(36)}x`, idNumber: `1${String(stamp).slice(-6)}${String(seq).padStart(3, '0')}`, phone: `31${String(stamp).slice(-5)}${String(seq).padStart(3, '0')}`, email: `p${seq}@importlevels.test`, ...client,
    });
    const unit = await Lot.create({ ...base, lotNumber: String(seq), manzana: 'L', status: 'vendido', ...lot });
    const total = quotas.reduce((sum, q) => sum + q[2], 0);
    const doc = await Contract.create({
      ...base, client: owner._id, lot: unit._id, totalValue: total, contractDate: day('2026-01-10'), startDate: day(quotas[0][1]), excelRowId: seq, importedAt: NOW, status: 'FIRMADO', installmentsCount: quotas.length, ...contract,
    });
    const created = [];
    for (const [number, due, value, paid] of quotas) {
      const quota = await Quota.create({ ...base, contract: doc._id, number, type: 'normal', value, amountPaid: paid || 0, dueDate: day(due), status: paid >= value ? 'pagado' : 'pendiente', ...(paid && { receiptNumber: seq * 100 + number, paymentDate: day(due) }) });
      created.push(quota);
      if (paid) {
        await PaymentAttempt.create({
          ...base, contractId: doc._id, clientId: owner._id, quotas: [{ quotaId: quota._id, amount: paid }], amount: paid, quotaValue: value, banco: 'Bancolombia', paymentMethod: 'Bancolombia', fechaPago: day(due), status: 'APROBADO', appliedToQuotas: true, receiptNumber: seq * 100 + number, source: 'import',
        });
      }
    }
    return { client: owner, contract: doc, quotas: created, lot: unit };
  };
  const activated = async (extra) => {
    const project = await newProject(extra);
    await pauseForImport(project._id, { actor, file: 'cartera.xlsx' });
    await resumeImportReview(project._id, { actor, mode: 'ready' });
    return project;
  };
  const problems = async (project, { contract }) => keysOf((await evaluateImportReview(await fresh(project))).get(String(contract._id)));
  const member = async (role, project) => {
    const account = await UserAccount.create({ email: `${role}.${stamp}.${seq += 1}@importlevels.test`, passwordHash: password, fullName: `Miembro ${role}`, status: 'active' });
    const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role, status: 'active' });
    await UserCompany.create({ userId: user._id, companyId: project._id, tenantId: org.tenantId, role });
    return generateAccessToken({ accountId: account._id, userId: user._id, tenantId: org.tenantId, role, companies: [String(project._id)] });
  };
  const upload = (project, rows, query = '', server = app) => request(server).post(`/api/import/excel?companyId=${project._id}${query}`)
    .set('Authorization', `Bearer ${org.token}`).attach('file', book(rows), 'cartera.xlsx');
  // A project with sales only takes a row again through the wizard
  const uploadAgain = (project, rows) => upload(project, rows, '', engine);

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner levels', fullName: 'Owner levels', email: `owner.${stamp}@importlevels.test`, password, confirmPassword: password,
      tenantName: `Tenant levels ${stamp}`, companyName: `Company levels ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId), token: res.body.data.accessToken };
    Object.assign(original, { send: whatsappService.sendTemplateMessage, get: whatsappService.getTemplates, notifications: process.env.ENABLE_NOTIFICATIONS, allowed: process.env.WHATSAPP_ALLOWED_RECIPIENTS });
    process.env.ENABLE_NOTIFICATIONS = 'true';
    delete process.env.WHATSAPP_ALLOWED_RECIPIENTS;
    whatsappService.getTemplates = async () => [];
    whatsappService.sendTemplateMessage = async (account, to, name) => {
      sent.push({ to, name });
      return { messages: [{ id: `wamid.l${sent.length}.${stamp}` }] };
    };
  });
  beforeEach(() => { sent.length = 0; });
  afterAll(async () => {
    whatsappService.sendTemplateMessage = original.send;
    whatsappService.getTemplates = original.get;
    if (original.notifications === undefined) delete process.env.ENABLE_NOTIFICATIONS; else process.env.ENABLE_NOTIFICATIONS = original.notifications;
    if (original.allowed !== undefined) process.env.WHATSAPP_ALLOWED_RECIPIENTS = original.allowed;
    const own = { tenantId: org?.tenantId };
    for (const Model of [ScheduledNotice, AuditLog, ImportIssue, ImportReviewMark, PaymentAttempt, Client, Contract, Quota, Lot, UserCompany, User, Company]) await Model.deleteMany(own);
    await Tenant.deleteMany({ _id: org?.tenantId });
    await UserAccount.deleteMany({ email: /importlevels\.test$/ });
  });

  describe('which problems a contract has', () => {
    it('finds nothing in a clean sale, and only «complete» without advisor', async () => {
      const project = await activated();
      const clean = await sale(project);
      const result = (await evaluateImportReview(await fresh(project))).get(String(clean.contract._id));
      expect(result.held).toBe(false);
      expect(result.level).toBe('complete');
      expect(result.problems.map((p) => p.key)).toEqual(['no_advisor']);
    });

    it('holds the critical ones', async () => {
      const project = await activated();
      const cases = {
        no_phone: await sale(project, { client: { phone: '12345' } }),
        no_id: await sale(project, { client: { idNumber: 'SIN_CEDULA_X-1' } }),
        no_value: await sale(project, { contract: { totalValue: 0 } }),
        no_start_date: await sale(project, { contract: { startDate: null } }),
        zero_quota: await sale(project, { quotas: [[1, '2027-01-10', 300000], [2, '2027-02-10', 0]] }),
        sum_over: await sale(project, { contract: { totalValue: 200000 } }),
        sum_short: await sale(project, { contract: { totalValue: 900000 } }),
      };
      for (const [key, one] of Object.entries(cases)) expect([key, await problems(project, one)]).toEqual([key, [key]]);
      // Up to $1.000 is rounding
      expect(await problems(project, await sale(project, { contract: { totalValue: 301000 } }))).toEqual([]);
      expect(await problems(project, await sale(project, { contract: { totalValue: 301001 } }))).toEqual(['sum_short']);
    });

    it('asks about the doubtful ones', async () => {
      const project = await activated();
      const months = Array.from({ length: 13 }, (_, i) => [i + 1, `${2025 + Math.floor((i + 9) / 12)}-${String(((i + 9) % 12) + 1).padStart(2, '0')}-03`, 100000]);
      expect(await problems(project, await sale(project, { quotas: months }))).toEqual(['heavy_arrears']);
      expect(await problems(project, await sale(project, { quotas: months.slice(1) }))).toEqual([]);
      expect(await problems(project, await sale(project, { contract: { contractDate: day('2027-03-01') } }))).toEqual(['future_date']);
      const ahead = [['2027-01-10'], ['2027-02-10'], ['2027-03-10']].map(([due], i) => [i + 1, due, 100000, 100000]);
      expect(await problems(project, await sale(project, { quotas: ahead }))).toEqual(['paid_ahead']);
      expect(await problems(project, await sale(project, { quotas: ahead.slice(1) }))).toEqual([]);
      expect(await problems(project, await sale(project, { quotas: [[1, '2027-01-10', 100000], [2, '2027-02-10', 100000], [3, '2027-03-10', 100000], [4, '2027-04-10', 400000]] }))).toEqual([]);
      expect(await problems(project, await sale(project, { quotas: [[1, '2027-01-10', 100000], [2, '2027-02-10', 100000], [3, '2027-03-10', 100000], [4, '2027-04-10', 1000000]] }))).toEqual(['big_quota']);
      expect(await problems(project, await sale(project, { lot: { price: 1000000 } }))).toEqual(['price_gap']);
    });

    it('says when what is missing is the rest of the initial quota', async () => {
      const project = await activated();
      const quotas = [1, 2, 3].map((n) => [n, `2027-0${n}-10`, 300000]);
      const detail = async (totalValue) => {
        const { contract } = await sale(project, { quotas, contract: { totalValue } });
        return (await evaluateImportReview(await fresh(project))).get(String(contract._id)).problems[0];
      };
      expect(await detail(1000000)).toMatchObject({ key: 'sum_short', detail: expect.stringContaining('una inicial del 10 %') });
      expect((await detail(1070000)).detail).not.toContain('inicial');
    });

    it('finds a payment repeated in two lots only above the quota', async () => {
      const project = await activated();
      const twice = [[1, '2026-10-10', 100000, 200000], [2, '2027-01-10', 100000], [3, '2027-02-10', 100000]];
      const first = await sale(project, { quotas: twice });
      const second = await sale(project, { quotas: twice, buyer: first.client });
      // Quota 1 holds twice its value: it is also a quota paid above its value
      expect(await problems(project, first)).toEqual(['over_paid', 'same_payment']);
      expect(await problems(project, second)).toEqual(['over_paid', 'same_payment']);
      // Two equal lots paid each their own quota
      const plain = [[1, '2026-10-10', 100000, 100000], [2, '2027-01-10', 100000], [3, '2027-02-10', 100000]];
      const third = await sale(project, { quotas: plain });
      await sale(project, { quotas: plain, buyer: third.client });
      expect(await problems(project, third)).toEqual([]);
    });

    it('takes two people with the same name as normal when their cédulas are different', async () => {
      const project = await activated();
      const first = await sale(project, { client: { name: 'Juan Pérez Gómez', idNumber: '52000111' } });
      const second = await sale(project, { client: { name: 'Juan Pérez Gómez', idNumber: '79845306' } });
      const noId = await sale(project, { client: { name: 'Juan Pérez Gómez', idNumber: 'SIN_CEDULA_X-9' } });
      expect(await problems(project, first)).toEqual([]);
      expect(await problems(project, second)).toEqual([]);
      expect(await problems(project, noId)).toEqual(['no_id']);
    });

    it('finds one name with two cédulas almost equal and one cédula in two buyers', async () => {
      const project = await activated();
      const first = await sale(project, { client: { name: 'Rosalba  Peñuela Niño', idNumber: '52000111' } });
      const second = await sale(project, { client: { name: 'ROSALBA PENUELA NINO', idNumber: '52000112' } });
      expect(await problems(project, first)).toEqual(['same_name']);
      expect(await problems(project, second)).toEqual(['same_name']);
      // The wrong one is corrected in the panel: now it is the same cédula twice, until they are merged
      await Client.updateOne({ _id: second.client._id }, { idNumber: '52.000.111' });
      expect(await problems(project, first)).toEqual(['same_id']);
    });

    it('never checks sales that did not come in an import, nor what happens after it', async () => {
      const project = await activated();
      const own = await sale(project, { client: { phone: '' }, contract: { excelRowId: null, importedAt: null } });
      expect((await evaluateImportReview(await fresh(project))).has(String(own.contract._id))).toBe(false);
      // Thirteen quotas that were not due yet on the day of the import
      const months = Array.from({ length: 13 }, (_, i) => [i + 1, `${2025 + Math.floor((i + 9) / 12)}-${String(((i + 9) % 12) + 1).padStart(2, '0')}-03`, 100000]);
      const later = await sale(project, { quotas: months, contract: { importedAt: day('2026-08-01') } });
      expect(await problems(project, later)).toEqual([]);
      // Paid ahead in Operix, not in the file
      const ahead = await sale(project, { quotas: [1, 2, 3].map((n) => [n, `2027-0${n}-10`, 100000, 100000]) });
      await PaymentAttempt.updateMany({ contractId: ahead.contract._id }, { $unset: { source: 1 } });
      expect(await problems(project, ahead)).toEqual([]);
    });

    it('compares names as a person would', () => {
      expect(couldBeSamePerson('Ana Gómez', 'GOMEZ ANA')).toBe(true);
      expect(couldBeSamePerson('Ana Ruiz', 'Ana María Ruiz Pardo')).toBe(true);
      expect(couldBeSamePerson('Carlos Andrés Gómez', 'Carlos Andres Gomes')).toBe(true);
      expect(couldBeSamePerson('Ana Ruiz', 'Pedro Pablo León')).toBe(false);
    });
  });

  describe('what a held contract does not get', () => {
    it('holds nothing in a project without a review', async () => {
      const project = await newProject();
      const wrong = await sale(project, { contract: { totalValue: 999999999 } });
      expect((await heldContracts(project._id)).size).toBe(0);
      expect(await planQuotaReminders(await fresh(project), NOW)).toBe(1);
      const result = await sendCompanyNotice({ company: await fresh(project), to: '+573001112233', notice: 'pago_recibido', values: {}, clientId: wrong.client._id, contractId: wrong.contract._id });
      expect(result.success).toBe(true);
    });

    it('plans reminders for the ready ones, and for a held one once fixed', async () => {
      const project = await activated();
      const ready = await sale(project);
      const wrong = await sale(project, { contract: { totalValue: 999999999 } });
      expect(await planQuotaReminders(await fresh(project), NOW)).toBe(1);
      expect(await ScheduledNotice.countDocuments({ contractId: ready.contract._id })).toBe(1);
      expect(await ScheduledNotice.countDocuments({ contractId: wrong.contract._id })).toBe(0);
      await Contract.updateOne({ _id: wrong.contract._id }, { totalValue: 300000 });
      expect(await planQuotaReminders(await fresh(project), NOW)).toBe(1);
    });

    it('skips a queued notice of a held contract, but not the one a person sends', async () => {
      const project = await activated();
      const wrong = await sale(project, { quotas: [[1, '2026-11-03', 300000]], contract: { totalValue: 999999999 } });
      const base = { tenantId: org.tenantId, companyId: project._id, clientId: wrong.client._id, contractId: wrong.contract._id, quotaId: wrong.quotas[0]._id, notice: 'cuota_vencida', collection: true, scheduledAt: NOW };
      const auto = await ScheduledNotice.create({ ...base, key: `lv-auto:${stamp}` });
      const manual = await ScheduledNotice.create({ ...base, key: `lv-manual:${stamp}`, manual: true });
      await processScheduledNotices(() => NOW);
      expect(await ScheduledNotice.findById(auto._id).lean()).toMatchObject({ status: 'skipped', skipReason: 'import_review' });
      expect((await ScheduledNotice.findById(manual._id).lean()).status).toBe('sent');
      // The round is global: other projects of this file may send too
      expect(sent.filter((m) => m.to.endsWith(wrong.client.phone))).toHaveLength(1);
    });

    it('stops the event notices by contract or buyer, never the access code nor what a person sends', async () => {
      const project = await activated();
      const ready = await sale(project);
      const wrong = await sale(project, { client: { phone: '12345' } });
      const send = async (extra) => sendCompanyNotice({ company: await fresh(project), to: '+573001112233', values: { clientName: 'Ana', code: '1234' }, notice: 'pago_recibido', ...extra });
      expect(await send({ clientId: wrong.client._id, contractId: wrong.contract._id })).toMatchObject({ success: false, paused: true });
      expect(await send({ clientId: wrong.client._id, notice: 'bienvenida' })).toMatchObject({ success: false, paused: true });
      expect(sent).toHaveLength(0);
      expect((await send({ clientId: wrong.client._id, notice: 'codigo' })).success).toBe(true);
      expect((await send({ contractId: wrong.contract._id, manual: true })).success).toBe(true);
      expect((await send({ clientId: ready.client._id, contractId: ready.contract._id })).success).toBe(true);
    });

    it('leaves held contracts out of campaigns and of «Para requerimiento»', async () => {
      const project = await activated();
      const overdue = [[1, '2026-08-03', 100000], [2, '2026-09-03', 100000], [3, '2026-10-03', 100000]];
      const ready = await sale(project, { quotas: overdue });
      const wrong = await sale(project, { quotas: overdue, contract: { totalValue: 999999999 } });
      const scope = { tenantId: org.tenantId, companyId: project._id, filters: { mora: 'all' } };
      const audience = await buildAudience(scope, NOW);
      expect(audience.recipients.map((r) => String(r.client._id))).toEqual([String(ready.client._id)]);
      expect(audience.excluded).toEqual({ import_review: 1 });
      expect((await buildAudience({ ...scope, importReview: false }, NOW)).recipients).toHaveLength(2);

      const result = await evaluateLegalFollowUp({ company: await fresh(project), now: NOW });
      expect(result.triggered).toBe(1);
      expect((await Contract.findById(wrong.contract._id).lean()).legalFollowUp?.stage ?? null).toBeNull();
      await Contract.updateOne({ _id: wrong.contract._id }, { totalValue: 300000 });
      expect((await evaluateLegalFollowUp({ company: await fresh(project), now: NOW })).triggered).toBe(1);
    });

    it('asks to confirm a statement sent by hand to a held contract', async () => {
      const project = await activated();
      const wrong = await sale(project, { contract: { totalValue: 999999999 } });
      const send = (body) => request(app).post(`/api/clients/statement/${wrong.contract._id}/send?companyId=${project._id}`).set('Authorization', `Bearer ${org.token}`).send(body);
      const asked = await send({ channel: 'email' });
      expect(asked.status).toBe(409);
      expect(asked.body.data.importReview).toMatchObject({ count: 1, items: [{ contractId: String(wrong.contract._id), reasons: ['Faltan cuotas para completar el contrato'] }] });
      expect((await send({ channel: 'email', confirmReview: true })).body.data?.importReview).toBeUndefined();
    });
  });

  describe('activation', () => {
    it('waits with «all» until nothing is held, and can pause again keeping the mode', async () => {
      const project = await newProject();
      const wrong = await sale(project, { contract: { contractDate: day('2027-03-01') } });
      await sale(project);
      await pauseForImport(project._id, { actor, file: 'cartera.xlsx' });
      const before = (await api('get', project)).body.data;
      expect(before).toMatchObject({ paused: true, active: false, mode: null, canResume: true, issues: 0 });
      expect(before.counts).toMatchObject({ total: 2, ready: 1, held: 1, critical: 0, confirm: 1, complete: 1, problems: { future_date: 1, no_advisor: 2 } });

      expect((await api('put', project, '/mode').send({ mode: 'nada' })).status).toBe(400);
      expect((await api('put', project, '/mode').send({ mode: 'all' })).status).toBe(200);
      const refused = await api('post', project, '/resume').send({});
      expect(refused.status).toBe(409);
      expect(refused.body.message).toBe('Falta 1 contrato por revisar');
      expect((await fresh(project)).importReview.pausedAt).toBeInstanceOf(Date);

      const pending = async (token = org.token) => Object.fromEntries((await request(app).get(`/api/dashboard/pending?companyId=${project._id}`).set('Authorization', `Bearer ${token}`)).body.data.items
        .filter((i) => i.key.startsWith('import_')).map((i) => [i.key, i.count]));
      expect(await pending()).toEqual({ import_issues: 0, import_review: 1 });
      expect(await pending(await member('vendedor', project))).toEqual({});
      const marked = await api('post', project, '/marks').send({ contractId: wrong.contract._id, problem: 'future_date', note: 'La firma es en marzo' });
      expect(await pending()).toEqual({ import_issues: 0, import_review: 0, import_review_ready: 1 });
      expect(marked.status).toBe(200);
      expect((await api('post', project, '/resume').send({})).body.data.resumed).toBe(true);
      const state = (await api('get', project)).body.data;
      expect(state).toMatchObject({ paused: false, active: true, mode: 'all' });
      expect(state.preview).toBeUndefined();

      expect((await api('post', project, '/pause').send({})).body.data.paused).toBe(true);
      expect((await api('get', project, '?light=1')).body.data).toEqual({ paused: true, active: false, canResume: true });
      expect((await fresh(project)).importReview.mode).toBe('all');
    });

    it('previews only what the ready contracts would get', async () => {
      const today = bogotaDay(new Date());
      const overdue = new Date(`${today}T12:00:00-05:00`);
      overdue.setUTCDate(overdue.getUTCDate() - 11);
      const due = overdue.toISOString().slice(0, 10);
      const project = await newProject();
      await sale(project, { quotas: [[1, due, 300000]] });
      await sale(project, { quotas: [[1, due, 300000]], contract: { totalValue: 999999999 } });
      await pauseForImport(project._id, { actor, file: 'cartera.xlsx' });
      expect((await api('get', project)).body.data.preview.buyers).toBe(1);
    });

    it('is for whoever imports: the auxiliar can, the seller cannot', async () => {
      const project = await newProject();
      await pauseForImport(project._id, { actor, file: 'cartera.xlsx' });
      const [seller, auxiliar] = [await member('vendedor', project), await member('auxiliar_cartera', project)];
      for (const path of ['/resume', '/pause', '/marks']) expect((await api('post', project, path, seller).send({})).status).toBe(403);
      expect((await api('get', project, '', seller)).body.data.canResume).toBe(false);
      expect((await api('get', project, '/items', auxiliar)).status).toBe(200);
      expect((await api('post', project, '/resume', auxiliar).send({ mode: 'ready' })).body.data.resumed).toBe(true);
      expect((await fresh(project)).importReview.activatedBy.name).toBe('Miembro auxiliar_cartera');
    });
  });

  describe('«Está bien así» and the list', () => {
    it('needs a note, never takes a critical one and asks again when the data changes', async () => {
      const project = await activated();
      const doubt = await sale(project, { contract: { contractDate: day('2027-03-01') } });
      const critical = await sale(project, { contract: { totalValue: 999999999 } });
      const mark = (one, problem, note) => api('post', project, '/marks').send({ contractId: one.contract._id, problem, note });
      expect((await mark(doubt, 'future_date', ' ')).status).toBe(400);
      expect((await mark(critical, 'sum_short', 'así es')).status).toBe(400);
      const marked = await mark(doubt, 'future_date', 'La firma es en marzo');
      expect(marked.body.data).toMatchObject({ note: 'La firma es en marzo', by: 'Owner levels' });
      expect(await problems(project, doubt)).toEqual([]);

      await Contract.updateOne({ _id: doubt.contract._id }, { contractDate: day('2027-04-01') });
      expect(await problems(project, doubt)).toEqual(['future_date']);
      await Contract.updateOne({ _id: doubt.contract._id }, { contractDate: day('2027-03-01') });
      expect((await api('delete', project, `/marks/${marked.body.data.id}`)).status).toBe(200);
      expect(await problems(project, doubt)).toEqual(['future_date']);
    });

    it('marks two buyers with the same name at once', async () => {
      const project = await activated();
      const first = await sale(project, { client: { name: 'Luz Marina Prieto' } });
      const second = await sale(project, { client: { name: 'Luz Marina Prieto' } });
      await api('post', project, '/marks').send({ contractId: first.contract._id, problem: 'same_name', note: 'Son madre e hija' });
      expect(await problems(project, second)).toEqual([]);
    });

    it('lists by level, problem and text, with the whole counts', async () => {
      const project = await activated();
      const critical = await sale(project, { contract: { totalValue: 999999999 }, client: { name: 'Zoraida Única' } });
      for (let i = 0; i < 3; i += 1) await sale(project, { contract: { contractDate: day('2027-03-01') } });
      const list = async (query) => (await api('get', project, `/items?${query}`)).body;
      const page = await list('limit=2');
      expect(page.data).toHaveLength(2);
      expect(page.data[0].contractId).toBe(String(critical.contract._id));
      expect(page.data[0].problems[0]).toMatchObject({ key: 'sum_short', level: 'critical' });
      expect(page.data[0].problems[0].fingerprint).toBeUndefined();
      expect(page.pagination).toEqual({ page: 1, limit: 2, total: 4, pages: 2 });
      expect(page.counts).toMatchObject({ critical: 1, confirm: 3 });
      expect((await list('problem=future_date')).pagination.total).toBe(3);
      expect((await list('level=critical')).pagination.total).toBe(1);
      expect((await list(`contract=${critical.contract._id}`)).data).toHaveLength(1);
      expect((await list('q=unica')).data[0].contractId).toBe(String(critical.contract._id));
    });
  });

  describe('the Excel file', () => {
    it('keeps a cédula with two names, held until the contract goes to the right buyer', async () => {
      const project = await newProject();
      const shared = `6${String(stamp).slice(-8)}`;
      const res = await upload(project, [
        row(1, { CEDULA: shared, NOMBRE: 'Álvaro Cárdenas' }), row(2, { CEDULA: shared, NOMBRE: 'Beatriz Londoño' }), row(3),
      ]);
      expect(res.body.summary.clientsCreated).toBe(2);
      const contracts = await Contract.find({ companyId: project._id }).populate('lot').lean();
      const of = (lot) => contracts.find((c) => c.lot.lotNumber === lot);
      expect(await problems(project, { contract: of('1') })).toEqual(['shared_id']);
      expect(await problems(project, { contract: of('3') })).toEqual([]);
      // It is shown on its contracts, not among the rows left out
      expect((await api('get', project, '/issues')).body.pagination.total).toBe(0);
      const item = (await api('get', project, '/items?q=lote 1')).body.data.find((i) => i.contractId === String(of('1')._id));
      expect(item.problems.find((p) => p.key === 'shared_id').nameInFile).toBe('Álvaro Cárdenas');

      const moved = await api('put', project, `/contracts/${of('1')._id}/buyer`).send({ buyer: { name: 'Álvaro Cárdenas', idNumber: '79111222', phone: '3009998877' } });
      expect(moved.status).toBe(200);
      expect(moved.body.data.created).toBe(true);
      expect(await problems(project, { contract: of('2') })).toEqual([]);
      const saved = await Contract.findById(of('1')._id).populate('client').lean();
      expect(saved.client).toMatchObject({ name: 'Álvaro Cárdenas', idNumber: '79111222' });
    });

    it('reads the behavior as the client filters use it, and keeps any other text', async () => {
      const project = await newProject();
      const texts = ['Dispuesto a pagar', 'INDECISO o sin flujo', ' Evasivo - Conflictivo ', 'EVASIVO', 'Buen cliente', null];
      await upload(project, texts.map((text, i) => row(i + 1, { 'COMPORTAMIENTO CLIENTE': text })));
      const contracts = await Contract.find({ companyId: project._id }).populate('client lot').lean();
      const saved = contracts.sort((a, b) => a.lot.lotNumber - b.lot.lotNumber).map((c) => c.client.behavior ?? null);
      expect(saved).toEqual(['DISPUESTO', 'INDECISO', 'EVASIVO', 'EVASIVO', 'Buen cliente', null]);
      const { body } = await request(app).get(`/api/clients/stats?companyId=${project._id}`).set('Authorization', `Bearer ${org.token}`);
      expect(body.data.behavior).toEqual({ DISPUESTO: 1, EVASIVO: 2, INDECISO: 1 });
    });

    it('the same request sent twice imports once and answers the same', async () => {
      const project = await newProject();
      const rows = [row(1), row(2)];
      const [first, repeated] = await Promise.all([upload(project, rows, '&requestId=once'), upload(project, rows, '&requestId=once')]);
      expect([first.status, repeated.status]).toEqual([200, 200]);
      expect(first.body.summary).toMatchObject({ lotsCreated: 2, contractsCreated: 2 });
      expect(repeated.body).toEqual(first.body);
      expect((await upload(project, rows, '&requestId=once')).body).toEqual(first.body);
      expect(await Contract.countDocuments({ companyId: project._id })).toBe(2);
      expect(await AuditLog.countDocuments({ action: 'IMPORT_PORTFOLIO', targetId: project._id })).toBe(1);
      // Asking for it again on purpose is another import, and a project with sales is synchronized instead
      const again = await upload(project, rows, '&requestId=again');
      expect(again.status).toBe(409);
      expect(again.body.message).toMatch(/ya tiene ventas/);
    });

    it('two imports never run at once in a project', async () => {
      const project = await newProject();
      const answers = await Promise.all([upload(project, [row(1)], '&requestId=a'), upload(project, [row(1)], '&requestId=b')]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(answers.find((r) => r.status === 409).body.message).toMatch(/Ya se está importando/);
      expect(await Contract.countDocuments({ companyId: project._id })).toBe(1);
      // Nothing is left running: the next one is answered by the project itself
      expect((await upload(project, [row(2)])).body.message).toMatch(/ya tiene ventas/);
    });

    it('a typo in the name is not another person', async () => {
      const project = await newProject();
      const shared = `5${String(stamp).slice(-8)}`;
      await upload(project, [row(1, { CEDULA: shared, NOMBRE: 'Álvaro Cárdenas' }), row(2, { CEDULA: shared, NOMBRE: 'ALVARO CARDENAS RUIZ' })]);
      expect(await ImportIssue.countDocuments({ companyId: project._id })).toBe(0);
    });

    const SALE = { state: 'vendido', name: 'Carla Ríos', idNumber: '1.020.333', phone: '3005556677', email: 'carla@importlevels.test', contractDate: '2025-01-10', totalValue: 6000000, installmentsCount: 6, installmentValue: 1000000, startDate: '2025-03-05', paymentDay: 5 };

    it('finishes an available lot with payments as a sale, once, with its payments', async () => {
      const project = await newProject();
      const paid = { 'ESTADO DEL LOTE': 'Disponible', 'CUOTA INICIAL 1': 500000, 'VALOR TOTAL': 6500000, 'METODO DE PAGO': 'Davivienda', 'CUOTA #1': 1000000, 'CUOTA #2': 400000 };
      const res = await upload(project, [row(4), row(5, paid)]);
      expect(res.body.warnings).toEqual(['Fila 3: el lote está Disponible, pero tiene $1.900.000 en pagos que no se registraron']);
      const listed = (await api('get', project, '/issues')).body.data;
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ kind: 'available_with_payments', row: 3, lot: 'Mz K - Lote 5', amount: 1900000, status: 'open', canComplete: true });

      const form = (await api('get', project, `/issues/${listed[0].id}`)).body.data;
      expect(form).toMatchObject({ paid: 1900000, fields: { state: 'disponible', contractDate: '2025-01-10', startDate: '2025-03-05', totalValue: 6500000, installmentsCount: 6, installmentValue: 1000000, paymentDay: 5 } });
      const fix = (body) => api('post', project, `/issues/${listed[0].id}/fix`).send(body);
      expect((await fix({ state: 'disponible' })).status).toBe(400);
      const sold = { ...form.fields, state: 'vendido' };
      const [once, twice] = await Promise.all([fix(sold), fix(sold)]);
      expect([once.status, twice.status].sort()).toEqual([200, 409]);
      const lot = await Lot.findOne({ companyId: project._id, lotNumber: '5' }).lean();
      expect(lot.status).toBe('vendido');
      const contracts = await Contract.find({ lot: lot._id }).lean();
      expect(contracts).toHaveLength(1);
      expect(contracts[0]).toMatchObject({ status: 'FIRMADO', totalValue: 6500000 });
      const payments = await PaymentAttempt.find({ contractId: contracts[0]._id }).lean();
      expect(payments.map((p) => p.amount).sort()).toEqual([1000000, 400000, 500000]);
      expect(payments.find((p) => p.amount === 500000).paymentMethod).toBe('Davivienda');
      const issue = await ImportIssue.findById(listed[0].id).lean();
      expect(issue).toMatchObject({ status: 'resolved', note: expect.stringMatching(/^Quedó vendido a .*, con 3 pagos$/) });
      expect(issue.rowData).toBeUndefined();
      expect((await fresh(project)).importReview.pausedAt).toBeInstanceOf(Date);
    });

    it('writes the buyer of a lot that came sold without one, and finishes a row in error', async () => {
      const project = await newProject();
      await upload(project, [row(6, { CEDULA: '', NOMBRE: '' }), row(7, { 'ESTADO DEL LOTE': 'Quizás', NOMBRE: 'Darío Peña' }), row(8)]);
      const [error, noBuyer] = (await api('get', project, '/issues')).body.data;
      expect([error.lot, noBuyer.lot]).toEqual(['Mz K - Lote 7', 'Mz K - Lote 6']);
      // The list names the buyer the file had, as the form does
      expect([error.fileBuyer, noBuyer.fileBuyer]).toEqual(['Darío Peña', undefined]);
      const fix = (issue, body, token) => api('post', project, `/issues/${issue.id}/fix`, token).send(body);

      expect((await fix(noBuyer, { ...SALE, idNumber: '' })).body.message).toBe('Escribe el nombre y el documento del comprador');
      expect((await fix(noBuyer, { ...SALE, startDate: '' })).body.message).toBe('Escribe el inicio de las cuotas');
      // A cédula of another person of the project
      const other = await Client.findOne({ companyId: project._id }).lean();
      expect((await fix(noBuyer, { ...SALE, idNumber: other.idNumber })).status).toBe(409);
      expect((await fix(noBuyer, SALE, await member('vendedor', project))).status).toBe(403);
      const done = await fix(noBuyer, SALE, await member('auxiliar_cartera', project));
      expect(done.body.message).toBe('Mz K - Lote 6 quedó vendido a Carla Ríos');
      const lot = await Lot.findOne({ companyId: project._id, lotNumber: '6' }).lean();
      const contract = await Contract.findOne({ lot: lot._id }).populate('client').lean();
      expect(contract).toMatchObject({ status: 'FIRMADO', totalValue: 6000000, installmentsCount: 6, client: { name: 'Carla Ríos', idNumber: '1020333', phone: '3005556677' } });
      expect(await Quota.countDocuments({ contract: contract._id })).toBe(6);
      // It goes through the same checks as the others
      expect(await problems(project, { contract })).toEqual([]);

      const form = (await api('get', project, `/issues/${error.id}`)).body.data.fields;
      expect(form.name).toBe('Darío Peña');
      expect((await fix(error, { ...form, state: 'vendido' })).status).toBe(200);
      expect(await Lot.countDocuments({ companyId: project._id })).toBe(3);
      expect((await api('get', project, '/issues')).body.data).toHaveLength(0);
    });

    it('keeps the data of a buyer that already exists, and never writes over a running sale', async () => {
      const project = await newProject();
      await upload(project, [row(6, { CEDULA: '', NOMBRE: '' }), row(7, { CEDULA: '', NOMBRE: '' }), row(8, { NOMBRE: 'Elena Prado' })]);
      const [first, second] = (await api('get', project, '/issues')).body.data;
      const elena = await Client.findOne({ companyId: project._id }).lean();
      const fix = (issue, body) => api('post', project, `/issues/${issue.id}/fix`).send(body);
      expect((await fix(first, { ...SALE, name: 'Elena Prado', idNumber: elena.idNumber, phone: '', email: '' })).status).toBe(200);
      expect(await Client.find({ companyId: project._id }).lean()).toEqual([expect.objectContaining({ _id: elena._id, phone: elena.phone, email: elena.email })]);
      expect(await Contract.countDocuments({ companyId: project._id, client: elena._id })).toBe(2);

      // Sold meanwhile from its page
      const lot = await Lot.findOne({ companyId: project._id, lotNumber: '7' }).lean();
      await Contract.create({ tenantId: org.tenantId, companyId: project._id, client: elena._id, lot: lot._id, totalValue: 1, status: 'ACTIVO' });
      const refused = await fix(second, { ...SALE, name: 'Elena Prado', idNumber: elena.idNumber });
      expect(refused.status).toBe(409);
      expect(refused.body.message).toMatch(/ya tiene un contrato a nombre de Elena Prado/);
      expect((await api('get', project, '/issues')).body.data[0]).toMatchObject({ id: second.id, contract: { buyer: 'Elena Prado' } });
    });

    it('an issue without its row starts from the lot, and the lot can be made available', async () => {
      const project = await newProject();
      await upload(project, [row(6, { CEDULA: '', NOMBRE: '' })]);
      await ImportIssue.updateMany({ companyId: project._id }, { $unset: { rowData: 1 } });
      const [issue] = (await api('get', project, '/issues')).body.data;
      expect((await api('get', project, `/issues/${issue.id}`)).body.data.fields).toMatchObject({ totalValue: 6000000, name: null });
      expect((await api('post', project, `/issues/${issue.id}/fix`).send({ state: 'disponible' })).body.message).toBe('Mz K - Lote 6 quedó disponible');
      expect(await Lot.find({ companyId: project._id }).lean()).toEqual([expect.objectContaining({ lotNumber: '6', status: 'disponible', price: 6000000 })]);
    });

    it('a reserved lot with payments becomes a sale on the same contract', async () => {
      const project = await newProject();
      await upload(project, [row(9, { 'ESTADO DEL LOTE': 'Apartado', 'CUOTA #1': 1000000 })]);
      const [issue] = (await api('get', project, '/issues')).body.data;
      expect(issue.kind).toBe('reserved_with_payments');
      const { fields } = (await api('get', project, `/issues/${issue.id}`)).body.data;
      expect((await api('post', project, `/issues/${issue.id}/fix`).send({ ...fields, state: 'vendido' })).status).toBe(200);
      const contracts = await Contract.find({ companyId: project._id }).lean();
      expect(contracts).toEqual([expect.objectContaining({ status: 'FIRMADO' })]);
      expect(await PaymentAttempt.countDocuments({ contractId: contracts[0]._id })).toBe(1);
    });

    it('keeps errors and rows left out until solved with a note, also when the file is imported again', async () => {
      const project = await newProject();
      const rows = [row(6, { CEDULA: '', NOMBRE: '' }), row(7, { 'ESTADO DEL LOTE': 'Quizás' }), row(8)];
      await upload(project, rows);
      const list = async (query = '') => (await api('get', project, `/issues${query}`)).body.data;
      const open = await list();
      expect(open.map((i) => i.kind)).toEqual(['error', 'sold_without_buyer']);
      expect(open[0]).toMatchObject({ row: 3 });
      expect((await api('post', project, `/issues/${open[0].id}/resolve`).send({ note: '' })).status).toBe(400);
      expect((await api('post', project, `/issues/${open[0].id}/resolve`).send({ note: 'Se registró a mano' })).status).toBe(200);
      expect((await api('post', project, `/issues/${open[0].id}/resolve`).send({ note: 'Otra vez' })).status).toBe(409);

      await uploadAgain(project, rows);
      expect((await list()).map((i) => i.kind)).toEqual(['sold_without_buyer']);
      expect((await list('?status=resolved'))[0].note).toBe('Se registró a mano');
      // Corrected in the file: closed on its own
      await uploadAgain(project, [row(6)]);
      expect(await list()).toHaveLength(0);
    });

    it('lists contracts and lots together, one row per lot, with the same figures everywhere', async () => {
      const project = await newProject();
      // 6 without buyer · 7 in error, with the buyer of the file · 8 without its number of quotas
      await upload(project, [row(6, { CEDULA: '', NOMBRE: '' }), row(7, { 'ESTADO DEL LOTE': 'Quizás', NOMBRE: 'Darío Peña' }), row(8, { NOMBRE: 'Nora Gil', 'NUMERO DE CUOTAS ': '', 'CUOTA #1': 1000000 })]);
      const list = async (query = '') => (await api('get', project, `/rows${query}`)).body;
      const all = await list();
      expect(all.data.map((r) => r.lot).sort()).toEqual(['Mz K - Lote 6', 'Mz K - Lote 7', 'Mz K - Lote 8']);
      const [six, seven, eight] = [6, 7, 8].map((n) => all.data.find((r) => r.lot === `Mz K - Lote ${n}`));
      expect(six).toMatchObject({ contractId: null, level: 'lots', problems: [], issues: [{ kind: 'sold_without_buyer', canComplete: true }] });
      expect(six.fileBuyer).toBeUndefined();
      expect(seven).toMatchObject({ contractId: null, level: 'lots', fileBuyer: 'Darío Peña', issues: [{ kind: 'error' }] });
      // What the file said and what is wrong in the contract, in the same row
      expect(eight).toMatchObject({ name: 'Nora Gil', contractId: expect.any(String), issues: [{ kind: 'warning', canComplete: false }] });
      const review = (await api('get', project)).body.data;
      expect(all.counts).toMatchObject(review.left);
      expect(review.left.lots).toBe(2);
      expect(review.left.critical + review.left.lots + review.left.confirm + review.left.complete).toBe(all.pagination.total);
      for (const level of ['critical', 'lots', 'confirm', 'complete']) expect((await list(`?level=${level}`)).pagination.total).toBe(review.left[level]);
      expect((await list('?problem=error')).data.map((r) => r.lot)).toEqual(['Mz K - Lote 7']);
      expect((await list('?q=dario')).data.map((r) => r.lot)).toEqual(['Mz K - Lote 7']);
      expect((await list('?limit=1&page=2')).pagination).toEqual({ page: 2, limit: 1, total: 3, pages: 3 });

      await api('post', project, `/issues/${six.issues[0].id}/resolve`).send({ note: 'Se vende en enero' });
      expect((await list()).data.map((r) => r.lot)).not.toContain('Mz K - Lote 6');
      expect((await list('?marked=1')).data).toEqual([expect.objectContaining({ lot: 'Mz K - Lote 6', issues: [expect.objectContaining({ note: 'Se vende en enero' })] })]);
      expect((await api('get', project, '/rows', await member('vendedor', project))).status).toBe(403);
    });

    it('a fix shows right away, also with several screens asking at once', async () => {
      const project = await activated();
      const { client, contract } = await sale(project, { client: { phone: '' } });
      const ask = () => Promise.all([api('get', project, '/rows'), api('get', project), api('get', project, '/rows?level=critical')]);
      const [rows, state, critical] = await ask();
      expect(rows.body.data.map((r) => r.contractId)).toEqual([String(contract._id)]);
      expect(state.body.data.left.critical).toBe(1);
      expect(critical.body.pagination.total).toBe(1);
      await Client.updateOne({ _id: client._id }, { $set: { phone: '3001234567' } });
      const [fixed, after] = await ask();
      expect(fixed.body.data).toEqual([expect.objectContaining({ phone: '3001234567', level: 'complete', held: false })]);
      expect(after.body.data.left.critical).toBe(0);
      expect((await api('get', project, '?light=1')).body.data).toEqual({ paused: false, active: true, canResume: true });
    });

    it('a dry run keeps nothing', async () => {
      const project = await newProject();
      await upload(project, [row(6, { CEDULA: '', NOMBRE: '' })], '&dryRun=true');
      expect(await ImportIssue.countDocuments({ companyId: project._id })).toBe(0);
    });
  });

  describe('fixes', () => {
    it('merges two buyers with their payments, opt-out and portal access', async () => {
      const project = await activated();
      const keep = await sale(project, { client: { name: 'Nubia Salas', phone: '', email: '' } });
      const drop = await sale(project, { client: { name: 'Nubia Salas', contactConsent: { status: 'baja' } }, quotas: [[1, '2026-10-10', 300000, 300000]] });
      const account = await UserAccount.create({ email: `nubia.${stamp}@importlevels.test`, passwordHash: password, fullName: 'Nubia Salas', status: 'active' });
      const access = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'cliente', clientId: drop.client._id, status: 'active' });

      const res = await api('post', project, '/buyers/merge').send({ keepId: keep.client._id, removeIds: [drop.client._id] });
      expect(res.status).toBe(200);
      expect(res.body.data.contracts).toBe(1);
      expect(await Client.findById(drop.client._id)).toBeNull();
      const kept = await Client.findById(keep.client._id).lean();
      expect(kept).toMatchObject({ phone: drop.client.phone, email: drop.client.email, idNumber: keep.client.idNumber });
      expect((await UserAccount.findById(account._id).lean()).documentoIdentidad).toBe(keep.client.idNumber);
      const buyerToken = generateAccessToken({ accountId: account._id, userId: access._id, tenantId: org.tenantId, role: 'cliente', clientId: keep.client._id });
      expect((await api('get', project, '', buyerToken)).status).toBe(403);
      expect(kept.contactConsent.status).toBe('baja');
      expect(await Contract.countDocuments({ client: keep.client._id })).toBe(2);
      expect(String((await PaymentAttempt.findOne({ contractId: drop.contract._id }).lean()).clientId)).toBe(String(keep.client._id));
      expect(String((await User.findById(access._id).lean()).clientId)).toBe(String(keep.client._id));
      expect(await AuditLog.countDocuments({ companyId: project._id, action: 'MERGE_CLIENTS' })).toBe(1);
    });

    it('never merges nor moves buyers of another project', async () => {
      const [project, other] = [await activated(), await activated()];
      const mine = await sale(project);
      const foreign = await sale(other);
      expect((await api('post', project, '/buyers/merge').send({ keepId: mine.client._id, removeIds: [foreign.client._id] })).status).toBe(404);
      expect((await api('put', project, `/contracts/${mine.contract._id}/buyer`).send({ clientId: foreign.client._id })).status).toBe(404);
      expect((await api('put', project, `/contracts/${foreign.contract._id}/buyer`).send({ clientId: mine.client._id })).status).toBe(404);
      expect((await api('put', project, `/contracts/${foreign.contract._id}/dates`).send({ startDate: '2026-01-01' })).status).toBe(404);
      expect((await api('post', project, '/buyers/merge').send({ keepId: mine.client._id, removeIds: [mine.client._id] })).status).toBe(400);
      expect(await Client.countDocuments({ _id: { $in: [mine.client._id, foreign.client._id] } })).toBe(2);
    });

    it('moves the quotas and the imported payments with the start date', async () => {
      const project = await newProject();
      await upload(project, [row(9, { 'FECHA INICIO CUOTAS': '05-03-35', 'CUOTA INICIAL 1': 500000, 'VALOR TOTAL': 6500000, 'CUOTA #1': 1000000, 'CUOTA #2': 1000000, 'CUOTA #3': 1000000 })]);
      const contract = await Contract.findOne({ companyId: project._id }).lean();
      expect(await problems(project, { contract })).toEqual(['paid_ahead']);
      // One quota moved by hand stays where it is
      await Quota.updateOne({ contract: contract._id, number: 6, type: 'normal' }, { dueDate: day('2026-12-24') });

      const dates = (body) => api('put', project, `/contracts/${contract._id}/dates`).send(body);
      expect((await dates({ startDate: '2025-02-31' })).status).toBe(400);
      expect((await dates({})).status).toBe(400);
      const res = await dates({ startDate: '2025-03-05', contractDate: '2025-02-01' });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ movedQuotas: 5, movedPayments: 4 });
      const quotas = await Quota.find({ contract: contract._id, type: 'normal' }).sort({ number: 1 }).lean();
      expect(quotas.map((q) => bogotaDay(q.dueDate))).toEqual(['2025-03-05', '2025-04-05', '2025-05-05', '2025-06-05', '2025-07-05', '2026-12-24']);
      expect(quotas.map((q) => q.status)).toEqual(['pagado', 'pagado', 'pagado', 'mora', 'mora', 'pendiente']);
      const payments = await PaymentAttempt.find({ contractId: contract._id }).sort({ fechaPago: 1 }).lean();
      expect(payments.map((p) => bogotaDay(p.fechaPago))).toEqual(['2025-02-01', '2025-03-05', '2025-04-05', '2025-05-05']);
      expect(await problems(project, { contract })).toEqual([]);
      expect((await Contract.findById(contract._id).lean()).planHistory.at(-1).kind).toBe('import_correction');
    });

    it('voids a payment once, gives the debt back and keeps it visible', async () => {
      const project = await activated();
      const buyer = await sale(project, { quotas: [[1, '2026-10-10', 300000, 300000], [2, '2027-01-10', 300000]] });
      const payment = await PaymentAttempt.findOne({ contractId: buyer.contract._id });
      const path = (id) => `/api/payments/${id}/void?companyId=${project._id}`;
      const doVoid = (body, token = org.token) => request(app).put(path(payment._id)).set('Authorization', `Bearer ${token}`).send(body);
      expect((await doVoid({ reason: '' })).status).toBe(400);
      expect((await doVoid({ reason: 'Está repetido' }, await member('vendedor', project))).status).toBe(403);

      const results = await Promise.all([doVoid({ reason: 'Está repetido' }), doVoid({ reason: 'Está repetido' })]);
      expect(results.map((r) => r.status).filter((s) => s === 200)).toHaveLength(1);
      const quota = await Quota.findById(buyer.quotas[0]._id).lean();
      expect(quota.amountPaid).toBe(0);
      expect(quota.status).not.toBe('pagado');
      expect(quota.receiptNumber).toBeUndefined();
      const list = await request(app).get(`/api/payments/all?companyId=${project._id}&status=ANULADO`).set('Authorization', `Bearer ${org.token}`);
      expect(list.body.data.payments[0]).toMatchObject({ status: 'ANULADO', voidReason: 'Está repetido' });
      const edit = await request(app).put(`/api/payments/${payment._id}/edit?companyId=${project._id}`).set('Authorization', `Bearer ${org.token}`).send({ amount: 100 });
      expect(edit.status).toBe(400);
    });

    it('a quota with another payment keeps the other one when one is voided', async () => {
      const project = await activated();
      const buyer = await sale(project, { quotas: [[1, '2026-10-10', 300000, 200000]] });
      const [quota] = buyer.quotas;
      const second = await PaymentAttempt.create({
        tenantId: org.tenantId, companyId: project._id, contractId: buyer.contract._id, clientId: buyer.client._id, quotas: [{ quotaId: quota._id, amount: 100000 }], amount: 100000, banco: 'Nequi', paymentMethod: 'Nequi', fechaPago: day('2026-10-20'), status: 'APROBADO', appliedToQuotas: true, receiptNumber: 777,
      });
      await Quota.updateOne({ _id: quota._id }, { amountPaid: 300000, status: 'pagado', receiptNumber: 777 });
      await request(app).put(`/api/payments/${second._id}/void?companyId=${project._id}`).set('Authorization', `Bearer ${org.token}`).send({ reason: 'No entró al banco' });
      const after = await Quota.findById(quota._id).lean();
      expect(after.amountPaid).toBe(200000);
      expect(after.receiptNumber).toBe(quota.receiptNumber);
      expect(after.paymentBank).toBe('Bancolombia');
    });
  });
});

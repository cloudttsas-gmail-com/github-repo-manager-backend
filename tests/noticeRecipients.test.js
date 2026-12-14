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
import StatementDelivery from '../src/models/StatementDelivery.js';
import { exclusionStateOf, setAutoExclusion } from '../src/services/clientNoticeExclusions.service.js';
import { listNoticeRecipients, RECIPIENT_NOTICES } from '../src/services/noticeRecipients.service.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { whatsappService } from '../src/services/whatsapp.service.js';

const stamp = Date.now();
const password = 'Password123!';
const NOTICE = 'cuota_vencida';
const actor = { accountId: new mongoose.Types.ObjectId(), name: 'Ana Admin', email: 'ana@recipients.test', role: 'admin', ip: '10.0.0.1' };

describe('Notice recipients', () => {
  let org;
  let otherCompany;
  let seq = 0;

  const buyer = (noticeExclusions) => Client.create({
    tenantId: org.tenantId, companyId: org.companyId, name: `Comprador ${seq += 1}`, idNumber: `R${seq}${stamp}`, phone: `+57300${String(stamp).slice(-4)}${seq}`,
    ...(noticeExclusions ? { noticeExclusions } : {}),
  });
  const entry = (notice, mode, reason = 'Motivo previo') => ({ notice, mode, reason, by: { name: 'Otro', role: 'admin' }, at: new Date('2026-01-01') });
  const stored = async (client) => (await Client.findById(client._id).lean()).noticeExclusions || [];
  const run = (clientIds, off, reason) => setAutoExclusion({
    tenantId: org.tenantId, companyId: org.companyId, clientIds: clientIds.map((c) => String(c._id)), notice: NOTICE, off, reason, actor,
  });

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner recipients', fullName: 'Owner recipients', email: `owner.${stamp}@recipients.test`, password, confirmPassword: password,
      tenantName: `Tenant recipients ${stamp}`, companyName: `Company recipients ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId) };
    otherCompany = await Company.create({ tenantId: org.tenantId, name: `Otro proyecto ${stamp}`, slug: `otro-rec-${stamp}` });
  });

  afterAll(async () => {
    const tenantIds = [org?.tenantId].filter(Boolean);
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Lot.deleteMany({ tenantId: { $in: tenantIds } });
    await StatementDelivery.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /recipients\.test$/ });
  });

  describe('exclusionStateOf', () => {
    it('reads the state of a notice and lets «all» win', () => {
      expect(exclusionStateOf({}, NOTICE)).toBe('none');
      expect(exclusionStateOf({ noticeExclusions: [] }, NOTICE)).toBe('none');
      expect(exclusionStateOf({ noticeExclusions: [entry(NOTICE, 'auto')] }, NOTICE)).toBe('auto');
      expect(exclusionStateOf({ noticeExclusions: [entry(NOTICE, 'manual')] }, NOTICE)).toBe('manual');
      expect(exclusionStateOf({ noticeExclusions: [entry(NOTICE, 'both')] }, NOTICE)).toBe('both');
      expect(exclusionStateOf({ noticeExclusions: [entry('plan_pagos', 'both')] }, NOTICE)).toBe('none');
      expect(exclusionStateOf({ noticeExclusions: [entry(NOTICE, 'auto'), entry('all', 'manual')] }, NOTICE)).toBe('all');
    });

    it('follows the switch of the holiday reminder', () => {
      expect(exclusionStateOf({ noticeExclusions: [entry('cuota_por_vencer', 'auto')] }, 'cuota_por_vencer_festivo')).toBe('auto');
    });
  });

  describe('setAutoExclusion', () => {
    it('toggles only the automatic part', async () => {
      const none = await buyer();
      const manual = await buyer([entry(NOTICE, 'manual', 'Pidió no recibir manuales')]);
      const auto = await buyer([entry(NOTICE, 'auto')]);
      const both = await buyer([entry(NOTICE, 'both', 'Ambos')]);

      const off = await run([none, manual, auto, both], true, '  Cobra por otro canal  ');
      expect(off).toEqual({ changed: 2, locked: [] });
      let [e] = await stored(none);
      expect(e).toMatchObject({ notice: NOTICE, mode: 'auto', reason: 'Cobra por otro canal' });
      expect(e.by).toMatchObject({ name: 'Ana Admin', email: 'ana@recipients.test', role: 'admin', ip: '10.0.0.1' });
      expect(String(e.by.accountId)).toBe(String(actor.accountId));
      expect(e.at).toBeInstanceOf(Date);
      [e] = await stored(manual);
      expect(e).toMatchObject({ notice: NOTICE, mode: 'both', reason: 'Cobra por otro canal' });
      expect(await stored(auto)).toHaveLength(1);
      expect((await stored(both))[0]).toMatchObject({ mode: 'both', reason: 'Ambos' });

      const on = await run([none, manual, auto, both], false);
      expect(on).toEqual({ changed: 4, locked: [] });
      expect(await stored(none)).toEqual([]);
      expect(await stored(auto)).toEqual([]);
      const back = await stored(manual);
      expect(back).toHaveLength(1);
      expect(back[0]).toMatchObject({ notice: NOTICE, mode: 'manual', reason: 'Cobra por otro canal' });
      const fromBoth = await stored(both);
      expect(fromBoth).toHaveLength(1);
      expect(fromBoth[0]).toMatchObject({ notice: NOTICE, mode: 'manual', reason: 'Ambos' });
      expect(fromBoth[0].by).toMatchObject({ name: 'Ana Admin', ip: '10.0.0.1' });
    });

    it('leaves the exclusions of other notices untouched', async () => {
      const c = await buyer([entry('plan_pagos', 'manual')]);
      await run([c], true, 'Motivo');
      const list = await stored(c);
      expect(list.map((e) => `${e.notice}:${e.mode}`).sort()).toEqual([`${NOTICE}:auto`, 'plan_pagos:manual']);
    });

    it('requires a reason to turn off', async () => {
      const c = await buyer();
      await expect(run([c], true, '   ')).rejects.toMatchObject({ statusCode: 400 });
      await expect(run([c], true)).rejects.toMatchObject({ statusCode: 400 });
      expect(await stored(c)).toEqual([]);
      await expect(run([c], false)).resolves.toEqual({ changed: 0, locked: [] });
    });

    it('refuses clients excluded from all', async () => {
      const c = await buyer([entry('all', 'manual', 'Fuera de todo')]);
      const free = await buyer();
      const res = await run([c, free], true, 'Motivo');
      expect(res).toEqual({ changed: 1, locked: [String(c._id)] });
      const list = await stored(c);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ notice: 'all', mode: 'manual', reason: 'Fuera de todo' });
      expect((await run([c], false)).locked).toEqual([String(c._id)]);
    });

    it('validates the notice, the ids and the size', async () => {
      const c = await buyer();
      const base = { tenantId: org.tenantId, companyId: org.companyId, clientIds: [String(c._id)], off: true, reason: 'Motivo', actor };
      await expect(setAutoExclusion({ ...base, notice: 'estado_cuenta' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(setAutoExclusion({ ...base, notice: 'all' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(setAutoExclusion({ ...base, notice: 'nope' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(setAutoExclusion({ ...base, notice: NOTICE, clientIds: [] })).rejects.toMatchObject({ statusCode: 400 });
      await expect(setAutoExclusion({ ...base, notice: NOTICE, clientIds: ['not-an-id'] })).rejects.toMatchObject({ statusCode: 400 });
      const many = Array.from({ length: 1001 }, () => String(new mongoose.Types.ObjectId()));
      await expect(setAutoExclusion({ ...base, notice: NOTICE, clientIds: many })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('ignores buyers outside the project and counts a repeated id once', async () => {
      const c = await buyer();
      const stranger = await Client.create({ tenantId: org.tenantId, companyId: otherCompany._id, name: 'Ajeno', idNumber: `X${stamp}`, phone: '+573001112233' });
      const res = await setAutoExclusion({
        tenantId: org.tenantId, companyId: org.companyId, clientIds: [String(c._id), String(c._id), String(stranger._id)], notice: NOTICE, off: true, reason: 'Motivo', actor,
      });
      expect(res).toEqual({ changed: 1, locked: [] });
      expect(await stored(c)).toHaveLength(1);
      expect(await stored(stranger)).toEqual([]);
    });
  });

  describe('listNoticeRecipients', () => {
    // Tuesday 17 Nov 2026, 10:00 in Bogotá: no holiday nearby (16 Nov is the last one)
    const now = new Date('2026-11-17T15:00:00Z');
    const day = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
    let project;
    let phoneSeq = 0;

    // Each test gets its own project, so contracts of other tests never show up
    const newProject = async (extra = {}) => {
      project = await Company.create({ tenantId: org.tenantId, name: `Destinatarios ${stamp} ${seq += 1}`, slug: `dest-${stamp}-${seq}`, ...extra });
      return project;
    };
    const person = (name, extra = {}) => Client.create({
      tenantId: org.tenantId, companyId: project._id, name, idNumber: `D${stamp}${seq += 1}`,
      phone: `31${String(stamp).slice(-6)}${String(phoneSeq += 1).padStart(2, '0')}`, ...extra,
    });
    const sale = async (client, lotNumber, quotas = [], extra = {}) => {
      const lot = await Lot.create({ tenantId: org.tenantId, companyId: project._id, lotNumber, manzana: 'A' });
      const contract = await Contract.create({ tenantId: org.tenantId, companyId: project._id, client: client._id, lot: lot._id, totalValue: 1000000, ...extra });
      const created = await Promise.all(quotas.map(([number, due, value = 300000, more = {}]) => Quota.create({
        tenantId: org.tenantId, companyId: project._id, contract: contract._id, number, type: 'normal', value, status: 'pendiente', dueDate: day(due), ...more,
      })));
      return { contract, quotas: created };
    };
    const list = (notice, filters = {}) => listNoticeRecipients(project, notice, filters, now);

    it('lists contracts whose next quota is due within the days filter', async () => {
      await newProject();
      const soon = await person('Ana Pronto');
      const { contract, quotas } = await sale(soon, '1', [[3, '2026-11-01', 300000, { status: 'pagado', amountPaid: 300000 }], [4, '2026-11-20', 300000, { amountPaid: 100000 }], [5, '2026-12-20']]);
      const later = await person('Beto Lejos');
      await sale(later, '2', [[4, '2026-12-01']]);
      const late = await person('Ciro Tarde');
      await sale(late, '3', [[2, '2026-11-03'], [3, '2026-11-19']]);

      const res = await list('cuota_por_vencer', { days: 5 });
      expect(res).toMatchObject({ notice: 'cuota_por_vencer', kind: 'dated', page: 1, pages: 1 });
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]).toMatchObject({
        clientId: String(soon._id), contractId: String(contract._id), name: 'Ana Pronto', daysOverdue: null,
        quota: { id: String(quotas[1]._id), number: 4, amount: 200000 }, auto: 'on', manual: { eligible: true, reason: null }, lastChange: null,
      });
      expect(res.rows[0].phone).toMatch(/^\+573/);
      expect(res.rows[0].property).toContain('1');
      expect(res.summary).toEqual({ buyers: 1, contracts: 1, autoOff: 0, optedOut: 0 });

      expect((await list('cuota_por_vencer', { days: 2 })).rows).toHaveLength(0);
      // Without days, the project's reminder setting (3 by default)
      expect((await list('cuota_por_vencer')).rows).toHaveLength(1);
    });

    it('ignores overdue quotas older than the planner lookback, as the planner does', async () => {
      await newProject();
      const old = await person('Luis Antigua');
      const { quotas } = await sale(old, '1', [[1, '2026-09-18'], [2, '2026-11-20']]);
      const recent = await person('Mario Reciente');
      await sale(recent, '2', [[1, '2026-11-06'], [2, '2026-11-20']]);

      const res = await list('cuota_por_vencer', { days: 5 });
      expect(res.rows.map((r) => r.name)).toEqual(['Luis Antigua']);
      expect(res.rows[0].quota.id).toBe(String(quotas[1]._id));
    });

    it('lists a contract between overdue steps under cuota_por_vencer, as the planner picks it', async () => {
      await newProject();
      // 25 days late: past the window of step 15 and before step 30, the planner sends the upcoming reminder
      const gap = await person('Quique Entre Pasos');
      const { quotas } = await sale(gap, '1', [[1, '2026-10-23'], [2, '2026-11-20']]);
      // 11 days late: inside the window of step 8, the planner sends cuota_vencida instead
      const onStep = await person('Rita En Paso');
      await sale(onStep, '2', [[1, '2026-11-06'], [2, '2026-11-20']]);

      const res = await list('cuota_por_vencer', { days: 5 });
      expect(res.rows.map((r) => r.name)).toEqual(['Quique Entre Pasos']);
      expect(res.rows[0]).toMatchObject({ quota: { id: String(quotas[1]._id) }, daysOverdue: 25 });
      expect((await list('cuota_por_vencer', { days: 2 })).rows).toHaveLength(0);
      // Both still appear under cuota_vencida, for a manual send
      expect((await list('cuota_vencida')).rows.map((r) => r.name).sort()).toEqual(['Quique Entre Pasos', 'Rita En Paso']);
    });

    it('skips a quota due today or in grace to find the next one in the window', async () => {
      await newProject();
      const today = await person('Nora Hoy');
      const t = await sale(today, '1', [[1, '2026-11-17'], [2, '2026-11-20']]);
      // Due Sunday 15 Nov; Monday 16 is a holiday, so it is still in grace on Tuesday 17
      const grace = await person('Olga Gracia');
      const g = await sale(grace, '2', [[1, '2026-11-15'], [2, '2026-11-19']]);

      const res = await list('cuota_por_vencer', { days: 5 });
      const byName = Object.fromEntries(res.rows.map((r) => [r.name, r]));
      expect(Object.keys(byName).sort()).toEqual(['Nora Hoy', 'Olga Gracia']);
      expect(byName['Nora Hoy'].quota.id).toBe(String(t.quotas[1]._id));
      expect(byName['Olga Gracia'].quota.id).toBe(String(g.quotas[1]._id));
    });

    it('lists overdue contracts by mora range with the oldest quota', async () => {
      await newProject();
      const late = await person('Dora Mora');
      const { quotas } = await sale(late, '1', [[5, '2026-11-10', 250000], [4, '2026-11-03', 300000, { amountPaid: 50000 }], [6, '2026-12-10']]);
      const upToDate = await person('Eva Dia');
      await sale(upToDate, '2', [[4, '2026-11-20']]);

      const res = await list('cuota_vencida');
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]).toMatchObject({ name: 'Dora Mora', daysOverdue: 14, quota: { id: String(quotas[1]._id), number: 4, amount: 250000 } });
      expect((await list('cuota_vencida', { mora: 'all' })).rows).toHaveLength(1);
      expect((await list('cuota_vencida', { mora: 'MORA_1_30' })).rows).toHaveLength(1);
      expect((await list('cuota_vencida', { mora: 'MORA_31_60' })).rows).toHaveLength(0);
      expect((await list('cuota_vencida', { mora: '31_60' })).rows).toHaveLength(0);
    });

    it('one row per contract, summary counts buyers', async () => {
      await newProject();
      const owner = await person('Fabio Dos Lotes');
      await sale(owner, '7', [[1, '2026-11-03']]);
      await sale(owner, '8', [[1, '2026-11-10']]);
      await sale(owner, '9', [[1, '2026-11-03']], { status: 'cancelado' });

      const res = await list('cuota_vencida');
      expect(res.rows).toHaveLength(2);
      expect(res.rows.map((r) => r.daysOverdue)).toEqual([14, 7]);
      expect(res.summary).toEqual({ buyers: 1, contracts: 2, autoOff: 0, optedOut: 0 });

      // Pagination slices after filtering; the summary still counts every row
      const first = await list('cuota_vencida', { pageSize: 1 });
      expect(first.rows).toHaveLength(1);
      expect(first).toMatchObject({ page: 1, pages: 2, summary: { contracts: 2 } });
      const second = await list('cuota_vencida', { pageSize: 1, page: 2 });
      expect(second.rows[0].contractId).not.toBe(first.rows[0].contractId);
    });

    it('marks opted-out, all-excluded and manual-excluded buyers', async () => {
      await newProject();
      const quotas = [[1, '2026-11-03']];
      const optedOut = await person('A Baja', { contactConsent: { status: 'baja' } });
      const all = await person('B Todo', { noticeExclusions: [entry('all', 'manual', 'Fuera de todo')] });
      const manual = await person('C Manual', { noticeExclusions: [entry(NOTICE, 'manual', 'Solo automático')] });
      const autoOff = await person('D Auto', { noticeExclusions: [entry(NOTICE, 'auto', 'Acuerdo de pago')] });
      const both = await person('E Ambos', { noticeExclusions: [entry(NOTICE, 'both')] });
      const noPhone = await person('F Sin Celular', { phone: '6011234567' });
      const free = await person('G Libre', { noticeExclusions: [entry('plan_pagos', 'both')] });
      for (const [i, c] of [optedOut, all, manual, autoOff, both, noPhone, free].entries()) await sale(c, i === 6 ? 'ZZ9' : `L${i}`, quotas);

      const res = await list(NOTICE);
      const byName = Object.fromEntries(res.rows.map((r) => [r.name, r]));
      expect(byName['A Baja']).toMatchObject({ auto: 'opted_out', manual: { eligible: false, reason: 'opted_out' } });
      expect(byName['B Todo']).toMatchObject({ auto: 'locked_all', manual: { eligible: false, reason: 'manual_excluded' } });
      expect(byName['B Todo'].lastChange).toMatchObject({ mode: 'all', reason: 'Fuera de todo', by: { name: 'Otro', role: 'admin' } });
      expect(byName['C Manual']).toMatchObject({ auto: 'on', manual: { eligible: false, reason: 'manual_excluded' } });
      expect(byName['D Auto']).toMatchObject({ auto: 'off', manual: { eligible: true, reason: null } });
      expect(byName['D Auto'].lastChange).toEqual({ mode: 'auto', reason: 'Acuerdo de pago', by: { name: 'Otro', role: 'admin', email: undefined }, at: new Date('2026-01-01') });
      expect(byName['E Ambos']).toMatchObject({ auto: 'off', manual: { eligible: false, reason: 'manual_excluded' } });
      expect(byName['F Sin Celular']).toMatchObject({ auto: 'on', phone: null, manual: { eligible: false, reason: 'no_phone' } });
      expect(byName['G Libre']).toMatchObject({ auto: 'on', manual: { eligible: true, reason: null }, lastChange: null });
      expect(res.summary).toEqual({ buyers: 7, contracts: 7, autoOff: 2, optedOut: 1 });

      // A notice turned off in the project shows every row as «Apagado en el proyecto»
      await Company.updateOne({ _id: project._id }, {
        $set: { disabledNotices: [NOTICE], [`noticeSwitchChanges.${NOTICE}`]: { enabled: false, reason: 'Pausa', by: { name: 'Laura', role: 'cartera', email: 'l@x.test', ip: '1.1.1.1' }, at: now } },
      });
      project = await Company.findById(project._id).lean();
      const off = await list(NOTICE);
      expect(off.project).toEqual({ enabled: false, change: { enabled: false, reason: 'Pausa', by: { name: 'Laura', role: 'cartera', email: 'l@x.test' }, at: now } });
      expect(off.rows.every((r) => r.auto === 'project_off')).toBe(true);

      // Search by name, document or lot, ignoring case
      expect((await list(NOTICE, { search: 'g libre' })).rows.map((r) => r.name)).toEqual(['G Libre']);
      expect((await list(NOTICE, { search: manual.idNumber.toLowerCase() })).rows.map((r) => r.name)).toEqual(['C Manual']);
      expect((await list(NOTICE, { search: 'zz9' })).rows.map((r) => r.name)).toEqual(['G Libre']);
    });

    it('event notices list every active contract and estado_cuenta has no auto column', async () => {
      await newProject();
      const late = await person('Hugo Mora');
      const lateSale = await sale(late, '1', [[1, '2026-11-03']]);
      const upToDate = await person('Iris Dia');
      const okSale = await sale(upToDate, '2', [[1, '2026-12-20']]);
      const paid = await person('Juan Pagado');
      await sale(paid, '3', []);
      const gone = await person('Kike Desistio');
      await sale(gone, '4', [[1, '2026-11-03']], { status: 'desistido' });

      expect(RECIPIENT_NOTICES.event).toContain('bienvenida');
      const welcome = await list('bienvenida');
      expect(welcome.kind).toBe('event');
      expect(welcome.rows.map((r) => r.name)).toEqual(['Hugo Mora', 'Iris Dia', 'Juan Pagado']);
      expect(welcome.rows.every((r) => r.auto === 'on')).toBe(true);
      expect(welcome.rows[0].manual).toEqual({ eligible: false, reason: null });

      // A WhatsApp statement in the last 24 hours marks the contract as sent today; a failed one does not
      await StatementDelivery.create({ tenantId: org.tenantId, companyId: project._id, clientId: late._id, contractId: lateSale.contract._id, channel: 'whatsapp', source: 'panel', status: 'sent', createdAt: new Date(now.getTime() - 3600000) });
      await StatementDelivery.create({ tenantId: org.tenantId, companyId: project._id, clientId: upToDate._id, contractId: okSale.contract._id, channel: 'whatsapp', source: 'panel', status: 'failed', createdAt: new Date(now.getTime() - 3600000) });
      const ignored = await person('Pia Apagado');
      const offSale = await sale(ignored, '5', [[1, '2026-12-20']]);
      await StatementDelivery.create({ tenantId: org.tenantId, companyId: project._id, clientId: ignored._id, contractId: offSale.contract._id, channel: 'whatsapp', source: 'panel', status: 'disabled', createdAt: new Date(now.getTime() - 3600000) });
      const statement = await list('estado_cuenta');
      expect(statement.kind).toBe('dated');
      expect(statement.rows).toHaveLength(4);
      expect(statement.rows.every((r) => r.auto === null)).toBe(true);
      const byName = Object.fromEntries(statement.rows.map((r) => [r.name, r]));
      expect(byName['Hugo Mora'].manual).toMatchObject({ eligible: false, reason: 'sent_today' });
      expect(byName['Iris Dia'].manual).toMatchObject({ eligible: true, reason: null });
      // Notifications off in the environment: nothing left Operix
      expect(byName['Pia Apagado'].manual).toEqual({ eligible: true, reason: null });
      expect(byName['Hugo Mora']).toMatchObject({ daysOverdue: 14, quota: { number: 1 } });
      expect(byName['Juan Pagado'].quota).toBeNull();
    });

    it('shows an exclusion from all notices as mode all', async () => {
      await newProject();
      const all = await person('Sara Todo', { noticeExclusions: [entry('all', 'both', 'No contactar'), entry(NOTICE, 'auto')] });
      await sale(all, '1', [[1, '2026-11-03']]);
      for (const notice of [NOTICE, 'estado_cuenta']) {
        const [row] = (await list(notice)).rows;
        expect(row.lastChange).toMatchObject({ mode: 'all', reason: 'No contactar' });
      }
    });

    it('honours the mode of an exclusion from all notices', async () => {
      await newProject();
      const quotas = [[1, '2026-11-03']];
      const allManual = await person('A Todo Manual', { noticeExclusions: [entry('all', 'manual', 'Solo lo automático')] });
      const allAuto = await person('B Todo Auto', { noticeExclusions: [entry('all', 'auto', 'Solo a mano')] });
      const allAutoOwnManual = await person('C Todo Auto Propio', { noticeExclusions: [entry('all', 'auto'), entry(NOTICE, 'manual')] });
      const allBoth = await person('D Todo Ambos', { noticeExclusions: [entry('all', 'both')] });
      const free = await person('E Libre');
      const autoOff = await person('F Auto', { noticeExclusions: [entry(NOTICE, 'auto')] });
      for (const [i, c] of [allManual, allAuto, allAutoOwnManual, allBoth, free, autoOff].entries()) await sale(c, `M${i}`, quotas);

      const byName = Object.fromEntries((await list(NOTICE)).rows.map((r) => [r.name, r]));
      // The switch stays locked (changed from the buyer's page), but the automatic still goes out with mode manual
      expect(byName['A Todo Manual']).toMatchObject({ auto: 'locked_all', autoActive: true, manual: { eligible: false, reason: 'manual_excluded' } });
      expect(byName['B Todo Auto']).toMatchObject({ auto: 'locked_all', autoActive: false, manual: { eligible: true, reason: null } });
      expect(byName['C Todo Auto Propio']).toMatchObject({ auto: 'locked_all', autoActive: false, manual: { eligible: false, reason: 'manual_excluded' } });
      expect(byName['D Todo Ambos']).toMatchObject({ auto: 'locked_all', autoActive: false, manual: { eligible: false, reason: 'manual_excluded' } });
      expect(byName['E Libre']).toMatchObject({ auto: 'on', autoActive: true });
      expect(byName['F Auto']).toMatchObject({ auto: 'off', autoActive: false });

      // Statements: only the manual part of the exclusion from all blocks the send
      const statement = Object.fromEntries((await list('estado_cuenta')).rows.map((r) => [r.name, r]));
      expect(statement['A Todo Manual'].manual).toMatchObject({ eligible: false, reason: 'manual_excluded' });
      expect(statement['B Todo Auto'].manual).toEqual({ eligible: true, reason: null });
      expect(statement['B Todo Auto'].autoActive).toBeNull();

      // A notice off in the project sends nothing on its own
      await Company.updateOne({ _id: project._id }, { $set: { disabledNotices: [NOTICE, 'estado_cuenta'] } });
      project = await Company.findById(project._id).lean();
      expect((await list(NOTICE)).rows.every((r) => r.autoActive === false)).toBe(true);
      // Statements off in the project can still be sent by hand (the batch asks to force it)
      const off = Object.fromEntries((await list('estado_cuenta')).rows.map((r) => [r.name, r]));
      expect(off['E Libre'].manual).toEqual({ eligible: true, reason: null });
    });

    it('refuses an unknown notice', async () => {
      await newProject();
      await expect(list('aviso_comision')).rejects.toMatchObject({ statusCode: 400 });
      await expect(list('nope')).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('routes', () => {
    const sent = [];
    const original = {};
    let project;
    let tokens;
    let own;
    let foreign;
    let sellerUser;

    const member = async (role, tag) => {
      const account = await UserAccount.create({ email: `${tag}.${stamp}@recipients.test`, passwordHash: password, fullName: `Miembro ${tag}`, status: 'active' });
      const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role, status: 'active' });
      // The buyer's portal account has no company membership
      if (role !== 'cliente') await UserCompany.create({ userId: user._id, companyId: project._id, tenantId: org.tenantId, role });
      const token = generateAccessToken({ accountId: account._id, userId: user._id, tenantId: org.tenantId, role, companies: [String(project._id)] });
      return { token, user };
    };
    const call = (method, url, token, body) => {
      const req = request(app)[method](`${url}${method === 'get' ? `${url.includes('?') ? '&' : '?'}companyId=${project._id}` : ''}`).set('Authorization', `Bearer ${token}`);
      return method === 'get' ? req : req.send({ companyId: String(project._id), ...body });
    };
    const overdueSale = async (name, extra = {}) => {
      const client = await Client.create({ tenantId: org.tenantId, companyId: project._id, name, idNumber: `T${stamp}${seq += 1}`, phone: `3109${String(stamp).slice(-4)}${seq}` });
      const lot = await Lot.create({ tenantId: org.tenantId, companyId: project._id, lotNumber: String(seq), manzana: 'T' });
      const contract = await Contract.create({ tenantId: org.tenantId, companyId: project._id, client: client._id, lot: lot._id, totalValue: 1000000, ...extra });
      await Quota.create({ tenantId: org.tenantId, companyId: project._id, contract: contract._id, number: 1, type: 'normal', value: 300000, status: 'pendiente', dueDate: new Date(Date.now() - 10 * 86400000) });
      return { client, contract };
    };

    beforeAll(async () => {
      original.sendTemplateMessage = whatsappService.sendTemplateMessage;
      original.getTemplates = whatsappService.getTemplates;
      original.notifications = process.env.ENABLE_NOTIFICATIONS;
      original.allowed = process.env.WHATSAPP_ALLOWED_RECIPIENTS;
      process.env.ENABLE_NOTIFICATIONS = 'true';
      delete process.env.WHATSAPP_ALLOWED_RECIPIENTS;
      whatsappService.getTemplates = async () => [];
      whatsappService.sendTemplateMessage = async (account, to, name) => {
        sent.push({ to, name });
        return { messages: [{ id: `wamid.r${sent.length}.${stamp}` }] };
      };
      project = await Company.create({
        tenantId: org.tenantId, name: `Rutas ${stamp}`, slug: `rutas-${stamp}`,
        integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: 'token', whatsappPhoneId: `rphone${stamp}` },
      });
      const buyerRole = await member('cliente', 'buyer');
      const cartera = await member('jefe_cartera', 'cartera');
      const seller = await member('vendedor', 'seller');
      sellerUser = seller.user;
      tokens = { buyer: buyerRole.token, cartera: cartera.token, seller: seller.token };
      own = await overdueSale('Propio del vendedor', { sellerId: seller.user._id });
      foreign = await overdueSale('Ajeno al vendedor');
    });

    afterAll(() => {
      whatsappService.sendTemplateMessage = original.sendTemplateMessage;
      whatsappService.getTemplates = original.getTemplates;
      if (original.notifications === undefined) delete process.env.ENABLE_NOTIFICATIONS; else process.env.ENABLE_NOTIFICATIONS = original.notifications;
      if (original.allowed === undefined) delete process.env.WHATSAPP_ALLOWED_RECIPIENTS; else process.env.WHATSAPP_ALLOWED_RECIPIENTS = original.allowed;
    });

    const four = (client, contract) => [
      ['get', `/api/whatsapp/recipients/${NOTICE}`],
      ['put', `/api/whatsapp/recipients/${NOTICE}/auto`, { clientIds: [String(client._id)], off: true, reason: 'Acuerdo especial' }],
      ['post', `/api/whatsapp/recipients/${NOTICE}/send`, { contractIds: [String(contract._id)] }],
      ['get', `/api/whatsapp/client-exclusions/${client._id}/history`],
    ];

    it('refuses a buyer on the four routes', async () => {
      for (const [method, url, body] of four(own.client, own.contract)) {
        const res = await call(method, url, tokens.buyer, body);
        expect([method, url, res.status]).toEqual([method, url, 403]);
      }
    });

    it('answers 200 to someone who follows up, and the history shows who, from where', async () => {
      const [list, auto, send, history] = await Promise.all([]).then(async () => {
        const out = [];
        for (const [method, url, body] of four(foreign.client, foreign.contract)) out.push(await call(method, url, tokens.cartera, body));
        return out;
      });
      expect(list.status).toBe(200);
      expect(list.body.data.rows.map((r) => r.name)).toEqual(expect.arrayContaining(['Propio del vendedor', 'Ajeno al vendedor']));
      expect(auto.status).toBe(200);
      expect(auto.body.data).toMatchObject({ changed: 1 });
      expect(send.status).toBe(200);
      expect(send.body.data.rows).toHaveLength(1);
      expect(history.status).toBe(200);
      // The batch send that followed also names the buyer
      expect(history.body.data.map((e) => e.action)).toEqual(['WHATSAPP_NOTICE_BATCH', 'WHATSAPP_CLIENT_AUTO_OFF']);
      const off = history.body.data[1];
      expect(off).toMatchObject({ action: 'WHATSAPP_CLIENT_AUTO_OFF', role: 'jefe_cartera' });
      expect(off.ip).toBeTruthy();
      expect(off.userEmail).toBe(`cartera.${stamp}@recipients.test`);
      expect(off.details).toMatchObject({ notice: NOTICE, off: true, reason: 'Acuerdo especial' });
      const audit = await AuditLog.findOne({ tenantId: org.tenantId, action: 'WHATSAPP_NOTICE_BATCH' }).lean();
      expect(audit).toBeTruthy();
      expect(audit.details.project).toBe(project.name);
    });

    it('turns the automatic send back on and records it', async () => {
      const res = await call('put', `/api/whatsapp/recipients/${NOTICE}/auto`, tokens.cartera, { clientIds: [String(foreign.client._id)], off: false });
      expect(res.status).toBe(200);
      const history = await call('get', `/api/whatsapp/client-exclusions/${foreign.client._id}/history`, tokens.cartera);
      expect(history.body.data[0].action).toBe('WHATSAPP_CLIENT_AUTO_ON');
    });

    it('rejects a wrong buyer id and a buyer of another project in the history', async () => {
      expect((await call('get', '/api/whatsapp/client-exclusions/nope/history', tokens.cartera)).status).toBe(400);
      const otherClient = await Client.create({ tenantId: org.tenantId, companyId: otherCompany._id, name: 'De otro proyecto', idNumber: `O${stamp}`, phone: '3101112233' });
      expect((await call('get', `/api/whatsapp/client-exclusions/${otherClient._id}/history`, tokens.cartera)).status).toBe(404);
    });

    it('shows a manual batch send in the history of every buyer it included', async () => {
      const res = await call('post', `/api/whatsapp/recipients/${NOTICE}/send`, tokens.cartera, {
        contractIds: [String(foreign.contract._id)], uncheckedContractIds: [String(own.contract._id)],
      });
      expect(res.status).toBe(200);
      const history = await call('get', `/api/whatsapp/client-exclusions/${foreign.client._id}/history`, tokens.cartera);
      const batch = history.body.data.find((e) => e.action === 'WHATSAPP_NOTICE_BATCH');
      expect(batch).toBeTruthy();
      expect(batch.details).toMatchObject({
        notice: NOTICE,
        included: 1,
        unchecked: 1,
        clientIds: [String(foreign.client._id)],
        uncheckedContractIds: [String(own.contract._id)],
        results: [{ contractId: String(foreign.contract._id), result: expect.any(String) }],
      });
    });

    it('asks to force the send when the notice is off in the project', async () => {
      await Company.findByIdAndUpdate(project._id, {
        $addToSet: { disabledNotices: NOTICE },
        $set: { [`noticeSwitchChanges.${NOTICE}`]: { enabled: false, reason: 'Acuerdo con la junta', by: { name: 'Pedro', role: 'admin' }, at: new Date() } },
      });
      const res = await call('post', `/api/whatsapp/recipients/${NOTICE}/send`, tokens.cartera, { contractIds: [String(own.contract._id)] });
      expect(res.status).toBe(409);
      expect(res.body.data.project.change).toMatchObject({ reason: 'Acuerdo con la junta' });
      await Company.findByIdAndUpdate(project._id, { $pull: { disabledNotices: NOTICE } });
    });

    it('limits a seller to the buyers and contracts they sold', async () => {
      const list = await call('get', `/api/whatsapp/recipients/${NOTICE}`, tokens.seller);
      expect(list.status).toBe(200);
      expect(list.body.data.rows.map((r) => r.name)).toEqual(['Propio del vendedor']);

      const auto = await call('put', `/api/whatsapp/recipients/${NOTICE}/auto`, tokens.seller, { clientIds: [String(own.client._id), String(foreign.client._id)], off: true, reason: 'Pidió pausa' });
      expect(auto.status).toBe(200);
      expect(auto.body.data.changed).toBe(1);
      expect((await Client.findById(foreign.client._id).lean()).noticeExclusions || []).toHaveLength(0);

      const send = await call('post', `/api/whatsapp/recipients/${NOTICE}/send`, tokens.seller, { contractIds: [String(foreign.contract._id)] });
      expect(send.status).toBe(200);
      expect(send.body.data.rows).toEqual([{ contractId: String(foreign.contract._id), result: 'skipped', reason: 'not_listed' }]);

      expect((await call('get', `/api/whatsapp/client-exclusions/${foreign.client._id}/history`, tokens.seller)).status).toBe(404);
      expect((await call('get', `/api/whatsapp/client-exclusions/${own.client._id}/history`, tokens.seller)).status).toBe(200);
    });

    it('limits a seller to buyers of contracts they sold, even buyers they created on another sale', async () => {
      // Created by the seller, but the only contract is sold by someone else: not in the seller's list
      const created = await overdueSale('Creado por el vendedor');
      await Client.updateOne({ _id: created.client._id }, { createdBy: sellerUser._id });
      const list = await call('get', `/api/whatsapp/recipients/${NOTICE}`, tokens.seller);
      expect(list.body.data.rows.map((r) => r.name)).not.toContain('Creado por el vendedor');

      const auto = await call('put', `/api/whatsapp/recipients/${NOTICE}/auto`, tokens.seller, { clientIds: [String(created.client._id)], off: true, reason: 'Pidió pausa' });
      // Nobody of the seller's left in the request
      expect(auto.status).toBe(400);
      expect((await Client.findById(created.client._id).lean()).noticeExclusions || []).toHaveLength(0);
      expect((await call('get', `/api/whatsapp/client-exclusions/${created.client._id}/history`, tokens.seller)).status).toBe(404);
    });
  });
});

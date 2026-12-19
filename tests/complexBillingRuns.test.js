import {
  describe, it, expect, beforeAll, afterAll, afterEach, jest,
} from '@jest/globals';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import PropertyUnit from '../src/models/PropertyUnit.js';
import UnitResident from '../src/models/UnitResident.js';
import ChargeConcept from '../src/models/ChargeConcept.js';
import Charge from '../src/models/Charge.js';
import BillingRun from '../src/models/BillingRun.js';
import AuditLog from '../src/models/AuditLog.js';
import IdempotencyKey from '../src/models/IdempotencyKey.js';
import UserCompany from '../src/models/UserCompany.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import {
  draftRun, issueRun, voidCharge, createManualCharge, draftDueRuns, STALE_DRAFT,
} from '../src/services/complex/billingRuns.service.js';
import { importUnits } from '../src/services/complex/unitImport.service.js';
import { inTransaction } from '../src/services/complex/residents.service.js';

const PAY_FIRST = 'Primero reversa el pago';

describe('Complex billing runs and charges', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];

  const makeAdmin = async (tenant, key) => {
    const account = await UserAccount.create({ email: `${key}.${stamp}@cbr.test`, passwordHash: 'Password123!', fullName: `Admin ${key}` });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role: 'tenant_admin' });
    return {
      header: { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role: 'tenant_admin' })}` },
      accountId: account._id,
    };
  };
  const q = (company = ctx.company) => `companyId=${company._id}`;
  const post = (path, body, as = ctx.admin, company = ctx.company) => request(app).post(`/api/complex${path}?${q(company)}`).set(as).send(body);
  const put = (path, body) => request(app).put(`/api/complex${path}?${q()}`).set(ctx.admin).send(body);
  const get = (path, query = '', as = ctx.admin, company = ctx.company) => request(app).get(`/api/complex${path}?${q(company)}${query}`).set(as);
  const scope = () => ({ tenantId: ctx.tenant._id, companyId: ctx.company._id, accountId: ctx.accountId });
  const base = () => ({ tenantId: ctx.tenant._id, companyId: ctx.company._id });
  const noon = (ymd) => new Date(`${ymd}T12:00:00-05:00`).toISOString();
  const administration = (fields = {}) => ChargeConcept.create({
    ...base(),
    name: 'Administración',
    kind: 'ordinary',
    rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 1000000 }],
    startsOn: '2027-01',
    dueDay: 10,
    earlyPayment: { mode: 'amount', value: 10000, untilDay: 5 },
    ...fields,
  });
  const chargesOf = (filter = {}) => Charge.find({ companyId: ctx.company._id, ...filter }).lean();
  const issueMonths = async (periods) => {
    for (const period of periods) {
      const run = await draftRun(scope(), period);
      await issueRun(scope(), run._id);
    }
  };
  // Preview, then confirm, a raise of the administration to a new budget
  const raise = async (conceptId, from, value) => {
    const change = { mode: 'budget', value };
    const preview = await post(`/concepts/${conceptId}/increase`, { from, change });
    const confirmed = await post(`/concepts/${conceptId}/increase`, { from, change, confirm: true, expectedVersion: preview.body.data.version });
    expect(confirmed.statusCode).toBe(200);
    return { preview: preview.body.data, confirmed: confirmed.body.data };
  };
  // Each unit's March difference among the live retroactive charges
  const marchDifferences = async () => {
    const live = await chargesOf({ kind: 'retroactive', status: { $ne: 'voided' } });
    const byUnit = new Map();
    live.forEach((c) => c.retroactiveFor.filter((e) => e.period === '2027-03')
      .forEach((e) => byUnit.set(String(c.unitId), (byUnit.get(String(c.unitId)) || 0) + e.amount)));
    return byUnit;
  };

  beforeAll(async () => {
    await request(app).get('/api/health');
    await Promise.all([UnitResident.init(), Charge.init(), BillingRun.init(), IdempotencyKey.init()]);
    ctx.tenant = await Tenant.create({ name: `Complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    const other = await Tenant.create({ name: `Other complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    tenantIds.push(ctx.tenant._id, other._id);
    ctx.company = await Company.create({ tenantId: ctx.tenant._id, name: `Complex project ${stamp}`, slug: `cbr-${stamp}` });
    ctx.otherCompany = await Company.create({ tenantId: other._id, name: `Other project ${stamp}`, slug: `cbr-o-${stamp}` });
    companyIds.push(ctx.company._id, ctx.otherCompany._id);
    const admin = await makeAdmin(ctx.tenant, 'admin');
    ctx.admin = admin.header;
    ctx.accountId = admin.accountId;
    ctx.otherAdmin = (await makeAdmin(other, 'other')).header;
    // An accountant of the complex: sees the charges, does not manage them
    const account = await UserAccount.create({ email: `viewer.${stamp}@cbr.test`, passwordHash: 'Password123!', fullName: 'Viewer' });
    accountIds.push(account._id);
    const viewer = await User.create({ accountId: account._id, tenantId: ctx.tenant._id, role: 'contador' });
    await UserCompany.create({ userId: viewer._id, companyId: ctx.company._id, tenantId: ctx.tenant._id, role: 'contador' });
    ctx.viewer = { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: viewer._id, tenantId: ctx.tenant._id, role: 'contador' })}` };
    // Ten apartments of 10 % each; A-110 has no billing contact
    ctx.units = [];
    for (let n = 1; n <= 10; n += 1) {
      ctx.units.push(await PropertyUnit.create({ ...base(), block: 'A', number: String(100 + n), coefficient: 10 }));
    }
    ctx.people = [];
    for (const unit of ctx.units.slice(0, 9)) {
      const person = await Client.create({ ...base(), name: `Propietario ${unit.number}` });
      ctx.people.push(person);
      await UnitResident.create({ ...base(), unitId: unit._id, clientId: person._id, role: 'owner', from: '2026-01-01', isBillingContact: true });
    }
  });

  afterAll(async () => {
    for (const Model of [Charge, BillingRun, ChargeConcept, UnitResident, Client, PropertyUnit, AuditLog, User, UserCompany]) {
      await Model.deleteMany({ tenantId: { $in: tenantIds } });
    }
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Charge.deleteMany({ tenantId: { $in: tenantIds } });
    await BillingRun.deleteMany({ tenantId: { $in: tenantIds } });
    await ChargeConcept.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await PropertyUnit.updateMany({ tenantId: { $in: tenantIds } }, { $set: { status: 'active', kind: 'apartment', openingBalance: null, openingBalanceChargeId: null } });
    await Company.updateOne({ _id: ctx.company._id }, { $unset: { complexBilling: 1 } });
  });

  it('drafts the month with its lines, issues them as they were and keeps them when the concept changes', async () => {
    const concept = await administration();
    const draft = await post('/runs/draft', { period: '2027-01' });
    expect(draft.statusCode).toBe(200);
    const run = draft.body.data;
    expect(run).toMatchObject({ period: '2027-01', status: 'draft', totals: { amount: 1000000, units: 10 } });
    expect(run.lines).toHaveLength(10);
    const first = run.lines.find((l) => l.unitId === String(ctx.units[0]._id));
    expect(first).toMatchObject({
      unitLabel: 'A-101', conceptId: String(concept._id), conceptName: 'Administración', kind: 'ordinary', amount: 100000,
      clientId: String(ctx.people[0]._id), dueDate: noon('2027-01-10'), causesLateInterest: true,
      discount: { amount: 10000, until: noon('2027-01-05'), requiresNoDebt: true },
    });
    // A unit without a billing contact is charged anyway and listed
    expect(run.withoutContact).toEqual([{ unitId: String(ctx.units[9]._id), label: 'A-110' }]);
    expect(await Charge.countDocuments(base())).toBe(0);

    const issued = await post(`/runs/${run._id}/issue`, {});
    expect(issued.statusCode).toBe(200);
    expect(issued.body.data).toMatchObject({ status: 'issued', issuedBy: String(ctx.accountId) });
    const charges = await chargesOf();
    expect(charges).toHaveLength(10);
    expect(charges.find((c) => String(c.unitId) === String(ctx.units[9]._id)).clientId).toBeNull();
    expect(charges.find((c) => String(c.unitId) === String(ctx.units[0]._id))).toMatchObject({
      amount: 100000, paidAmount: 0, period: '2027-01', origin: 'run', status: 'pending', causesLateInterest: true,
      discount: { amount: 10000, requiresNoDebt: true },
    });
    expect(charges[0].dueDate.toISOString()).toBe(noon('2027-01-10'));

    // A raise from January after it was issued: charges and lines stay as they were
    await ChargeConcept.updateOne({ _id: concept._id }, { $push: { rates: { from: '2027-02', amountMode: 'coefficient', totalBudget: 2000000 } } });
    expect((await chargesOf()).every((c) => c.amount === 100000)).toBe(true);
    const again = await get(`/runs/${run._id}`);
    expect(again.body.data.lines.every((l) => l.amount === 100000)).toBe(true);
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: { $in: ['DRAFT_BILLING_RUN', 'ISSUE_BILLING_RUN'] } })).toBe(2);
  });

  it('refuses to issue a draft whose concepts changed after it was drafted', async () => {
    const concept = await administration();
    const { body } = await post('/runs/draft', { period: '2027-01' });
    expect((await put(`/concepts/${concept._id}`, { name: 'Administración ordinaria' })).statusCode).toBe(200);
    const res = await post(`/runs/${body.data._id}/issue`, {});
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe(STALE_DRAFT);
    expect((await BillingRun.findById(body.data._id)).status).toBe('draft');
    expect(await Charge.countDocuments(base())).toBe(0);
    // Drafting again picks up the change
    const redraft = await post('/runs/draft', { period: '2027-01' });
    expect(redraft.body.data._id).toBe(body.data._id);
    expect(redraft.body.data.lines[0].conceptName).toBe('Administración ordinaria');
    expect((await post(`/runs/${body.data._id}/issue`, {})).statusCode).toBe(200);
  });

  it('issues only the draft that was shown: another revision is a 409', async () => {
    const concept = await administration();
    const shown = (await post('/runs/draft', { period: '2027-01' })).body.data;
    expect(shown.revision).toEqual(expect.any(Number));
    // A concept changes and someone drafts the month again: the shown revision is no longer the one
    expect((await put(`/concepts/${concept._id}`, { name: 'Administración ordinaria' })).statusCode).toBe(200);
    const redrafted = (await post('/runs/draft', { period: '2027-01' })).body.data;
    expect(redrafted.revision).not.toBe(shown.revision);
    const stale = await post(`/runs/${shown._id}/issue`, { expectedRevision: shown.revision });
    expect(stale.statusCode).toBe(409);
    expect(stale.body.message).toBe(STALE_DRAFT);
    expect((await BillingRun.findById(shown._id)).status).toBe('draft');
    expect(await Charge.countDocuments(base())).toBe(0);
    expect((await post(`/runs/${shown._id}/issue`, { expectedRevision: 'x' })).statusCode).toBe(400);
    const ok = await post(`/runs/${shown._id}/issue`, { expectedRevision: redrafted.revision });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.data.status).toBe('issued');
  });

  it('a second raise asks each month only for its own difference, over the first retroactive', async () => {
    const concept = await administration({ earlyPayment: null });
    await issueMonths(['2027-01', '2027-02', '2027-03']);
    await raise(concept._id, '2027-02', 1200000);
    await issueMonths(['2027-04']);
    await raise(concept._id, '2027-02', 1500000);
    const second = await ChargeConcept.findOne({ ...base(), kind: 'retroactive', startsOn: '2027-05' }).lean();
    const mine = second.retroactiveFor.filter((e) => String(e.unitId) === String(ctx.units[0]._id)).map(({ period, amount }) => ({ period, amount }));
    // February and March were 100.000 + 20.000 of the first retroactive; April already 120.000
    expect(mine).toEqual([{ period: '2027-02', amount: 30000 }, { period: '2027-03', amount: 30000 }, { period: '2027-04', amount: 30000 }]);
    expect(second.rates[0].unitAmounts.find((e) => String(e.unitId) === String(ctx.units[0]._id)).amount).toBe(90000);
  });

  it('two issues at the same time leave one charge per unit and concept', async () => {
    await administration();
    await administration({ name: 'Fondo de imprevistos', kind: 'contingency_fund', earlyPayment: null, rates: [{ from: '2027-01', amountMode: 'coefficient', totalBudget: 10000 }] });
    const run = await draftRun(scope(), '2027-01');
    const results = await Promise.allSettled([issueRun(scope(), run._id), issueRun(scope(), run._id), issueRun(scope(), run._id)]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    expect(await Charge.countDocuments(base())).toBe(20);
    expect((await BillingRun.findById(run._id)).status).toBe('issued');
    // Issuing an issued run again is a no-op
    await issueRun(scope(), run._id);
    expect(await Charge.countDocuments(base())).toBe(20);
  });

  it('resumes an issue cut after 3 of 10 lines: creates the 7 missing and never revives a voided one', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    const original = Charge.insertMany.bind(Charge);
    jest.spyOn(Charge, 'insertMany').mockImplementationOnce(async (docs, options) => {
      await original(docs.slice(0, 3), options);
      throw new Error('connection lost');
    });
    await expect(issueRun(scope(), run._id)).rejects.toThrow('connection lost');
    expect((await BillingRun.findById(run._id)).status).toBe('issuing');
    const three = await chargesOf();
    expect(three).toHaveLength(3);
    await voidCharge(scope(), three[0]._id, { reason: 'Error de digitación' });

    const resumed = await issueRun(scope(), run._id);
    expect(resumed.status).toBe('issued');
    const all = await chargesOf();
    expect(all).toHaveLength(10);
    expect(all.filter((c) => c.status === 'voided').map((c) => String(c._id))).toEqual([String(three[0]._id)]);
  });

  it('keeps one active run per month; voiding one (with a reason) frees the month', async () => {
    await administration();
    const a = await post('/runs/draft', { period: '2027-01' });
    const b = await post('/runs/draft', { period: '2027-01' });
    expect(b.body.data._id).toBe(a.body.data._id);
    await Promise.allSettled([draftRun(scope(), '2027-01'), draftRun(scope(), '2027-01')]);
    expect(await BillingRun.countDocuments({ ...base(), period: '2027-01' })).toBe(1);
    await post(`/runs/${a.body.data._id}/issue`, {});
    const issuedAgain = await post('/runs/draft', { period: '2027-01' });
    expect(issuedAgain.statusCode).toBe(409);

    expect((await post(`/runs/${a.body.data._id}/void`, {})).statusCode).toBe(400);
    const voided = await post(`/runs/${a.body.data._id}/void`, { reason: 'Se emitió con el presupuesto viejo' });
    expect(voided.statusCode).toBe(200);
    expect(voided.body.data).toMatchObject({ status: 'voided', voidReason: 'Se emitió con el presupuesto viejo' });
    expect((await chargesOf()).every((c) => c.status === 'voided' && c.voidReason === 'Se emitió con el presupuesto viejo')).toBe(true);
    const fresh = await post('/runs/draft', { period: '2027-01' });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.body.data._id).not.toBe(a.body.data._id);
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'VOID_BILLING_RUN' })).toBe(1);

    const list = await get('/runs');
    expect(list.body.data.map((r) => r.status)).toEqual(expect.arrayContaining(['voided', 'draft']));
    expect(list.body.data[0].lines).toBeUndefined();
    // Another complex sees nothing of it
    expect((await get(`/runs/${fresh.body.data._id}`, '', ctx.otherAdmin, ctx.otherCompany)).statusCode).toBe(404);
  });

  it('does not void a charge or a month with payments', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    await issueRun(scope(), run._id);
    const [paid] = await chargesOf();
    await Charge.updateOne({ _id: paid._id }, { $set: { paidAmount: 50000, status: 'partial' } });
    const one = await post(`/charges/${paid._id}/void`, { reason: 'Error' });
    expect(one.statusCode).toBe(409);
    expect(one.body.message).toBe(PAY_FIRST);
    const month = await post(`/runs/${run._id}/void`, { reason: 'Error' });
    expect(month.statusCode).toBe(409);
    expect(month.body.message).toBe(PAY_FIRST);
    expect(await Charge.countDocuments({ ...base(), status: 'voided' })).toBe(0);

    const other = (await chargesOf()).find((c) => String(c._id) !== String(paid._id));
    expect((await post(`/charges/${other._id}/void`, {})).statusCode).toBe(400);
    const ok = await post(`/charges/${other._id}/void`, { reason: 'No aplicaba' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'voided', voidReason: 'No aplicaba' });
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'VOID_CHARGE' })).toBe(1);
  });

  it('creates manual charges for several units once per requestId, with the fine warnings that never block', async () => {
    await administration();
    const [u1, u2] = ctx.units;
    const body = {
      requestId: `fine-${stamp}`, unitIds: [String(u1._id), String(u2._id)], kind: 'fine', conceptName: 'Multa por ruido', amount: 250000, dueDate: '2027-02-15',
    };
    const [first, second] = await Promise.all([post('/charges', body), post('/charges', body)]);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    const fines = await chargesOf({ origin: 'manual' });
    expect(fines).toHaveLength(2);
    expect(fines[0]).toMatchObject({ kind: 'fine', conceptName: 'Multa por ruido', amount: 250000, period: '2027-02', status: 'pending', causesLateInterest: false });
    expect(fines[0].dueDate.toISOString()).toBe(noon('2027-02-15'));
    expect(fines.find((c) => String(c.unitId) === String(u1._id)).clientId).toEqual(ctx.people[0]._id);
    // 250.000 is more than two administrations of 100.000
    expect(first.body.data.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'FINE_OVER_TWO_FEES', unitId: String(u1._id), label: 'A 101', message: 'La multa de A 101 pasa de dos cuotas de administración' }),
    ]));
    expect(first.body.data.warnings.some((w) => w.code === 'FINES_OVER_TEN_FEES')).toBe(false);

    // More fines in the year than ten administrations: warned, saved
    const many = await createManualCharge(scope(), {
      requestId: `fine2-${stamp}`, unitIds: [String(u1._id)], kind: 'fine', conceptName: 'Multa por mascotas', amount: 800000, dueDate: '2027-03-15',
    });
    expect(many.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['FINE_OVER_TWO_FEES', 'FINES_OVER_TEN_FEES']));
    expect(await Charge.countDocuments({ ...base(), origin: 'manual' })).toBe(3);
    const repeated = await createManualCharge(scope(), {
      requestId: `fine2-${stamp}`, unitIds: [String(u1._id)], kind: 'fine', conceptName: 'Multa por mascotas', amount: 800000, dueDate: '2027-03-15',
    });
    expect(repeated.charges).toHaveLength(1);
    expect(await Charge.countDocuments({ ...base(), origin: 'manual' })).toBe(3);

    // An occasional charge has no fine warnings; bad input is a 400; a foreign unit a 404
    const occasional = await post('/charges', { ...body, requestId: `occ-${stamp}`, kind: 'other', conceptName: 'Arreglo de fachada', amount: 900000 });
    expect(occasional.statusCode).toBe(201);
    expect(occasional.body.data.warnings).toEqual([]);
    expect((await post('/charges', { ...body, requestId: `bad-${stamp}`, amount: 10.5 })).statusCode).toBe(400);
    expect((await post('/charges', { ...body, requestId: undefined })).statusCode).toBe(400);
    expect((await post('/charges', { ...body, requestId: `x-${stamp}`, unitIds: [] })).statusCode).toBe(400);
    const foreign = await PropertyUnit.create({ tenantId: ctx.otherCompany.tenantId, companyId: ctx.otherCompany._id, number: '901' });
    expect((await post('/charges', { ...body, requestId: `f-${stamp}`, unitIds: [String(foreign._id)] })).statusCode).toBe(404);
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'CREATE_MANUAL_CHARGE' })).toBe(2);

    const listed = await get('/charges', `&unitId=${u1._id}`);
    expect(listed.body.data).toHaveLength(3);
  });

  it('turns opening balances into one charge, once, without late interest, and the import no longer changes it', async () => {
    await administration();
    const unit = ctx.units[0];
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { openingBalance: { amount: 500000, dueDate: new Date(noon('2026-12-05')) } } });
    const before = await get('/units', '&search=101');
    expect(before.body.data.find((u) => u.number === '101').balance).toBe(500000);

    const run = await draftRun(scope(), '2027-01');
    await Promise.allSettled([draftRun(scope(), '2027-01'), issueRun(scope(), run._id), issueRun(scope(), run._id)]);
    const opening = await chargesOf({ origin: 'opening_balance' });
    expect(opening).toHaveLength(1);
    expect(opening[0]).toMatchObject({ amount: 500000, causesLateInterest: false, period: '2026-12', status: 'pending', clientId: ctx.people[0]._id });
    expect(opening[0].dueDate.toISOString()).toBe(noon('2026-12-05'));
    expect(String((await PropertyUnit.findById(unit._id)).openingBalanceChargeId)).toBe(String(opening[0]._id));

    // Balance: pending charges, the opening balance counted once
    const after = await get('/units', '&search=101');
    expect(after.body.data.find((u) => u.number === '101').balance).toBe(600000);
    expect((await get(`/units/${unit._id}`)).body.data.balance).toBe(600000);
    await Charge.updateOne({ _id: opening[0]._id }, { $set: { paidAmount: 100000, status: 'partial' } });
    expect((await get(`/units/${unit._id}`)).body.data.balance).toBe(500000);

    const row = { Torre: 'A', 'Número': '101', 'Saldo pendiente': 900000, 'Vencimiento del saldo': '2027-01-05' };
    const result = await importUnits(scope(), [row], { dryRun: false, inTransaction });
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 2, column: 'Saldo pendiente', message: 'Este apartamento ya tiene su saldo inicial cargado; el nuevo valor no se aplicó' }),
    ]));
    expect((await PropertyUnit.findById(unit._id)).openingBalance.amount).toBe(500000);
    await draftRun(scope(), '2027-02');
    expect(await Charge.countDocuments({ ...base(), origin: 'opening_balance' })).toBe(1);
  });

  it('does not inactivate a unit with pending charges nor change its kind', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    await issueRun(scope(), run._id);
    const unit = ctx.units[1];
    const inactive = await put(`/units/${unit._id}`, { status: 'inactive' });
    expect(inactive.statusCode).toBe(409);
    expect((await put(`/units/${unit._id}`, { kind: 'house' })).statusCode).toBe(409);
    expect((await put(`/units/${unit._id}`, { unitType: 'B' })).statusCode).toBe(200);
    const charge = await Charge.findOne({ unitId: unit._id });
    await Charge.updateOne({ _id: charge._id }, { $set: { status: 'paid', paidAmount: charge.amount } });
    expect((await put(`/units/${unit._id}`, { status: 'inactive' })).statusCode).toBe(200);
  });

  it('drafts next month from day 25 once per complex, and issues it with autoIssue', async () => {
    await administration({ startsOn: '2031-01', rates: [{ from: '2031-01', amountMode: 'coefficient', totalBudget: 1000000 }] });
    const runsOf = () => BillingRun.find({ ...base(), period: '2031-04' }).lean();
    await draftDueRuns(new Date('2031-03-24T15:00:00-05:00'));
    expect(await runsOf()).toHaveLength(0);
    // Day 25 starts at midnight of Bogotá
    await draftDueRuns(new Date('2031-03-25T00:30:00-05:00'));
    const [auto] = await runsOf();
    expect(auto).toMatchObject({ status: 'draft', automatic: true });
    await draftDueRuns(new Date('2031-03-26T10:00:00-05:00'));
    expect(await runsOf()).toHaveLength(1);
    // Voided by hand, the scheduler does not bring it back that month
    await post(`/runs/${auto._id}/void`, { reason: 'Lo hago yo' });
    await draftDueRuns(new Date('2031-03-27T10:00:00-05:00'));
    expect((await runsOf()).filter((r) => r.status !== 'voided')).toHaveLength(0);

    const settings = await put('/settings', { autoIssue: true });
    expect(settings.statusCode).toBe(200);
    expect(settings.body.data).toEqual({ autoDraft: true, autoIssue: true, monthGraceUntil: null });
    await draftDueRuns(new Date('2031-04-25T10:00:00-05:00'));
    const [may] = await BillingRun.find({ ...base(), period: '2031-05' }).lean();
    expect(may.status).toBe('issued');
    expect(await Charge.countDocuments({ ...base(), period: '2031-05' })).toBe(10);

    expect((await put('/settings', { autoDraft: false })).statusCode).toBe(200);
    await draftDueRuns(new Date('2031-05-25T10:00:00-05:00'));
    expect(await BillingRun.countDocuments({ ...base(), period: '2031-06' })).toBe(0);
    expect((await get('/settings')).body.data).toEqual({ autoDraft: false, autoIssue: true, monthGraceUntil: null });
    expect((await put('/settings', { autoIssue: 'yes' })).statusCode).toBe(400);
    expect((await put('/settings', { monthGraceUntil: '2027-13-01' })).statusCode).toBe(400);
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'UPDATE_COMPLEX_BILLING_SETTINGS' })).toBe(2);
  });

  it('charges a confirmed raise of months already issued as a retroactive with its own due date', async () => {
    const concept = await administration({ earlyPayment: null });
    for (const period of ['2027-01', '2027-02', '2027-03']) {
      const run = await draftRun(scope(), period);
      await issueRun(scope(), run._id);
    }
    const budget = { mode: 'budget', value: 1200000 };
    const preview = await post(`/concepts/${concept._id}/increase`, { from: '2027-02', change: budget });
    const raise = await post(`/concepts/${concept._id}/increase`, {
      from: '2027-02', change: budget, confirm: true, expectedVersion: preview.body.data.version,
    });
    expect(raise.statusCode).toBe(200);
    const retro = await ChargeConcept.findOne({ ...base(), kind: 'retroactive' }).lean();
    // Charged in the first month after the last one issued
    expect(retro).toMatchObject({ recurrence: 'once', startsOn: '2027-04', sourceConceptId: concept._id, causesLateInterest: true, dueDay: 10 });
    expect(String(raise.body.data.retroactiveConcept._id)).toBe(String(retro._id));
    expect(retro.rates[0]).toMatchObject({ from: '2027-04', amountMode: 'per_unit' });
    expect(retro.rates[0].unitAmounts).toHaveLength(10);
    expect(retro.rates[0].unitAmounts.every((e) => e.amount === 40000)).toBe(true);
    expect(retro.retroactiveFor.filter((e) => String(e.unitId) === String(ctx.units[0]._id)).map(({ period, amount }) => ({ period, amount })))
      .toEqual([{ period: '2027-02', amount: 20000 }, { period: '2027-03', amount: 20000 }]);

    // A second raise before it is issued does not ask again for what the first one did
    const second = await post(`/concepts/${concept._id}/increase`, { from: '2027-03', change: budget });
    expect(second.body.data.retroactive).toEqual([]);

    const april = await draftRun(scope(), '2027-04');
    await issueRun(scope(), april._id);
    const charges = await chargesOf({ period: '2027-04', conceptId: retro._id });
    expect(charges).toHaveLength(10);
    expect(charges[0]).toMatchObject({
      kind: 'retroactive', amount: 40000, sourceConceptId: concept._id, causesLateInterest: true,
      retroactiveFor: [{ period: '2027-02', amount: 20000 }, { period: '2027-03', amount: 20000 }],
    });
    expect(charges[0].dueDate.toISOString()).toBe(noon('2027-04-10'));
    // Once issued, the charges answer for it: still nothing more to ask
    const third = await post(`/concepts/${concept._id}/increase`, { from: '2027-03', change: budget });
    expect(third.body.data.retroactive).toEqual([]);
    // April's own administration already charges the raised amount
    const own = await chargesOf({ period: '2027-04', conceptId: concept._id });
    expect(own.every((c) => c.amount === 120000)).toBe(true);
  });

  it('a confirmed change of amounts from an issued month also becomes a retroactive', async () => {
    const concept = await administration({ earlyPayment: null });
    for (const period of ['2027-01', '2027-02']) {
      const run = await draftRun(scope(), period);
      await issueRun(scope(), run._id);
    }
    const change = { from: '2027-02', totalBudget: 1100000 };
    const preview = await put(`/concepts/${concept._id}`, change);
    expect(preview.body.data.retroactive).toHaveLength(10);
    expect(await ChargeConcept.countDocuments({ ...base(), kind: 'retroactive' })).toBe(0);
    const saved = await put(`/concepts/${concept._id}`, { ...change, confirm: true, expectedVersion: preview.body.data.version });
    expect(saved.statusCode).toBe(200);
    const retro = await ChargeConcept.findOne({ ...base(), kind: 'retroactive' }).lean();
    expect(retro).toMatchObject({ startsOn: '2027-03', sourceConceptId: concept._id });
    expect(retro.rates[0].unitAmounts.every((e) => e.amount === 10000)).toBe(true);
  });

  it('a retroactive whose month was voided is pending again: a second raise does not charge March twice', async () => {
    const concept = await administration({ earlyPayment: null });
    await issueMonths(['2027-01', '2027-02', '2027-03']);
    await raise(concept._id, '2027-02', 1200000);
    const april = await draftRun(scope(), '2027-04');
    await issueRun(scope(), april._id);
    expect((await post(`/runs/${april._id}/void`, { reason: 'Se emitió mal' })).statusCode).toBe(200);
    // April drafted again, not issued yet: the retroactive is decided but has no live charge
    await draftRun(scope(), '2027-04');
    const second = await raise(concept._id, '2027-03', 1200000);
    expect(second.preview.retroactive).toEqual([]);
    expect(second.confirmed.retroactiveConcept).toBeNull();
    const redrafted = await draftRun(scope(), '2027-04');
    await issueRun(scope(), redrafted._id);
    const march = await marchDifferences();
    expect(march.size).toBe(10);
    expect([...march.values()].every((amount) => amount === 20000)).toBe(true);
    expect(await ChargeConcept.countDocuments({ ...base(), kind: 'retroactive' })).toBe(1);
  });

  it('a raise made while a month is being drafted leaves that draft stale', async () => {
    const concept = await administration({ earlyPayment: null });
    await issueMonths(['2027-01', '2027-02', '2027-03']);
    // The raise starts while the draft reads the concepts; it waits for the draft and commits after it
    let raising;
    const find = ChargeConcept.find.bind(ChargeConcept);
    jest.spyOn(ChargeConcept, 'find').mockImplementationOnce((...args) => {
      raising = raise(concept._id, '2027-03', 1200000);
      return find(...args);
    });
    const april = await draftRun(scope(), '2027-04');
    await raising;
    expect(april.lines.some((l) => l.kind === 'retroactive')).toBe(false);
    await expect(issueRun(scope(), april._id)).rejects.toThrow(STALE_DRAFT);
    expect((await BillingRun.findById(april._id)).status).toBe('draft');
    expect(await Charge.countDocuments({ ...base(), period: '2027-04' })).toBe(0);
    // Drafted again, April carries the retroactive
    const fresh = await draftRun(scope(), '2027-04');
    await issueRun(scope(), fresh._id);
    expect(await Charge.countDocuments({ ...base(), period: '2027-04', kind: 'retroactive' })).toBe(10);
  });

  it('a raise that would create a retroactive waits while a month is being issued', async () => {
    const concept = await administration({ earlyPayment: null });
    await issueMonths(['2027-01', '2027-02', '2027-03']);
    const april = await draftRun(scope(), '2027-04');
    const insertMany = Charge.insertMany.bind(Charge);
    let during;
    jest.spyOn(Charge, 'insertMany').mockImplementationOnce(async (...args) => {
      const change = { mode: 'budget', value: 1200000 };
      const preview = await post(`/concepts/${concept._id}/increase`, { from: '2027-03', change });
      during = await post(`/concepts/${concept._id}/increase`, { from: '2027-03', change, confirm: true, expectedVersion: preview.body.data.version });
      return insertMany(...args);
    });
    const issued = await issueRun(scope(), april._id);
    expect(during.statusCode).toBe(409);
    expect(during.body.message).toBe('Se está emitiendo un mes. Intenta de nuevo en un momento');
    expect(issued.status).toBe('issued');
    expect(await Charge.countDocuments({ ...base(), period: '2027-04' })).toBe(10);
    expect(await ChargeConcept.countDocuments({ ...base(), kind: 'retroactive' })).toBe(0);
    // Once April is issued, the raise covers April too and goes to May
    await raise(concept._id, '2027-03', 1200000);
    const retro = await ChargeConcept.findOne({ ...base(), kind: 'retroactive' }).lean();
    expect(retro.startsOn).toBe('2027-05');
    expect(retro.rates[0].unitAmounts.every((e) => e.amount === 40000)).toBe(true);
    expect([...new Set(retro.retroactiveFor.map((e) => e.period))].sort()).toEqual(['2027-03', '2027-04']);
  });

  it('shows a run stuck issuing and the scheduler resumes it', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    jest.spyOn(Charge, 'insertMany').mockImplementationOnce(async () => { throw new Error('connection lost'); });
    await expect(issueRun(scope(), run._id)).rejects.toThrow('connection lost');
    expect((await get('/runs')).body.data[0]).toMatchObject({ status: 'issuing', stuck: false });
    await BillingRun.updateOne({ _id: run._id }, { $set: { issuingAt: new Date(Date.now() - 11 * 60 * 1000) } });
    expect((await get('/runs')).body.data[0].stuck).toBe(true);
    expect((await get(`/runs/${run._id}`)).body.data.stuck).toBe(true);
    // Any day of the month
    await draftDueRuns(new Date());
    expect((await BillingRun.findById(run._id)).status).toBe('issued');
    expect(await Charge.countDocuments(base())).toBe(10);
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'ISSUE_BILLING_RUN', role: 'system' })).toBe(1);
  });

  it('the scheduler retries a failed automatic draft and issues an automatic draft left unissued', async () => {
    await administration({ startsOn: '2031-01', rates: [{ from: '2031-01', amountMode: 'coefficient', totalBudget: 1000000 }] });
    await Company.updateOne({ _id: ctx.company._id }, { $set: { 'complexBilling.autoIssue': true } });
    jest.spyOn(BillingRun, 'create').mockImplementationOnce(async () => { throw new Error('connection lost'); });
    await draftDueRuns(new Date('2031-03-25T10:00:00-05:00'));
    expect(await BillingRun.countDocuments({ ...base(), period: '2031-04' })).toBe(0);
    expect((await Company.findById(ctx.company._id).lean()).complexBilling.lastAutoDraftPeriod).toBeNull();

    // Drafted now; its issue fails before the claim
    const findOne = BillingRun.findOne.bind(BillingRun);
    let failed = false;
    jest.spyOn(BillingRun, 'findOne').mockImplementation((filter, ...rest) => {
      // The issue reads the run by id first; exists() and the draft read by activeKey go through
      if (filter?._id && !failed) {
        failed = true;
        throw new Error('connection lost');
      }
      return findOne(filter, ...rest);
    });
    await draftDueRuns(new Date('2031-03-26T10:00:00-05:00'));
    expect(failed).toBe(true);
    jest.restoreAllMocks();
    const [draft] = await BillingRun.find({ ...base(), period: '2031-04' }).lean();
    expect(draft).toMatchObject({ status: 'draft', automatic: true });
    await draftDueRuns(new Date('2031-03-27T10:00:00-05:00'));
    expect((await BillingRun.findById(draft._id)).status).toBe('issued');
    expect(await BillingRun.countDocuments({ ...base(), period: '2031-04' })).toBe(1);
  });

  it('an invalid line fails the issue loudly and creates nothing', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    await BillingRun.updateOne({ _id: run._id }, { $set: { 'lines.3.amount': 10.5 } });
    await expect(issueRun(scope(), run._id)).rejects.toThrow(/A-104/);
    expect(await Charge.countDocuments(base())).toBe(0);
  });

  it('logs the issue once when two requests issue the same month', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    const results = await Promise.all([post(`/runs/${run._id}/issue`, {}), post(`/runs/${run._id}/issue`, {})]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    await post(`/runs/${run._id}/issue`, {});
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'ISSUE_BILLING_RUN' })).toBe(1);
  });

  it('a voided opening balance is not charged nor owed again until an import brings a new one', async () => {
    const unit = ctx.units[0];
    await PropertyUnit.updateOne({ _id: unit._id }, { $set: { openingBalance: { amount: 500000, dueDate: new Date(noon('2026-12-05')) } } });
    await draftRun(scope(), '2027-01');
    const [first] = await chargesOf({ origin: 'opening_balance' });
    await voidCharge(scope(), first._id, { reason: 'El valor estaba mal' });
    const voided = await PropertyUnit.findById(unit._id).lean();
    expect(voided.openingBalanceChargeId).toBeNull();
    expect(voided.openingBalance.voidedAt).toBeInstanceOf(Date);
    expect((await get(`/units/${unit._id}`)).body.data.balance).toBe(0);
    // Nothing is owed: the unit can be inactivated (and back)
    expect((await put(`/units/${unit._id}`, { status: 'inactive' })).statusCode).toBe(200);
    expect((await put(`/units/${unit._id}`, { status: 'active' })).statusCode).toBe(200);
    await draftRun(scope(), '2027-01');
    expect(await Charge.countDocuments({ ...base(), origin: 'opening_balance' })).toBe(1);

    // The same balance again does not revive it
    const same = { Torre: 'A', 'Número': '101', 'Saldo pendiente': 500000, 'Vencimiento del saldo': '2026-12-05' };
    const again = await importUnits(scope(), [same], { dryRun: false, inTransaction });
    expect(again.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 2, column: 'Saldo pendiente', message: 'Este saldo inicial se anuló antes; no se volvió a cargar' }),
    ]));
    expect((await PropertyUnit.findById(unit._id).lean()).openingBalance.voidedAt).toBeInstanceOf(Date);
    await draftRun(scope(), '2027-01');
    expect(await Charge.countDocuments({ ...base(), origin: 'opening_balance' })).toBe(1);

    // A different one is a new balance
    const row = { Torre: 'A', 'Número': '101', 'Saldo pendiente': 450000, 'Vencimiento del saldo': '2026-12-05' };
    const fresh = await importUnits(scope(), [row], { dryRun: false, inTransaction });
    expect(fresh.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 2, column: 'Saldo pendiente', message: 'Se cargó un saldo inicial nuevo para este apartamento' }),
    ]));
    expect((await PropertyUnit.findById(unit._id).lean()).openingBalance).toMatchObject({ amount: 450000, voidedAt: null });
    await draftRun(scope(), '2027-01');
    await draftRun(scope(), '2027-01');
    const all = await chargesOf({ origin: 'opening_balance' });
    expect(all.map((c) => [c.status, c.amount]).sort()).toEqual([['pending', 450000], ['voided', 500000]]);
    expect(String((await PropertyUnit.findById(unit._id)).openingBalanceChargeId)).toBe(String(all.find((c) => c.status === 'pending')._id));
  });

  it('puts back an inactivation when a charge arrived meanwhile, and logs it', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    await issueRun(scope(), run._id);
    const unit = ctx.units[2];
    // The look inside the transaction misses the charge (as if it were inserted right after it)
    jest.spyOn(Charge, 'exists').mockImplementationOnce(() => ({ session: async () => null }));
    const res = await put(`/units/${unit._id}`, { status: 'inactive', unitType: 'Tipo B' });
    expect(res.statusCode).toBe(409);
    const after = await PropertyUnit.findById(unit._id).lean();
    expect(after).toMatchObject({ status: 'active', unitType: '' });
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'REVERT_UNIT_UPDATE' })).toBe(1);
  });

  it('does not put back an inactivation that someone else changed meanwhile', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    await issueRun(scope(), run._id);
    const unit = ctx.units[3];
    const exists = Charge.exists.bind(Charge);
    jest.spyOn(Charge, 'exists')
      .mockImplementationOnce(() => ({ session: async () => null }))
      .mockImplementationOnce((...args) => ({
        session: async (session) => {
          // Another request writes the unit between this call's commit and its second look
          await PropertyUnit.updateOne({ _id: unit._id }, { $set: { unitType: 'Otro' } });
          return exists(...args).session(session);
        },
      }));
    const res = await put(`/units/${unit._id}`, { status: 'inactive', unitType: 'Tipo B' });
    expect(res.statusCode).toBe(409);
    expect(await PropertyUnit.findById(unit._id).lean()).toMatchObject({ status: 'inactive', unitType: 'Otro' });
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'REVERT_UNIT_UPDATE' })).toBe(0);
  });

  it('refuses a new rate while a month is being issued, even without a retroactive', async () => {
    const concept = await administration({ earlyPayment: null });
    await issueMonths(['2027-01', '2027-02', '2027-03']);
    const april = await draftRun(scope(), '2027-04');
    const insertMany = Charge.insertMany.bind(Charge);
    let during;
    jest.spyOn(Charge, 'insertMany').mockImplementationOnce(async (...args) => {
      // April is claimed (issuing) and has no charges yet
      expect(await Charge.countDocuments({ ...base(), period: '2027-04' })).toBe(0);
      const change = { mode: 'budget', value: 1200000 };
      const preview = await post(`/concepts/${concept._id}/increase`, { from: '2027-04', change });
      during = await post(`/concepts/${concept._id}/increase`, { from: '2027-04', change, confirm: true, expectedVersion: preview.body.data.version });
      return insertMany(...args);
    });
    await issueRun(scope(), april._id);
    expect(during.statusCode).toBe(409);
    expect(during.body.message).toBe('Se está emitiendo un mes. Intenta de nuevo en un momento');
    expect((await ChargeConcept.findById(concept._id)).rates).toHaveLength(1);
    expect((await chargesOf({ period: '2027-04' })).every((c) => c.amount === 100000)).toBe(true);
    // After the issue, the raise from April charges April's difference
    await raise(concept._id, '2027-04', 1200000);
    const retro = await ChargeConcept.findOne({ ...base(), kind: 'retroactive' }).lean();
    expect(retro).toMatchObject({ startsOn: '2027-05' });
    expect(retro.rates[0].unitAmounts.every((e) => e.amount === 20000)).toBe(true);
    expect([...new Set(retro.retroactiveFor.map((e) => e.period))]).toEqual(['2027-04']);
  });

  it('warns when a new concept starts in a month already issued', async () => {
    await administration();
    await issueMonths(['2027-01']);
    const res = await post('/concepts', {
      name: 'Parqueadero', kind: 'parking', amountMode: 'equal', equalAmount: 50000, startsOn: '2027-01', dueDay: 10,
    });
    expect(res.statusCode).toBe(201);
    expect(res.body.data.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'MONTH_ALREADY_ISSUED' })]));
    const later = await post('/concepts', {
      name: 'Gimnasio', kind: 'other', amountMode: 'equal', equalAmount: 20000, startsOn: '2027-02', dueDay: 10,
    });
    expect(later.body.data.warnings.map((w) => w.code)).not.toContain('MONTH_ALREADY_ISSUED');
  });

  it('a retroactive keeps a unit that became inactive', async () => {
    const concept = await administration({ earlyPayment: null });
    await issueMonths(['2027-01', '2027-02']);
    await raise(concept._id, '2027-02', 1100000);
    const gone = ctx.units[4];
    await PropertyUnit.updateOne({ _id: gone._id }, { $set: { status: 'inactive' } });
    const march = await draftRun(scope(), '2027-03');
    const ofGone = march.lines.filter((l) => String(l.unitId) === String(gone._id));
    expect(ofGone.map((l) => [l.kind, l.amount])).toEqual([['retroactive', 10000]]);
    expect(ofGone[0].clientId).toEqual(ctx.people[4]._id);
  });

  it('a viewer cannot manage, and another complex sees nothing', async () => {
    await administration();
    const run = await draftRun(scope(), '2027-01');
    await issueRun(scope(), run._id);
    const [charge] = await chargesOf();
    expect((await get('/runs', '', ctx.viewer)).statusCode).toBe(200);
    expect((await get('/charges', '', ctx.viewer)).statusCode).toBe(200);
    expect((await post('/runs/draft', { period: '2027-02' }, ctx.viewer)).statusCode).toBe(403);
    expect((await post(`/runs/${run._id}/issue`, {}, ctx.viewer)).statusCode).toBe(403);
    expect((await post(`/runs/${run._id}/void`, { reason: 'x' }, ctx.viewer)).statusCode).toBe(403);
    expect((await post('/charges', {}, ctx.viewer)).statusCode).toBe(403);
    expect((await post(`/charges/${charge._id}/void`, { reason: 'x' }, ctx.viewer)).statusCode).toBe(403);
    expect((await put('/settings', { autoIssue: true }).set(ctx.viewer)).statusCode).toBe(403);

    const other = [ctx.otherAdmin, ctx.otherCompany];
    expect((await get(`/runs/${run._id}`, '', ...other)).statusCode).toBe(404);
    expect((await post(`/runs/${run._id}/issue`, {}, ...other)).statusCode).toBe(404);
    expect((await post(`/charges/${charge._id}/void`, { reason: 'x' }, ...other)).statusCode).toBe(404);
    expect((await get('/charges', `&runId=${run._id}`, ...other)).statusCode).toBe(404);
    expect((await get('/charges', `&unitId=${charge.unitId}`, ...other)).statusCode).toBe(404);
    expect((await Charge.findById(charge._id)).status).toBe('pending');
  });

  it('checks permissions and the input of the routes', async () => {
    expect((await post('/runs/draft', { period: '2027-13' })).statusCode).toBe(400);
    expect((await post('/runs/draft', {})).statusCode).toBe(400);
    expect((await get('/runs/123')).statusCode).toBe(404);
    expect((await post('/charges/123/void', { reason: 'x' })).statusCode).toBe(404);
    expect((await request(app).get(`/api/complex/runs?${q()}`)).statusCode).toBe(401);
  });
});

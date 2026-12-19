import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import PropertyUnit from '../src/models/PropertyUnit.js';
import UnitResident from '../src/models/UnitResident.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { bogotaYmd } from '../src/utils/dates.js';

// Owners and residents of the units of a residential complex
describe('Complex owners and residents', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];

  const makeAdmin = async (tenant, key) => {
    const account = await UserAccount.create({ email: `${key}.${stamp}@cres.test`, passwordHash: 'Password123!', fullName: `Admin ${key}` });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role: 'tenant_admin' });
    return { Authorization: `Bearer ${generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role: 'tenant_admin' })}` };
  };
  const q = () => `companyId=${ctx.company._id}`;
  const post = (path, body, as = ctx.admin) => request(app).post(`/api/complex${path}?${q()}`).set(as).send(body);
  const put = (path, body) => request(app).put(`/api/complex${path}?${q()}`).set(ctx.admin).send(body);
  const get = (path, query = '') => request(app).get(`/api/complex${path}?${q()}${query}`).set(ctx.admin);
  const newUnit = (number, extra = {}) => PropertyUnit.create({ tenantId: ctx.tenant._id, companyId: ctx.company._id, block: 'A', number, ...extra });

  beforeAll(async () => {
    await request(app).get('/api/health');
    await UnitResident.init();
    ctx.tenant = await Tenant.create({ name: `Complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    const other = await Tenant.create({ name: `Other complex ${stamp}`, businessType: 'residential_complex', status: 'active' });
    ctx.other = other;
    tenantIds.push(ctx.tenant._id, other._id);
    ctx.company = await Company.create({ tenantId: ctx.tenant._id, name: `Complex project ${stamp}`, slug: `cr-${stamp}` });
    ctx.otherCompany = await Company.create({ tenantId: other._id, name: `Other project ${stamp}`, slug: `cr-o-${stamp}` });
    companyIds.push(ctx.company._id, ctx.otherCompany._id);
    ctx.admin = await makeAdmin(ctx.tenant, 'admin');
    ctx.otherAdmin = await makeAdmin(other, 'other');
  });

  afterAll(async () => {
    await UnitResident.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await PropertyUnit.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  it('asks only for the name and says what is missing', async () => {
    const unit = await newUnit('101');
    const res = await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: ' Ana Prueba ' } });
    expect(res.statusCode).toBe(201);
    expect(res.body.data.missing).toEqual(expect.arrayContaining(['phone']));
    expect(res.body.data.resident).toMatchObject({ role: 'owner', from: bogotaYmd(), to: null, isBillingContact: true });
    expect(res.body.data.person.name).toBe('Ana Prueba');
    const noName = await post(`/units/${unit._id}/residents`, { role: 'tenant', person: { phone: '3110000000' } });
    expect(noName.statusCode).toBe(400);
    const badRole = await post(`/units/${unit._id}/residents`, { role: 'boss', person: { name: 'Zed Prueba' } });
    expect(badRole.statusCode).toBe(400);
  });

  it('normalizes the phone and refuses a bad one, a bad email and a bad date', async () => {
    const unit = await newUnit('102');
    const ok = await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Beto Prueba', phone: '+57 311 000 0001', email: ' BETO@Example.com ' } });
    expect(ok.statusCode).toBe(201);
    expect(ok.body.data.person).toMatchObject({ phone: '3110000001', email: 'beto@example.com' });
    expect(ok.body.data.missing).not.toContain('phone');
    const other = await newUnit('103');
    for (const person of [{ name: 'X Prueba', phone: '12' }, { name: 'X Prueba', email: 'nope' }]) {
      expect((await post(`/units/${other._id}/residents`, { role: 'owner', person })).statusCode).toBe(400);
    }
    for (const from of ['2026-02-30', '15/02/2026', 20260215]) {
      expect((await post(`/units/${other._id}/residents`, { role: 'owner', from, person: { name: 'X Prueba' } })).statusCode).toBe(400);
    }
  });

  it('keeps one person for two units when the document is the same, and updates it', async () => {
    const a = await newUnit('201');
    const b = await newUnit('202');
    const first = await post(`/units/${a._id}/residents`, { role: 'owner', person: { name: 'Carla Prueba', idNumber: '1.000.111.222' } });
    const second = await post(`/units/${b._id}/residents`, { role: 'owner', person: { name: 'Carla Prueba Gómez', idNumber: '1000111222', phone: '3120000002' } });
    expect(second.body.data.person._id).toBe(first.body.data.person._id);
    expect(await Client.countDocuments({ companyId: ctx.company._id, idNumber: '1000111222' })).toBe(1);
    const client = await Client.findById(first.body.data.person._id);
    expect(client).toMatchObject({ name: 'Carla Prueba Gómez', phone: '3120000002' });
    // without a document it is a new person each time
    await post(`/units/${a._id}/residents`, { role: 'tenant', person: { name: 'Dani Prueba' } });
    await post(`/units/${b._id}/residents`, { role: 'tenant', person: { name: 'Dani Prueba' } });
    expect(await Client.countDocuments({ companyId: ctx.company._id, name: 'Dani Prueba' })).toBe(2);
    // the same person twice in a unit is refused
    const again = await post(`/units/${a._id}/residents`, { role: 'owner', person: { name: 'Carla', idNumber: '1000111222' } });
    expect(again.statusCode).toBe(409);
  });

  it('allows several owners but one billing contact, and moving the contact is atomic', async () => {
    const unit = await newUnit('301');
    const o1 = await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Eva Prueba' } });
    const o2 = await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Fito Prueba' } });
    expect(o1.body.data.resident.isBillingContact).toBe(true);
    expect(o2.body.data.resident.isBillingContact).toBe(false);
    const o3 = await post(`/units/${unit._id}/residents`, { role: 'tenant', isBillingContact: true, person: { name: 'Gina Prueba' } });
    expect(o3.body.data.resident.isBillingContact).toBe(true);
    const contacts = await UnitResident.find({ unitId: unit._id, isBillingContact: true, to: null });
    expect(contacts).toHaveLength(1);
    expect(String(contacts[0]._id)).toBe(o3.body.data.resident._id);
    const move = await put(`/residents/${o2.body.data.resident._id}`, { isBillingContact: true });
    expect(move.statusCode).toBe(200);
    expect(await UnitResident.countDocuments({ unitId: unit._id, isBillingContact: true, to: null })).toBe(1);
    expect((await UnitResident.findById(o2.body.data.resident._id)).isBillingContact).toBe(true);
    // the database itself refuses two contacts
    await expect(UnitResident.create({ tenantId: ctx.tenant._id, companyId: ctx.company._id, unitId: unit._id, clientId: o1.body.data.person._id, role: 'owner', from: '2026-01-01', isBillingContact: true })).rejects.toThrow();
  });

  it('does not take away the only billing contact without naming another', async () => {
    const unit = await newUnit('401');
    const owner = await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Hugo Prueba' } });
    const tenant = await post(`/units/${unit._id}/residents`, { role: 'tenant', person: { name: 'Ines Prueba' } });
    const id = owner.body.data.resident._id;
    expect((await put(`/residents/${id}`, { isBillingContact: false })).statusCode).toBe(409);
    expect((await post(`/residents/${id}/end`, {})).statusCode).toBe(409);
    expect(await UnitResident.countDocuments({ unitId: unit._id, to: null })).toBe(2);
    const ended = await post(`/residents/${id}/end`, { newBillingContactId: tenant.body.data.resident._id });
    expect(ended.statusCode).toBe(200);
    expect(ended.body.data.resident.to).toBe(bogotaYmd());
    expect((await UnitResident.findById(tenant.body.data.resident._id)).isBillingContact).toBe(true);
    // already ended
    expect((await post(`/residents/${id}/end`, {})).statusCode).toBe(409);
    // ending someone who is not the contact is free; a date before the start is not valid
    expect((await post(`/residents/${tenant.body.data.resident._id}/end`, { to: '2000-01-01' })).statusCode).toBe(400);
  });

  it('changes the owner: closes the old one, keeps the debt on the unit and answers pendingBalance', async () => {
    const unit = await newUnit('501', { openingBalance: { amount: 750000, dueDate: new Date('2026-01-10T12:00:00-05:00') } });
    const old = await post(`/units/${unit._id}/residents`, { role: 'owner', from: '2025-01-01', person: { name: 'Julia Prueba', idNumber: '2000111222' } });
    const co = await post(`/units/${unit._id}/residents`, { role: 'owner', from: '2025-01-01', person: { name: 'Kike Prueba' } });
    const res = await post(`/units/${unit._id}/change-owner`, { from: '2026-03-01', person: { name: 'Lola Prueba', idNumber: '2000333444', phone: '3130000003' } });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.pendingBalance).toBe(750000);
    expect(res.body.data.resident).toMatchObject({ role: 'owner', from: '2026-03-01', to: null, isBillingContact: true });
    const rows = await UnitResident.find({ unitId: unit._id });
    expect(rows.filter((r) => r.to === null)).toHaveLength(1);
    expect(rows.filter((r) => r.to === '2026-03-01')).toHaveLength(2);
    expect(String(old.body.data.resident.unitId)).toBe(String(unit._id));
    expect((await PropertyUnit.findById(unit._id)).openingBalance.amount).toBe(750000);
    expect(await AuditLog.countDocuments({ tenantId: ctx.tenant._id, action: 'CHANGE_UNIT_OWNER', targetId: String(unit._id) })).toBe(1);
    expect(co.statusCode).toBe(201);
    // before the current owner's start is refused
    const bad = await post(`/units/${unit._id}/change-owner`, { from: '2026-02-01', person: { name: 'Mario Prueba' } });
    expect(bad.statusCode).toBe(400);
    expect(await UnitResident.countDocuments({ unitId: unit._id, to: null })).toBe(1);
    // The detail keeps the owners who left, the latest first
    const detail = await get(`/units/${unit._id}`);
    expect(detail.body.data.owners.map((o) => o.name)).toEqual(['Lola Prueba']);
    expect(detail.body.data.pastOwners.map((o) => o.name).sort()).toEqual(['Julia Prueba', 'Kike Prueba']);
    expect(detail.body.data.pastOwners.find((o) => o.name === 'Julia Prueba')).toEqual({ name: 'Julia Prueba', idNumber: '2000111222', from: '2025-01-01', to: '2026-03-01' });
  });

  it('does not use a person, a resident or a unit of another complex', async () => {
    const unit = await newUnit('601');
    const foreignUnit = await PropertyUnit.create({ tenantId: ctx.other._id, companyId: ctx.otherCompany._id, block: 'A', number: '601' });
    const foreignClient = await Client.create({ tenantId: ctx.other._id, companyId: ctx.otherCompany._id, name: 'Otro Prueba', idNumber: '3000111222' });
    const foreignResident = await UnitResident.create({ tenantId: ctx.other._id, companyId: ctx.otherCompany._id, unitId: foreignUnit._id, clientId: foreignClient._id, role: 'owner', from: '2026-01-01', isBillingContact: true });
    expect((await post(`/units/${unit._id}/residents`, { role: 'owner', person: { clientId: String(foreignClient._id) } })).statusCode).toBe(404);
    expect((await post(`/units/${unit._id}/change-owner`, { person: { clientId: String(foreignClient._id) } })).statusCode).toBe(404);
    expect((await post(`/units/${foreignUnit._id}/residents`, { role: 'owner', person: { name: 'Nora Prueba' } })).statusCode).toBe(404);
    expect((await put(`/residents/${foreignResident._id}`, { role: 'tenant' })).statusCode).toBe(404);
    expect((await post(`/residents/${foreignResident._id}/end`, {})).statusCode).toBe(404);
    // the same document in this complex is a different person
    const mine = await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Otro Prueba', idNumber: '3000111222' } });
    expect(mine.body.data.person._id).not.toBe(String(foreignClient._id));
    // a person of the complex can be used by id
    const byId = await post(`/units/${(await newUnit('602'))._id}/residents`, { role: 'tenant', person: { clientId: mine.body.data.person._id } });
    expect(byId.statusCode).toBe(201);
    expect(byId.body.data.person._id).toBe(mine.body.data.person._id);
  });

  it('edits the person and the link, and refuses a document that belongs to someone else', async () => {
    const unit = await newUnit('701');
    const a = await post(`/units/${unit._id}/residents`, { role: 'tenant', person: { name: 'Pablo Prueba', idNumber: '4000111222' } });
    await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Quin Prueba', idNumber: '4000333444' } });
    const res = await put(`/residents/${a.body.data.resident._id}`, { role: 'owner', person: { name: 'Pablo P. Prueba', phone: '3140000004' } });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.resident.role).toBe('owner');
    expect(res.body.data.person).toMatchObject({ name: 'Pablo P. Prueba', phone: '3140000004' });
    const clash = await put(`/residents/${a.body.data.resident._id}`, { person: { idNumber: '4000333444' } });
    expect(clash.statusCode).toBe(409);
  });

  it('shows the contact on the unit list and the owners on the unit', async () => {
    const unit = await newUnit('801');
    await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Rita Prueba', phone: '3150000005' } });
    await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Saul Prueba' } });
    await post(`/units/${unit._id}/residents`, { role: 'tenant', person: { name: 'Tina Prueba' } });
    const empty = await newUnit('802');
    const list = await get('/units', '&search=80');
    const row = list.body.data.find((u) => u.number === '801');
    expect(row.contactName).toBe('Rita Prueba');
    expect(list.body.data.find((u) => u.number === '802').contactName).toBe('');
    const detail = await get(`/units/${unit._id}`);
    expect(detail.body.data.contactName).toBe('Rita Prueba');
    expect(detail.body.data.owners.map((o) => o.name).sort()).toEqual(['Rita Prueba', 'Saul Prueba']);
    expect(detail.body.data.owners.find((o) => o.name === 'Rita Prueba')).toMatchObject({ phone: '3150000005', isBillingContact: true, role: 'owner' });
    expect(detail.body.data.residents.map((o) => o.name)).toEqual(['Tina Prueba']);
    expect((await get(`/units/${empty._id}`)).body.data.owners).toEqual([]);
    expect(detail.body.data.pastOwners).toEqual([]);
  });

  it('lists the people with their units and filters by text', async () => {
    const a = await newUnit('901');
    const b = await newUnit('902');
    await post(`/units/${a._id}/residents`, { role: 'owner', person: { name: 'Uriel Zapata', idNumber: '5000111222' } });
    await post(`/units/${b._id}/residents`, { role: 'owner', person: { name: 'Uriel Zapata', idNumber: '5000111222' } });
    const res = await get('/people', '&search=zapata');
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ name: 'Uriel Zapata', idNumber: '5000111222' });
    expect(res.body.data[0].units.map((u) => u.number).sort()).toEqual(['901', '902']);
    expect(res.body.data[0].missing).toContain('phone');
    expect(res.body.pagination.total).toBe(1);
    const none = await request(app).get(`/api/complex/people?companyId=${ctx.otherCompany._id}`).set(ctx.admin);
    expect(none.statusCode).toBeGreaterThanOrEqual(400);
    const theirs = await request(app).get(`/api/complex/people?companyId=${ctx.otherCompany._id}&search=zapata`).set(ctx.otherAdmin);
    expect(theirs.body.data).toEqual([]);
  });

  it('finds people by a phone typed with the country code', async () => {
    const unit = await newUnit('1001');
    await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Vera Prueba', phone: '316 000 0006' } });
    const res = await get('/people', `&search=${encodeURIComponent('+57 316 000 0006')}`);
    expect(res.body.data.map((p) => p.name)).toContain('Vera Prueba');
  });

  it('answers 404 when the person of a link is gone, and 409 when the contact index trips', async () => {
    const unit = await newUnit('1002');
    const a = await post(`/units/${unit._id}/residents`, { role: 'owner', person: { name: 'Wally Prueba' } });
    await Client.deleteOne({ _id: a.body.data.person._id });
    const gone = await put(`/residents/${a.body.data.resident._id}`, { person: { name: 'Otro' } });
    expect(gone.statusCode).toBe(404);
    expect(gone.body.message).toMatch(/persona/);
    // a second contact slipping past the checks hits the unique index and answers 409
    const { inTransaction } = await import('../src/services/complex/residents.service.js');
    const c = await Client.create({ tenantId: ctx.tenant._id, companyId: ctx.company._id, name: 'Xime Prueba' });
    await expect(inTransaction((session) => UnitResident.create([{ tenantId: ctx.tenant._id, companyId: ctx.company._id, unitId: unit._id, clientId: c._id, role: 'tenant', from: '2026-01-01', isBillingContact: true }], { session })))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/contacto de cobro/) });
  });

  it('clears the contact flag of the owners it closes', async () => {
    const unit = await newUnit('1003');
    const first = await post(`/units/${unit._id}/residents`, { role: 'owner', from: '2025-01-01', person: { name: 'Yuri Prueba' } });
    await post(`/units/${unit._id}/change-owner`, { from: '2026-02-01', person: { name: 'Zoe Prueba' } });
    const old = await UnitResident.findById(first.body.data.resident._id);
    expect(old).toMatchObject({ to: '2026-02-01', isBillingContact: false });
    const audit = await AuditLog.findOne({ tenantId: ctx.tenant._id, action: 'CHANGE_UNIT_OWNER', targetId: String(unit._id) });
    expect(audit.details.closedContactId).toBe(String(first.body.data.person._id));
  });
});

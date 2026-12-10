import request from 'supertest';
import XLSX from 'xlsx';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';

// «Logs del sistema» (superadmin): who did it, where, the full details, the filters and the Excel download
describe('System logs', () => {
  const stamp = Date.now();
  const email = `logs.${stamp}@example.com`;
  const ctx = {};

  const binary = (res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  };

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Logs', fullName: 'Logs Admin', email, password: 'Password123', confirmPassword: 'Password123',
      tenantName: `Inmobiliaria logs ${stamp}`, companyName: `Proyecto logs ${stamp}`,
    });
    ctx.tenantId = res.body.data.tenant._id;
    ctx.companyId = res.body.data.company._id;
    const account = await UserAccount.findOne({ email });
    const user = await User.findOne({ accountId: account._id });
    ctx.accountId = account._id;
    const token = (role) => generateAccessToken({ accountId: account._id, userId: user._id, tenantId: user.tenantId, role });
    ctx.superadmin = token('superadmin');
    ctx.tenantAdmin = token('tenant_admin');
    await AuditLog.create([
      { userId: account._id, userFullName: 'Ana Cartera', userEmail: `ana.${stamp}@example.com`, role: 'jefe_cartera', action: 'APPROVE_PAYMENT', module: 'PAYMENTS', tenantId: ctx.tenantId, companyId: ctx.companyId, targetId: `pay-${stamp}`, details: { amount: 835000, note: 'x'.repeat(400) }, ip: '10.0.0.1', createdAt: new Date('2026-12-08T15:00:00Z') },
      { userId: account._id, userFullName: 'Luis Ventas', userEmail: `luis.${stamp}@example.com`, role: 'vendedor', action: 'SELL_LOT', module: 'LOTS', tenantId: ctx.tenantId, companyId: ctx.companyId, targetId: `lot-${stamp}`, createdAt: new Date('2026-12-01T15:00:00Z') },
    ]);
  });

  afterAll(async () => {
    await AuditLog.deleteMany({ tenantId: ctx.tenantId });
    await AuditLog.deleteMany({ userId: ctx.accountId });
    await Company.deleteMany({ tenantId: ctx.tenantId });
    await Tenant.deleteMany({ _id: ctx.tenantId });
    await User.deleteMany({ accountId: ctx.accountId });
    await UserAccount.deleteOne({ _id: ctx.accountId });
  });

  const list = (params) => request(app).get('/api/admin-users/logs').query({ tenantId: ctx.tenantId, ...params }).set('Authorization', `Bearer ${ctx.superadmin}`);

  it('only the superadmin reads them', async () => {
    const res = await request(app).get('/api/admin-users/logs').set('Authorization', `Bearer ${ctx.tenantAdmin}`);
    expect(res.statusCode).toBe(403);
  });

  it('each log brings who did it, the inmobiliaria and project names, the full details and the page count', async () => {
    const res = await list({ limit: 1 });
    expect(res.statusCode).toBe(200);
    const [log] = res.body.data.logs;
    expect(log.userFullName).toBe('Ana Cartera');
    expect(log.tenantName).toBe(`Inmobiliaria logs ${stamp}`);
    expect(log.companyName).toBe(`Proyecto logs ${stamp}`);
    expect(log.details.note).toHaveLength(400);
    expect(res.body.data.pagination).toMatchObject({ total: 2, pages: 2 });
  });

  it('filters by Bogotá dates and searches the action literally', async () => {
    const byDate = await list({ from: '2026-12-08', to: '2026-12-08' });
    expect(byDate.body.data.logs.map((l) => l.action)).toEqual(['APPROVE_PAYMENT']);
    const byAction = await list({ search: 'sell_lot' });
    expect(byAction.body.data.logs.map((l) => l.action)).toEqual(['SELL_LOT']);
    const odd = await list({ search: '(+' });
    expect(odd.statusCode).toBe(200);
    expect(odd.body.data.logs).toHaveLength(0);
  });

  it('downloads the filtered logs as Excel and records the download', async () => {
    const res = await request(app).get('/api/admin-users/logs/export').query({ tenantId: ctx.tenantId, module: 'PAYMENTS' })
      .set('Authorization', `Bearer ${ctx.superadmin}`).buffer(true).parse(binary);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/logs-operix-.*\.xlsx/);
    const rows = XLSX.utils.sheet_to_json(XLSX.read(res.body).Sheets.Logs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ Usuario: 'Ana Cartera', Proyecto: `Proyecto logs ${stamp}`, Acción: 'APPROVE_PAYMENT' });
    expect(JSON.parse(rows[0].Detalles).note).toHaveLength(400);
    expect(await AuditLog.countDocuments({ userId: ctx.accountId, action: 'EXPORT_SYSTEM_LOGS' })).toBe(1);
  });

  it('lists the modules and actions for the filters', async () => {
    const res = await request(app).get('/api/admin-users/logs/metadata').set('Authorization', `Bearer ${ctx.superadmin}`);
    expect(res.body.data.actions).toEqual(expect.arrayContaining(['APPROVE_PAYMENT', 'SELL_LOT']));
  });
});

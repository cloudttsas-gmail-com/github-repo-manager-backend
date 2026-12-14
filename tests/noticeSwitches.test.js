import 'dotenv/config';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import AuditLog from '../src/models/AuditLog.js';

const stamp = Date.now();
const password = 'Password123!';

describe('Notice switches: reason and author of each change', () => {
  let org;
  const auth = (req) => req.set('Authorization', `Bearer ${org.token}`);
  const url = (notice) => `/api/whatsapp/notices/${notice}?companyId=${org.companyId}`;

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner switches', fullName: 'Owner switches', email: `owner.${stamp}@switches.test`, password, confirmPassword: password,
      tenantName: `Tenant switches ${stamp}`, companyName: `Company switches ${stamp}`,
    });
    if (!res.body.data) throw new Error(JSON.stringify(res.body));
    org = { token: res.body.data.accessToken, companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId) };
  });

  afterAll(async () => {
    await AuditLog.deleteMany({ tenantId: org.tenantId });
    await UserCompany.deleteMany({ tenantId: org.tenantId });
    await User.deleteMany({ tenantId: org.tenantId });
    await Company.deleteMany({ tenantId: org.tenantId });
    await Tenant.deleteMany({ _id: org.tenantId });
    await UserAccount.deleteMany({ email: /switches\.test$/ });
  });

  it('refuses to turn a notice off without a reason', async () => {
    const none = await auth(request(app).put(url('cuota_vencida'))).send({ enabled: false });
    expect(none.statusCode).toBe(400);
    expect(none.body.message).toBe('Escribe el motivo para apagar este aviso.');
    const blank = await auth(request(app).put(url('cuota_vencida'))).send({ enabled: false, reason: '   ' });
    expect(blank.statusCode).toBe(400);
    expect((await Company.findById(org.companyId).lean()).disabledNotices || []).not.toContain('cuota_vencida');
  });

  it('stores the reason and the author when it turns a notice off, and on again', async () => {
    const off = await auth(request(app).put(url('cuota_vencida'))).send({ enabled: false, reason: '  acuerdo con la junta ' });
    expect(off.statusCode).toBe(200);
    expect(off.body.data.enabled).toBe(false);
    expect(off.body.data.change.reason).toBe('acuerdo con la junta');
    expect(off.body.data.change.enabled).toBe(false);
    expect(off.body.data.change.by.role).toBeDefined();
    expect(off.body.data.change.by.name).toBeDefined();
    expect(off.body.data.change.by.email).toBe(`owner.${stamp}@switches.test`);
    expect(Object.keys(off.body.data.change.by).sort()).toEqual(['email', 'name', 'role']);
    expect(off.body.data.change.at).toBeDefined();

    const stored = (await Company.findById(org.companyId).lean()).noticeSwitchChanges.cuota_vencida;
    expect(stored.by.ip).toBeDefined();
    expect(stored.by.accountId).toBeDefined();

    const list = await auth(request(app).get(`/api/whatsapp/notices?companyId=${org.companyId}`));
    const row = list.body.data.switches.find((s) => s.notice === 'cuota_vencida');
    expect(row.change.reason).toBe('acuerdo con la junta');
    expect(list.body.data.switches.find((s) => s.notice === 'bienvenida').change).toBeNull();

    const audit = await AuditLog.findOne({ action: 'WHATSAPP_NOTICE_OFF', tenantId: org.tenantId }).lean();
    expect(audit.details.reason).toBe('acuerdo con la junta');

    const on = await auth(request(app).put(url('cuota_vencida'))).send({ enabled: true });
    expect(on.statusCode).toBe(200);
    expect(on.body.data.enabled).toBe(true);
    expect(on.body.data.change).toMatchObject({ enabled: true, reason: null });
    expect(on.body.data.change.by.role).toBeDefined();
  });
});

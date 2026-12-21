import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { requireBusinessType } from '../src/middleware/businessType.js';

const WRONG = 'WRONG_BUSINESS_TYPE';
const MESSAGE = 'Esta función no está disponible para este tipo de negocio.';

// Router files whose session routes only a real estate tenant can use
const CLOSED = [
  'category', 'transaction', 'import', 'dashboard', 'client', 'lot', 'payment', 'aiChat', 'knowledge',
  'escalation', 'portal', 'whatsapp', 'report', 'bonus', 'commissionPlan', 'commission', 'paymentSchedule',
  'paymentPlan', 'contract', 'contractTemplate', 'collectionAction', 'campaign', 'legalRequirement',
  'importReview', 'contractClauses', 'ai',
];
// Only a residential complex can use them
const COMPLEX_ONLY = ['complex'];
// Their session routes serve real estate and residential complexes (the interest policy: late interest)
const SHARED = ['interest'];
// Open to every business type
const OPEN = [
  'auth', 'admin', 'company', 'tenant', 'public', 'bank', 'limit', 'audit',
  'platformWhatsapp', 'platformMessages', 'platformPlans', 'platformSuperadmins', 'platformDataHealth', 'platformViewAs',
];

describe('requireBusinessType (pure)', () => {
  const run = (req, ...types) => {
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    let called = false;
    requireBusinessType(...types)(req, res, () => { called = true; });
    return { res, called };
  };

  it('lets the allowed type through', () => {
    expect(run({ user: { businessType: 'real_estate' } }, 'real_estate').called).toBe(true);
    expect(run({ user: { businessType: 'residential_complex' } }, 'residential_complex').called).toBe(true);
  });

  it('refuses another type with the code and the message', () => {
    const { res, called } = run({ user: { businessType: 'residential_complex' } }, 'real_estate');
    expect(called).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ success: false, code: WRONG, message: MESSAGE });
  });

  it('treats a request without a type as the default type and never throws', () => {
    expect(run({ user: {} }, 'real_estate').called).toBe(true);
    expect(run({ user: {} }, 'residential_complex').called).toBe(false);
    expect(run({}, 'real_estate').called).toBe(true);
  });
});

describe('routes closed by business type', () => {
  const stamp = Date.now();
  const ctx = {};
  const tenantIds = [];
  const accountIds = [];
  const companyIds = [];

  const makeMember = async (tenant, key, role) => {
    const account = await UserAccount.create({
      email: `${key}.${stamp}@btroutes.test`, passwordHash: 'Password123!', fullName: `Member ${key}`,
    });
    accountIds.push(account._id);
    const user = await User.create({ accountId: account._id, tenantId: tenant._id, role });
    const token = generateAccessToken({ accountId: account._id, userId: user._id, tenantId: tenant._id, role });
    return { Authorization: `Bearer ${token}` };
  };

  beforeAll(async () => {
    // The first request opens the database connection
    await request(app).get('/api/health');
    ctx.residential = await Tenant.create({ name: `Residential ${stamp}`, businessType: 'residential_complex', status: 'active' });
    ctx.realEstate = await Tenant.create({ name: `Real estate ${stamp}`, status: 'active' });
    tenantIds.push(ctx.residential._id, ctx.realEstate._id);
    ctx.resCompany = await Company.create({ tenantId: ctx.residential._id, name: `Res project ${stamp}`, slug: `res-${stamp}` });
    ctx.reCompany = await Company.create({ tenantId: ctx.realEstate._id, name: `RE project ${stamp}`, slug: `re-${stamp}` });
    companyIds.push(ctx.resCompany._id, ctx.reCompany._id);
    ctx.resAdmin = await makeMember(ctx.residential, 'resadmin', 'tenant_admin');
    ctx.reAdmin = await makeMember(ctx.realEstate, 'readmin', 'tenant_admin');
    ctx.resBuyer = await makeMember(ctx.residential, 'resbuyer', 'cliente');
    ctx.reBuyer = await makeMember(ctx.realEstate, 'rebuyer', 'cliente');
    ctx.root = await makeMember(ctx.realEstate, 'root', 'superadmin');
  });

  afterAll(async () => {
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: accountIds } });
    await Company.deleteMany({ _id: { $in: companyIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
  });

  // Routes that resolve the tenant: a superadmin picks the residential one, so no permission check
  // can answer before the type does. [method, path]
  const TENANT_ROUTES = [
    ['get', '/api/dashboard/summary'], ['get', '/api/clients'], ['get', '/api/lots'], ['get', '/api/payments/all'],
    ['post', '/api/ai/ask'], ['get', '/api/knowledge'], ['get', '/api/escalations'], ['get', '/api/whatsapp/config'],
    ['get', '/api/reports/sales'], ['get', '/api/bonuses'], ['get', '/api/commission-plans'], ['get', '/api/commissions'],
    ['post', '/api/payment-schedule/simulate'], ['get', '/api/payment-plan/policy'], ['get', '/api/contracts/terminated'],
    ['get', '/api/contract-templates'], ['get', '/api/collection-actions'], ['get', '/api/campaigns'],
    ['get', '/api/legal-requirement/settings'], ['get', '/api/import-review'],
    ['get', '/api/contract-clauses/settings'], ['get', '/api/import/export'], ['post', '/api/import/excel'],
    ['post', '/api/import/update-columns'], ['post', '/api/import/excel-lots'],
  ];

  it.each(TENANT_ROUTES)('%s %s answers WRONG_BUSINESS_TYPE to a superadmin working on a residential tenant', async (method, url) => {
    const res = await request(app)[method](`${url}?tenantId=${ctx.residential._id}`).set(ctx.root);
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe(WRONG);
    expect(res.body.message).toBe(MESSAGE);
  });

  // Routes that do not resolve the tenant: the type is the one of the token's tenant
  const SESSION_ROUTES = [['get', '/api/categories'], ['get', '/api/transactions'], ['get', '/api/import/update-columns']];

  it.each(SESSION_ROUTES)('%s %s answers WRONG_BUSINESS_TYPE to a residential tenant_admin', async (method, url) => {
    const res = await request(app)[method](url).set(ctx.resAdmin);
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe(WRONG);
  });

  it('a residential tenant_admin is refused on a real estate route', async () => {
    for (const url of ['/api/lots', '/api/clients', '/api/contracts/terminated']) {
      const res = await request(app).get(url).set(ctx.resAdmin);
      expect(res.statusCode).toBe(403);
    }
    const res = await request(app).get('/api/lots').set(ctx.resAdmin);
    expect(res.body.code).toBe(WRONG);
  });

  it('a real estate tenant_admin never gets WRONG_BUSINESS_TYPE', async () => {
    const urls = [
      ...TENANT_ROUTES.filter(([method]) => method === 'get').map(([, url]) => url),
      ...SESSION_ROUTES.map(([, url]) => url),
    ];
    for (const url of urls) {
      const res = await request(app).get(`${url}?companyId=${ctx.reCompany._id}`).set(ctx.reAdmin);
      expect(res.body.code).not.toBe(WRONG);
    }
  });

  it('a superadmin on the residential project is refused on /api/lots, on a real estate one is not', async () => {
    const closed = await request(app).get(`/api/lots?companyId=${ctx.resCompany._id}`).set(ctx.root);
    expect(closed.statusCode).toBe(403);
    expect(closed.body.code).toBe(WRONG);
    const open = await request(app).get(`/api/lots?companyId=${ctx.reCompany._id}`).set(ctx.root);
    expect(open.statusCode).toBe(200);
  });

  it('the portal refuses the buyer of a residential tenant and keeps the one of a real estate tenant', async () => {
    const closed = await request(app).get('/api/portal/summary').set(ctx.resBuyer);
    expect(closed.statusCode).toBe(403);
    expect(closed.body.code).toBe(WRONG);
    const open = await request(app).get('/api/portal/summary').set(ctx.reBuyer);
    expect(open.body.code).not.toBe(WRONG);
  });

  it('the portal still refuses a team session with its own 403', async () => {
    const res = await request(app).get('/api/portal/summary').set(ctx.reAdmin);
    expect(res.statusCode).toBe(403);
    expect(res.body.code).not.toBe(WRONG);
  });

  it('GET /api/complex/units refuses a real estate tenant_admin and a real estate superadmin', async () => {
    const closed = await request(app).get(`/api/complex/units?companyId=${ctx.reCompany._id}`).set(ctx.reAdmin);
    expect(closed.statusCode).toBe(403);
    expect(closed.body).toEqual({ success: false, code: WRONG, message: MESSAGE });
    const root = await request(app).get(`/api/complex/units?tenantId=${ctx.realEstate._id}&companyId=${ctx.reCompany._id}`).set(ctx.root);
    expect(root.statusCode).toBe(403);
    expect(root.body.code).toBe(WRONG);
  });

  it('GET /api/complex/units answers a list to a residential tenant_admin', async () => {
    const res = await request(app).get(`/api/complex/units?companyId=${ctx.resCompany._id}`).set(ctx.resAdmin);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: [] });
  });

  it('GET /api/complex/units refuses a residential member without the permission', async () => {
    const res = await request(app).get(`/api/complex/units?companyId=${ctx.resCompany._id}`).set(ctx.resBuyer);
    expect(res.statusCode).toBe(403);
    expect(res.body.code).not.toBe(WRONG);
  });

  it('keeps open what is not real estate only', async () => {
    expect((await request(app).get('/api/admin-users/all').set(ctx.resAdmin)).statusCode).toBe(200);
    expect((await request(app).get('/api/banks').set(ctx.resAdmin)).statusCode).toBe(200);
    // the official usury rate is open, and the interest policy serves the complex's late interest
    const usury = await request(app).get('/api/interest/usury').set(ctx.resAdmin);
    expect(usury.body.code).not.toBe(WRONG);
    const policy = await request(app).get(`/api/interest/policy?companyId=${ctx.resCompany._id}`).set(ctx.resAdmin);
    expect(policy.statusCode).toBe(200);
  });

  it('closes the call logs to a residential tenant_admin and keeps them for a real estate one', async () => {
    const clientId = ctx.reCompany._id;
    const calls = [
      (headers) => request(app).post('/api/ai/call-logs').set(headers).send({}),
      (headers) => request(app).get(`/api/ai/call-logs/client/${clientId}`).set(headers),
    ];
    for (const call of calls) {
      const closed = await call(ctx.resAdmin);
      expect(closed.statusCode).toBe(403);
      expect(closed.body.code).toBe(WRONG);
      const open = await call(ctx.reAdmin);
      expect(open.body.code).not.toBe(WRONG);
    }
  });

  it('keeps the public parts of the closed routers public', async () => {
    expect((await request(app).get('/api/import/template')).statusCode).toBe(200);
    expect((await request(app).get('/api/import/template-lots')).statusCode).toBe(200);
    const catalog = await request(app).get(`/api/lots/catalog/${ctx.resCompany._id}`);
    expect(catalog.body.code).not.toBe(WRONG);
    const webhook = await request(app).get('/api/whatsapp/webhook');
    expect(webhook.statusCode).not.toBe(401);
    expect(webhook.body.code).not.toBe(WRONG);
  });
});

describe('every mounted router is classified', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const appSource = fs.readFileSync(path.join(root, 'app.js'), 'utf8');

  // router variable -> file name without ".routes.js"
  const files = {};
  for (const m of appSource.matchAll(/import (\w+) from '\.\/routes\/(\w+)\.routes\.js'/g)) files[m[1]] = m[2];
  // each mount: its path and the router variable (the last argument; /api/ai is mounted twice)
  const mounts = [...appSource.matchAll(/app\.use\('(\/api\/[^']*)',\s*([^)]*)\)/g)]
    .map((m) => ({ mount: m[1], file: files[m[2].split(',').pop().trim()] }));

  it('finds the mounts', () => {
    expect(mounts.length).toBeGreaterThan(30);
    expect(mounts.every((m) => m.file)).toBe(true);
  });

  it('puts every mount in exactly one of CLOSED, OPEN, COMPLEX_ONLY or SHARED', () => {
    for (const { mount, file } of mounts) {
      const lists = [CLOSED, OPEN, COMPLEX_ONLY, SHARED].filter((list) => list.includes(file)).length;
      expect({ mount, file, lists }).toEqual({ mount, file, lists: 1 });
    }
  });

  it('lists no router twice or one that is not mounted', () => {
    const mounted = mounts.map((m) => m.file);
    for (const file of [...CLOSED, ...OPEN, ...COMPLEX_ONLY, ...SHARED]) expect(mounted).toContain(file);
  });

  it('closed routers use requireBusinessType and open ones do not', () => {
    for (const file of CLOSED) {
      const source = fs.readFileSync(path.join(root, 'routes', `${file}.routes.js`), 'utf8');
      expect({ file, closes: source.includes("requireBusinessType('real_estate')") }).toEqual({ file, closes: true });
    }
    // These apply middleware per route: every route line with a session must carry the check
    for (const file of ['import', 'ai']) {
      const lines = fs.readFileSync(path.join(root, 'routes', `${file}.routes.js`), 'utf8').split('\n')
        .filter((line) => /^router\.\w+\(/.test(line) && line.includes('protect'));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect({ file, line, closes: line.includes("requireBusinessType('real_estate')") }).toEqual({ file, line, closes: true });
      }
    }
    for (const file of COMPLEX_ONLY) {
      const source = fs.readFileSync(path.join(root, 'routes', `${file}.routes.js`), 'utf8');
      expect({ file, closes: source.includes("requireBusinessType('residential_complex')") }).toEqual({ file, closes: true });
    }
    for (const file of SHARED) {
      const source = fs.readFileSync(path.join(root, 'routes', `${file}.routes.js`), 'utf8');
      expect({ file, closes: source.includes("requireBusinessType('real_estate', 'residential_complex')") }).toEqual({ file, closes: true });
    }
    for (const file of OPEN) {
      const source = fs.readFileSync(path.join(root, 'routes', `${file}.routes.js`), 'utf8');
      expect({ file, closes: source.includes('requireBusinessType') }).toEqual({ file, closes: false });
    }
  });
});

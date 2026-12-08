import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UsuryRate from '../src/models/UsuryRate.js';
import AuditLog from '../src/models/AuditLog.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import {
  parseRate, usuryOf, monthlyRate, syncUsury, usuryFor, currentUsury,
} from '../src/services/usury.service.js';

// Usury rate from datos.gov.co (dataset pare-7x5i), with the API mocked
const stamp = Date.now();
const password = 'Password123!';
const row = (from, to, ibc, resolucion) => ({
  resolucion, vigencia_desde: `${from}T00:00:00.000`, vigencia_hasta: `${to}T00:00:00.000`,
  interes_bancario_corriente: ibc, modalidad: 'CONSUMO Y ORDINARIO',
});
const DECEMBER = row('2026-12-01', '2026-12-31', '19.51%', '1908');
const NOVEMBER = row('2026-11-01', '2026-11-30', '18.89%', '1707');
const respond = (body, ok = true) => Promise.resolve({ ok, status: ok ? 200 : 500, json: () => Promise.resolve(body) });

describe('Usury rate', () => {
  let fetchSpy;
  let tokenAs;

  beforeAll(async () => {
    const email = `usury.${stamp}@usury.test`;
    // The first request opens the database connection
    await request(app).post('/api/auth/register').send({
      name: 'Usury', fullName: 'Usury Owner', email, password, confirmPassword: password,
      tenantName: `Tenant usury ${stamp}`, companyName: `Project usury ${stamp}`,
    });
    const account = await UserAccount.findOne({ email });
    const user = await User.findOne({ accountId: account._id });
    tokenAs = (role) => generateAccessToken({ accountId: account._id, userId: user._id, tenantId: user.tenantId, role });
    await UsuryRate.deleteMany({});
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => fetchSpy.mockReset());
  afterAll(async () => {
    fetchSpy.mockRestore();
    await UsuryRate.deleteMany({});
  });

  it('reads the rate text and computes usury and the monthly rate', () => {
    expect(parseRate('19.51%')).toBe(19.51);
    expect(parseRate('19,51 %')).toBe(19.51);
    expect(parseRate('abc')).toBeNull();
    expect(parseRate('')).toBeNull();
    expect(parseRate('150%')).toBeNull();
    expect(usuryOf(19.51)).toBe(29.27);
    expect(monthlyRate(29.27)).toBeCloseTo(2.16, 2);
  });

  it('loads 24 months when empty and saves each period once', async () => {
    fetchSpy.mockImplementation(() => respond([DECEMBER, NOVEMBER]));
    expect(await syncUsury()).toEqual({ added: 2 });
    expect(fetchSpy.mock.calls[0][0]).toContain('%24limit=24');

    const december = await UsuryRate.findOne({ resolution: '1908' }).lean();
    expect(december).toMatchObject({ ibcEA: 19.51, usuryEA: 29.27, source: 'datos.gov.co' });

    // A second run with a different value for a past month never overwrites it
    fetchSpy.mockImplementation(() => respond([{ ...DECEMBER, interes_bancario_corriente: '25.00%' }]));
    expect(await syncUsury()).toEqual({ added: 0 });
    expect(fetchSpy.mock.calls.at(-1)[0]).toContain('%24limit=3');
    expect((await UsuryRate.findOne({ resolution: '1908' }).lean()).ibcEA).toBe(19.51);
  });

  it('ignores rows it cannot read and never throws', async () => {
    fetchSpy.mockImplementation(() => respond([{ ...DECEMBER, vigencia_desde: '2027-01-01T00:00:00.000', interes_bancario_corriente: 'abc' }, {}]));
    expect(await syncUsury()).toEqual({ added: 0 });
    fetchSpy.mockImplementation(() => respond({ error: 'down' }, false));
    expect(await syncUsury()).toMatchObject({ added: 0, error: expect.any(String) });
    fetchSpy.mockImplementation(() => Promise.reject(new Error('network')));
    expect(await syncUsury()).toMatchObject({ added: 0, error: 'network' });
  });

  it('finds the period of a date and says when the current month is missing', async () => {
    expect((await usuryFor(new Date('2026-11-15T12:00:00-05:00'))).resolution).toBe('1707');
    expect(await currentUsury(new Date('2026-12-20T10:00:00-05:00'))).toMatchObject({ stale: false, rate: { resolution: '1908' } });
    expect(await currentUsury(new Date('2027-01-03T10:00:00-05:00'))).toMatchObject({ stale: true, rate: { resolution: '1908' } });
  });

  it('serves the current rate and its history to the team', async () => {
    const res = await request(app).get('/api/interest/usury').set('Authorization', `Bearer ${tokenAs('auxiliar_cartera')}`);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.history.length).toBeGreaterThanOrEqual(2);
    expect(res.body.data).toHaveProperty('stale');
  });

  it('only the superadmin loads a rate by hand', async () => {
    const body = { validFrom: '2027-01-01', validTo: '2027-01-31', ibcEA: 19.8, resolution: '2001' };
    const denied = await request(app).post('/api/interest/usury').set('Authorization', `Bearer ${tokenAs('gerente')}`).send(body);
    expect(denied.statusCode).toBe(403);

    const created = await request(app).post('/api/interest/usury').set('Authorization', `Bearer ${tokenAs('superadmin')}`).send(body);
    expect(created.statusCode).toBe(201);
    expect(created.body.data).toMatchObject({ ibcEA: 19.8, usuryEA: 29.7, source: 'manual', resolution: '2001' });
    expect(await AuditLog.findOne({ action: 'CREATE_USURY_RATE', targetId: created.body.data._id })).not.toBeNull();

    const again = await request(app).post('/api/interest/usury').set('Authorization', `Bearer ${tokenAs('superadmin')}`).send(body);
    expect(again.statusCode).toBe(409);

    const wrong = await request(app).post('/api/interest/usury').set('Authorization', `Bearer ${tokenAs('superadmin')}`).send({ ...body, validFrom: '2027-02-01', validTo: '2027-02-28', ibcEA: 'x' });
    expect(wrong.statusCode).toBe(400);
  });
});

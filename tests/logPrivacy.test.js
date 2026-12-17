import { jest } from '@jest/globals';
import fs from 'fs';
import util from 'util';
import request from 'supertest';

// The proof of payment goes to a public address that opens without a session
const FILE_URL = 'https://files.test/payments/proof.jpg';
jest.unstable_mockModule('../src/utils/storage.js', () => ({
  uploadToR2: async () => FILE_URL, deleteFromR2: async () => undefined, buildObjectKey: (f, n) => `${f}/${n}`,
}));

const { default: app } = await import('../src/app.js');
const { as, organizations } = await import('./helpers/organizations.js');
const { default: Client } = await import('../src/models/Client.js');
const { default: Company } = await import('../src/models/Company.js');
const { default: Contract } = await import('../src/models/Contract.js');
const { default: Lot } = await import('../src/models/Lot.js');
const { default: Quota } = await import('../src/models/Quota.js');
const { default: PaymentAttempt } = await import('../src/models/PaymentAttempt.js');
const { default: UserAccount } = await import('../src/models/UserAccount.js');
const { default: VerificationToken } = await import('../src/models/VerificationToken.js');
const { registerPortalUserForClient, resendWelcomeNotification, sendPaymentPlanEmail } = await import('../src/utils/clientAuthHelper.js');
const { sendWhatsApp, sendEmail } = await import('../src/utils/notifications.js');
const { errorForLog, pathForLog, stackForLog } = await import('../src/utils/logPrivacy.js');
const { default: errorHandler } = await import('../src/middleware/errorHandler.js');

describe('Personal data stays out of the server logs', () => {
  const { stamp, createOrganization, cleanup } = organizations('logprivacy.test');
  const person = { name: 'Filomena Registrada', idNumber: `1${stamp}`, phone: '3114445566', email: `filomena.${stamp}@logprivacy.test` };
  const PERSONAL = [person.name, 'Filomena', person.idNumber, person.phone, person.email, FILE_URL];
  let org;
  let client;
  let quota;
  let lines;
  const spies = [];

  const logged = () => lines.join('\n');
  const expectNothingPersonal = (...more) => [...PERSONAL, ...more].forEach((value) => expect(logged()).not.toContain(value));

  beforeAll(async () => {
    org = await createOrganization('logs');
    client = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, ...person });
    const lot = await Lot.create({ tenantId: org.tenantId, companyId: org.companyId, lotNumber: `L${stamp}`, area: 100, price: 1000000 });
    const contract = await Contract.create({ tenantId: org.tenantId, companyId: org.companyId, client: client._id, lot: lot._id, totalValue: 1000000 });
    quota = await Quota.create({ tenantId: org.tenantId, companyId: org.companyId, contract: contract._id, type: 'normal', number: 1, value: 500000, dueDate: new Date() });
  });
  afterAll(() => cleanup(PaymentAttempt, Quota, Contract, Lot));

  beforeEach(() => {
    lines = [];
    ['log', 'info', 'warn', 'error'].forEach((method) => {
      spies.push(jest.spyOn(console, method).mockImplementation((...args) => { lines.push(util.format(...args)); }));
    });
  });
  afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()));

  it('a buyer who signs in for the first time', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: person.idNumber, password: person.idNumber, portal: 'cliente' });
    expect(res.statusCode).toBe(200);
    const { code } = await VerificationToken.findOne({ token: res.body.data.otpToken });
    expectNothingPersonal(code, res.body.data.otpToken);
  });

  it('a payment reported from the public page', async () => {
    const ask = await request(app).post(`/api/public/${org.slug}/verification/send-code`).send({ idNumber: person.idNumber, type: 'email' });
    const { token } = ask.body.data;
    const { code } = await VerificationToken.findOne({ token });
    await request(app).post(`/api/public/${org.slug}/verification/verify-code`).send({ token, code });
    const res = await request(app).post('/api/public/report-payment')
      .field({ quotaId: String(quota._id), amount: '1000', bank: 'Banco', paymentDate: '2026-12-01', paymentMethod: 'Transferencia', phone: person.phone, email: person.email, otpToken: token, observations: `Soy ${person.name}` })
      .attach('capture', Buffer.from('x'), { filename: 'proof.jpg', contentType: 'image/jpeg' });
    expect(res.statusCode).toBe(200);
    expect(await PaymentAttempt.countDocuments({ clientId: client._id })).toBe(1);
    expectNothingPersonal(code, token);
  });

  it('a payment registered by the team', async () => {
    const res = await as(org.token).post(`/api/payments/manual?companyId=${org.companyId}`)
      .field({ quotaId: String(quota._id), amount: '1000', bank: 'Efectivo', paymentMethod: 'Efectivo', paymentDate: '2026-12-01', observations: `Pagó ${person.name}`, companyId: org.companyId })
      .attach('capture', Buffer.from('x'), { filename: 'proof.jpg', contentType: 'image/jpeg' });
    expect(res.statusCode).toBe(200);
    expectNothingPersonal();
  });

  it('the welcome, the payment plan and the resent link', async () => {
    const other = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, ...person, idNumber: `2${stamp}`, email: `otra.${stamp}@logprivacy.test` });
    const company = await Company.findById(org.companyId);
    await registerPortalUserForClient(other, org.tenantId, company._id);
    await registerPortalUserForClient(other, org.tenantId, company._id);
    await sendPaymentPlanEmail(other, [quota], null, company._id);
    await resendWelcomeNotification(other, org.tenantId, company._id);
    expectNothingPersonal(other.idNumber, other.email, other.validationToken);
  });

  it('a message and an email, with the sends off', async () => {
    await sendWhatsApp(person.phone, `Hola ${person.name}`);
    await sendEmail(person.email, 'Asunto', '<p>x</p>');
    expectNothingPersonal();
  });

  it('an address with the document or a one-time link that ends in an error', async () => {
    const link = 'a'.repeat(64);
    await request(app).get(`/api/public/${org.slug}/client/9${stamp}`);
    await request(app).get(`/api/public/${org.slug}/client-validation/${link}`);
    expect(logged()).toContain('404');
    expectNothingPersonal(`9${stamp}`, link);
  });

  it('an error that names the person', async () => {
    const duplicate = await UserAccount.create({ email: person.email, passwordHash: 'Password123!', fullName: person.name }).then(() => null, (error) => error);
    const error = duplicate || await UserAccount.create({ email: person.email, passwordHash: 'Password123!', fullName: person.name }).catch((e) => e);
    expect(error.message).toContain(person.email);
    expect(errorForLog(error)).not.toContain(person.email);
    expect(errorForLog(error)).toContain('E11000');
    expect(errorForLog(new Error(`No llegó a +57 ${person.phone.slice(0, 3)} ${person.phone.slice(3)}`))).toBe('Error: No llegó a [number]');
    expect(errorForLog(new Error('Contract 6b22e47a2228aa8f9aaf9d5d not found'))).toContain('6b22e47a2228aa8f9aaf9d5d');
    expect(pathForLog('/api/clients/6b22e47a2228aa8f9aaf9d5d')).toBe('/api/clients/6b22e47a2228aa8f9aaf9d5d');
  });

  it('an error that ends a request, wherever it is caught', () => {
    const error = new Error(`No se pudo escribir a ${person.email}, documento ${person.idNumber}`);
    const res = { status: () => ({ json: () => undefined }) };
    errorHandler(error, { path: '/api/clients', method: 'POST', headers: {} }, res, () => undefined);
    expect(logged()).toContain('No se pudo escribir a [email], documento [number]');
    expectNothingPersonal();
    // With where it failed, and nothing of what it quotes
    expect(stackForLog(error)).toMatch(/No se pudo escribir a \[email\][\s\S]*logPrivacy\.test\.js:\d+/);
    expect(stackForLog(undefined)).toBe('');
  });

  it('no error is printed whole: its message and its fields quote the value that failed', () => {
    const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return entry.name === 'scripts' ? [] : files(path); // run by hand, in a terminal
      return path.endsWith('.js') ? [path] : [];
    });
    const whole = /console\.\w+\([^\n]*[,(]\s*(e|err|error|\w+(Err|Error))\)/;
    const found = files('src').flatMap((path) => fs.readFileSync(path, 'utf8').split('\n')
      .flatMap((line, i) => (whole.test(line) && !/ForLog\(/.test(line) ? [`${path}:${i + 1}`] : [])));
    expect(found).toEqual([]);
  });
});

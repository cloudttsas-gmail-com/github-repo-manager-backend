import { jest } from '@jest/globals';
import Company from '../src/models/Company.js';
import PlatformWhatsappNumber from '../src/models/PlatformWhatsappNumber.js';
import { companyWhatsAppAccount } from '../src/services/whatsappTemplates.service.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { settleTemplateJobs } from '../src/controllers/whatsapp.controller.js';
import { encryptSecret } from '../src/utils/secretBox.js';
import { migrateWhatsappSecrets } from '../src/scripts/encryptWhatsappSecrets.js';
import { as, organizations } from './helpers/organizations.js';

const SCOPES = ['whatsapp_business_management', 'whatsapp_business_messaging'];
const ENCRYPTED = /^v\d+:[^:]+:[^:]+:[^:]+$/;
const KEYS = ['PLATFORM_SECRETS_KEY', 'PLATFORM_SECRETS_KEY_VERSION', 'PLATFORM_SECRETS_KEY_V1', 'META_APP_ID', 'META_APP_SECRET'];

describe('WhatsApp credentials of each project are kept encrypted', () => {
  const { stamp, createOrganization, cleanup } = organizations('secretstorage.test');
  const saved = {};
  let org;
  let calls;
  let spies;

  const integrationsOf = async () => (await Company.findById(org.companyId).lean()).integrations;
  const store = (values) => Company.collection.updateOne({ _id: org.company._id }, { $set: {
    integrations: { whatsappEnabled: true, whatsappConnectedAt: new Date(), whatsappPhoneId: `phone-${stamp}`, whatsappWabaId: `waba-${stamp}`, ...values },
  } });
  const connect = (path, body) => as(org.token).post(`/api/whatsapp/${path}?companyId=${org.companyId}`).send(body);
  const signup = { code: 'EA-signup-token', wabaId: `waba-${stamp}`, phoneNumberId: `phone-${stamp}`, mode: 'cloud' };
  const byHand = { phoneNumberId: `9${stamp}`, wabaId: `8${stamp}`, accessToken: 'EAAmanual', mode: 'cloud', pin: '482913' };

  beforeAll(async () => {
    org = await createOrganization('secrets');
    org.company = await Company.findById(org.companyId);
  });
  afterAll(() => cleanup());

  beforeEach(async () => {
    KEYS.forEach((key) => { saved[key] = process.env[key]; delete process.env[key]; });
    Object.assign(process.env, { PLATFORM_SECRETS_KEY: 'a'.repeat(64), META_APP_ID: 'app-test', META_APP_SECRET: 'secret-test' });
    await Company.collection.updateOne({ _id: org.company._id }, { $set: { integrations: {} } });
    calls = [];
    spies = [
      jest.spyOn(whatsappService, 'getTemplates').mockResolvedValue([]),
      jest.spyOn(whatsappService, 'createTemplate').mockResolvedValue({ id: 'tpl', status: 'PENDING' }),
      jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
        calls.push({ url: String(url), body: opts.body, auth: opts.headers?.Authorization });
        if (String(url).includes('/debug_token')) return { ok: true, json: async () => ({ data: { is_valid: true, expires_at: 0, scopes: SCOPES } }) };
        if (String(url).includes('/phone_numbers')) return { ok: true, json: async () => ({ data: [{ id: byHand.phoneNumberId }] }) };
        return { ok: true, json: async () => ({ success: true, id: 'x', h: 'x' }) };
      }),
    ];
  });
  afterEach(async () => {
    await PlatformWhatsappNumber.deleteMany({ phoneNumberId: `platform-${stamp}` });
    await settleTemplateJobs();
    spies.forEach((spy) => spy.mockRestore());
    KEYS.forEach((key) => { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; });
  });

  it('a connected number keeps its token and PIN encrypted, and sends with the real ones', async () => {
    expect((await connect('connect', signup)).statusCode).toBe(200);
    const stored = await integrationsOf();
    const { pin } = JSON.parse(calls.find((c) => c.url.endsWith('/register')).body);
    expect(stored.whatsappAccessToken).toMatch(ENCRYPTED);
    expect(stored.whatsappPin).toMatch(ENCRYPTED);
    expect(JSON.stringify(stored)).not.toContain('EA-signup-token');
    expect(JSON.stringify(stored)).not.toContain(`"${pin}"`);
    expect(companyWhatsAppAccount(await Company.findById(org.companyId))).toMatchObject({
      accessToken: 'EA-signup-token', phoneNumberId: signup.phoneNumberId, wabaId: signup.wabaId,
    });
  });

  it('a number connected by hand is kept the same way', async () => {
    expect((await connect('connect/manual', byHand)).statusCode).toBe(200);
    const stored = await integrationsOf();
    expect(stored.whatsappAccessToken).toMatch(ENCRYPTED);
    expect(stored.whatsappPin).toMatch(ENCRYPTED);
    expect(companyWhatsAppAccount(await Company.findById(org.companyId)).accessToken).toBe('EAAmanual');
  });

  it('a value saved before the encryption still works, with or without the key', async () => {
    await store({ whatsappAccessToken: 'EA:old:plain:token' });
    const company = await Company.findById(org.companyId);
    expect(companyWhatsAppAccount(company).accessToken).toBe('EA:old:plain:token');
    delete process.env.PLATFORM_SECRETS_KEY;
    expect(companyWhatsAppAccount(company).accessToken).toBe('EA:old:plain:token');
  });

  it('without the key nothing is connected and Meta is not called', async () => {
    delete process.env.PLATFORM_SECRETS_KEY;
    const answers = [await connect('connect', signup), await connect('connect/manual', byHand)];
    expect(answers.map((res) => res.statusCode)).toEqual([503, 503]);
    expect(answers[0].body.message).toMatch(/PLATFORM_SECRETS_KEY/);
    expect(calls).toHaveLength(0);
    expect((await integrationsOf()).whatsappPhoneId).toBeUndefined();
  });

  it('an encrypted number without its key is still connected, but cannot send', async () => {
    await store({ whatsappAccessToken: encryptSecret('EA-token') });
    const company = await Company.findById(org.companyId);
    delete process.env.PLATFORM_SECRETS_KEY;
    const account = companyWhatsAppAccount(company);
    expect(account).toBeTruthy();
    expect(() => account.accessToken).toThrow(/PLATFORM_SECRETS_KEY/);
  });

  it('after the key changes, the values of the previous version are read with the previous key', async () => {
    await store({ whatsappAccessToken: encryptSecret('EA-first') });
    const company = await Company.findById(org.companyId);
    Object.assign(process.env, { PLATFORM_SECRETS_KEY_V1: 'a'.repeat(64), PLATFORM_SECRETS_KEY: 'b'.repeat(64), PLATFORM_SECRETS_KEY_VERSION: 'v2' });
    expect(companyWhatsAppAccount(company).accessToken).toBe('EA-first');
    expect(encryptSecret('EA-second')).toMatch(/^v2:/);
  });

  describe('migration of the values already saved', () => {
    const plain = { whatsappAccessToken: 'EA-plain', whatsappPin: '123456', whatsappApiKey: 'api-plain' };
    const run = (options) => migrateWhatsappSecrets({ log: () => undefined, ...options });

    it('only counts unless it is told to write', async () => {
      await store(plain);
      const result = await run();
      expect(result.changed).toBeGreaterThanOrEqual(3);
      expect(await integrationsOf()).toMatchObject(plain);
    });

    it('encrypts once: a second run changes nothing', async () => {
      await store(plain);
      const before = (await Company.findById(org.companyId).lean()).updatedAt;
      await run({ apply: true });
      const first = await integrationsOf();
      Object.keys(plain).forEach((field) => expect(first[field]).toMatch(ENCRYPTED));
      expect(first).toMatchObject({ whatsappPhoneId: `phone-${stamp}`, whatsappEnabled: true });
      expect(companyWhatsAppAccount(await Company.findById(org.companyId)).accessToken).toBe('EA-plain');
      expect((await Company.findById(org.companyId).lean()).updatedAt).toEqual(before);

      expect((await run({ apply: true })).changed).toBe(0);
      expect(await integrationsOf()).toEqual(first);
    });

    it('takes the values to the current key version, the numbers of Operix included', async () => {
      await store(plain);
      await PlatformWhatsappNumber.create({ wabaId: 'w', phoneNumberId: `platform-${stamp}`, mode: 'cloud', accessTokenEncrypted: encryptSecret('EA-platform') });
      await run({ apply: true });
      Object.assign(process.env, { PLATFORM_SECRETS_KEY_V1: 'a'.repeat(64), PLATFORM_SECRETS_KEY: 'b'.repeat(64), PLATFORM_SECRETS_KEY_VERSION: 'v2' });
      await run({ apply: true });
      delete process.env.PLATFORM_SECRETS_KEY_V1; // the previous key is no longer needed
      expect((await integrationsOf()).whatsappAccessToken).toMatch(/^v2:/);
      expect(companyWhatsAppAccount(await Company.findById(org.companyId)).accessToken).toBe('EA-plain');
      expect((await PlatformWhatsappNumber.findOne({ phoneNumberId: `platform-${stamp}` })).accessTokenEncrypted).toMatch(/^v2:/);
    });

    it('can be undone, for a return to the previous version of the API', async () => {
      await store(plain);
      await run({ apply: true });
      await run({ apply: true, decrypt: true });
      expect(await integrationsOf()).toMatchObject(plain);
    });

    it('a value that cannot be read is reported and left as it was, without stopping the others', async () => {
      process.env.PLATFORM_SECRETS_KEY = 'c'.repeat(64);
      const lost = encryptSecret('EA-lost');
      process.env.PLATFORM_SECRETS_KEY = 'a'.repeat(64);
      process.env.PLATFORM_SECRETS_KEY_VERSION = 'v2';
      await store({ ...plain, whatsappAccessToken: lost });
      const result = await run({ apply: true });
      expect(result.failed).toBe(1);
      const stored = await integrationsOf();
      expect(stored.whatsappAccessToken).toBe(lost);
      expect(stored.whatsappPin).toMatch(/^v2:/);
    });

    it('does not write over a number that was connected again in the meantime', async () => {
      await store(plain);
      const updateOne = Company.updateOne.bind(Company);
      const spy = jest.spyOn(Company, 'updateOne').mockImplementationOnce(async (...args) => {
        await store({ ...plain, whatsappAccessToken: 'EA-new-connection' });
        return updateOne(...args);
      });
      await run({ apply: true });
      spy.mockRestore();
      expect(companyWhatsAppAccount(await Company.findById(org.companyId)).accessToken).toBe('EA-new-connection');
    });

    it('stops before reading anything without the key, and never prints a value', async () => {
      await store(plain);
      const lines = [];
      await migrateWhatsappSecrets({ apply: true, log: (line) => lines.push(line) });
      expect(lines.join('\n')).not.toMatch(/EA-plain|123456|api-plain|v1:/);
      delete process.env.PLATFORM_SECRETS_KEY;
      await expect(run({ apply: true })).rejects.toThrow(/PLATFORM_SECRETS_KEY/);
    });
  });
});

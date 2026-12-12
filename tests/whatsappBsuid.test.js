import crypto from 'crypto';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import { changedUserId, contactKey, inboundSender, isBsuid, recipientFields } from '../src/utils/whatsappIds.js';

// WhatsApp users with a username may write without sharing their phone: Meta sends their
// business-scoped user ID (BSUID) instead, in `from_user_id` and the contact's `user_id`.
describe('WhatsApp ids (phone or BSUID)', () => {
  it('tells a BSUID from a phone and addresses each one as Meta wants', () => {
    expect(isBsuid('CO.13491208655302741918')).toBe(true);
    expect(isBsuid('US.ENT.11815799212886844830')).toBe(true);
    expect(isBsuid('573001234567')).toBe(false);
    expect(isBsuid('+57 300 123 4567')).toBe(false);
    expect(contactKey('300 123 4567')).toBe('573001234567');
    expect(contactKey('CO.1349')).toBe('CO.1349');
    expect(recipientFields('3001234567')).toEqual({ to: '573001234567' });
    expect(recipientFields('CO.1349')).toEqual({ recipient: 'CO.1349' });
  });

  it('reads who wrote: the phone when Meta shares it, else the BSUID', () => {
    const bsuidOnly = inboundSender(
      { contacts: [{ user_id: 'CO.77', profile: { name: 'Ana', username: 'ana' } }] },
      { from_user_id: 'CO.77', type: 'text' },
    );
    expect(bsuidOnly).toEqual({ phone: null, userId: 'CO.77', profileName: 'Ana' });
    const both = inboundSender(
      { contacts: [{ wa_id: '573001234567', user_id: 'CO.77', profile: { name: 'Ana' } }] },
      { from: '573001234567', from_user_id: 'CO.77' },
    );
    expect(both).toEqual({ phone: '573001234567', userId: 'CO.77', profileName: 'Ana' });
    const phoneOnly = inboundSender({ contacts: [{ wa_id: '573001234567', profile: { name: 'Ana' } }] }, { from: '573001234567' });
    expect(phoneOnly).toEqual({ phone: '573001234567', userId: null, profileName: 'Ana' });
    expect(inboundSender({}, { from: '12' })).toEqual({ phone: null, userId: null, profileName: undefined });
  });

  it('reads a BSUID change from a system message', () => {
    expect(changedUserId({ type: 'system', system: { type: 'user_changed_user_id', body: 'User changed from CO.1 to CO.2' } })).toEqual({ previous: 'CO.1', next: 'CO.2' });
    expect(changedUserId({ type: 'system', system: { type: 'user_changed_number', previous_user_id: 'CO.1', user_id: 'CO.3' } })).toEqual({ previous: 'CO.1', next: 'CO.3' });
    expect(changedUserId({ type: 'text' })).toBeNull();
  });
});

describe('Integration Test - inbound WhatsApp from users without phone (BSUID) to a project number', () => {
  const stamp = Date.now();
  const email = `bsuid.${stamp}@whatsapp-bsuid.test`;
  const password = 'Password123';
  const phoneId = `bsuid-phone-${stamp}`;
  const buyerPhone = `57302${String(stamp).slice(-7)}`;
  const buyerBsuid = `CO.${stamp}1`;
  const strangerBsuid = `CO.${stamp}2`;
  let tenantId;
  let company;
  let buyer;
  let savedSecret;

  const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', process.env.META_APP_SECRET).update(raw).digest('hex');
  const webhook = (value) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneId }, ...value } }] }] });
    return request(app).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', sign(raw)).send(raw);
  };
  const until = async (check) => {
    for (let i = 0; i < 50; i += 1) {
      const result = await check();
      if (result) return result;
      await new Promise((r) => setTimeout(r, 40));
    }
    return check();
  };

  beforeAll(async () => {
    savedSecret = process.env.META_APP_SECRET;
    process.env.META_APP_SECRET = 'bsuid-secret';
    const res = await request(app).post('/api/auth/register').send({
      name: 'Bsuid', fullName: 'Bsuid Test', email, password, confirmPassword: password, tenantName: `Tenant bsuid ${stamp}`, companyName: `Project bsuid ${stamp}`,
    });
    expect(res.statusCode).toBe(201);
    const account = await UserAccount.findOne({ email });
    tenantId = (await User.findOne({ accountId: account._id })).tenantId;
    company = await Company.findOne({ tenantId });
    await Company.updateOne({ _id: company._id }, { 'integrations.whatsappPhoneId': phoneId, 'integrations.whatsappAccessToken': 'token' });
    buyer = await Client.create({ tenantId, companyId: company._id, name: 'Comprador Bsuid', idNumber: `B${stamp}`, phone: buyerPhone.slice(2) });
  });

  afterAll(async () => {
    const conversations = await Conversation.find({ tenantId: String(tenantId) }).select('_id').lean();
    await Message.deleteMany({ conversationId: { $in: conversations.map((c) => c._id) } });
    await Conversation.deleteMany({ tenantId: String(tenantId) });
    await Client.deleteMany({ tenantId });
    const account = await UserAccount.findOne({ email });
    if (account) {
      await Company.deleteMany({ tenantId });
      await Tenant.deleteMany({ _id: tenantId });
      await User.deleteMany({ accountId: account._id });
      await UserAccount.deleteOne({ _id: account._id });
    }
    if (savedSecret === undefined) delete process.env.META_APP_SECRET; else process.env.META_APP_SECRET = savedSecret;
  });

  it("keeps the buyer's BSUID, then finds their chat by it when Meta omits the phone, and a «Baja» still opts them out", async () => {
    await webhook({ contacts: [{ wa_id: buyerPhone, user_id: buyerBsuid, profile: { name: 'Comprador' } }], messages: [{ from: buyerPhone, from_user_id: buyerBsuid, id: `in1.${stamp}`, type: 'text', text: { body: 'Hola' } }] });
    const conv = await until(() => Conversation.findOne({ clientId: buyer._id, userId: buyerBsuid }).lean());
    expect(conv).toMatchObject({ waId: buyerPhone, userId: buyerBsuid });

    await webhook({ contacts: [{ user_id: buyerBsuid, profile: { name: 'Comprador', username: 'comprador' } }], messages: [{ from_user_id: buyerBsuid, id: `in2.${stamp}`, type: 'text', text: { body: 'Baja' } }] });
    await until(async () => (await Message.countDocuments({ conversationId: conv._id, direction: 'inbound' })) === 2);
    expect(await Message.countDocuments({ conversationId: conv._id, direction: 'inbound' })).toBe(2);
    await until(async () => (await Client.findById(buyer._id).lean()).contactConsent?.status === 'baja');
    expect((await Client.findById(buyer._id).lean()).contactConsent.status).toBe('baja');
  });

  it('opens a chat for a stranger known only by BSUID and follows a BSUID change', async () => {
    await webhook({ contacts: [{ user_id: strangerBsuid, profile: { name: 'Curioso', username: 'curioso' } }], messages: [{ from_user_id: strangerBsuid, id: `in3.${stamp}`, type: 'text', text: { body: '¿Hay lotes?' } }] });
    const conv = await until(() => Conversation.findOne({ tenantId: String(tenantId), waId: strangerBsuid }).lean());
    expect(conv).toMatchObject({ userId: strangerBsuid, lastMessage: '¿Hay lotes?' });
    expect(conv.clientId).toBeUndefined();

    const renamed = `CO.${stamp}9`;
    await webhook({ messages: [{ from_user_id: renamed, id: `sys.${stamp}`, type: 'system', system: { type: 'user_changed_user_id', body: `User changed from ${strangerBsuid} to ${renamed}` } }] });
    const after = await until(async () => {
      const c = await Conversation.findById(conv._id).lean();
      return c?.userId === renamed ? c : null;
    });
    expect(after).toMatchObject({ waId: renamed, userId: renamed });
    expect(await Message.countDocuments({ conversationId: conv._id })).toBe(1);
  });

  it('still drops a message with neither phone nor BSUID', async () => {
    const before = await Conversation.countDocuments({ tenantId: String(tenantId) });
    await webhook({ messages: [{ from: '123', id: `in4.${stamp}`, type: 'text', text: { body: 'x' } }] });
    await new Promise((r) => setTimeout(r, 300));
    expect(await Conversation.countDocuments({ tenantId: String(tenantId) })).toBe(before);
  });
});

import crypto from 'crypto';
import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import AuditLog from '../src/models/AuditLog.js';
import PlatformConversation from '../src/models/PlatformConversation.js';
import PlatformChatMessage from '../src/models/PlatformChatMessage.js';
import PlatformWhatsappNumber from '../src/models/PlatformWhatsappNumber.js';
import PlatformSetting from '../src/models/PlatformSetting.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { refreshServerWhatsApp } from '../src/services/platformWhatsapp.service.js';
import { storeWhatsappMedia, extensionFor } from '../src/services/whatsappMedia.service.js';
import { parseWhatsappMessage, messageLabel, templateSendParts, renderTemplateMessage, withQuotedReplies } from '../src/utils/whatsappMessage.js';

// Every kind of WhatsApp message a chat may get, as Meta's webhook sends it
describe('Reading WhatsApp messages of every kind', () => {
  it('keeps text, files, places, contacts, buttons and replies with a readable text', () => {
    expect(parseWhatsappMessage({ type: 'text', text: { body: 'Hola' }, context: { id: 'wamid.prev' } })).toEqual({ type: 'text', body: 'Hola', replyTo: 'wamid.prev' });

    const photo = parseWhatsappMessage({ type: 'image', image: { id: 'm1', mime_type: 'image/jpeg', caption: 'comprobante' } });
    expect(photo).toMatchObject({ type: 'image', body: 'comprobante', media: { id: 'm1', mimeType: 'image/jpeg', caption: 'comprobante' } });
    const voice = parseWhatsappMessage({ type: 'audio', audio: { id: 'm2', mime_type: 'audio/ogg; codecs=opus', voice: true } });
    expect(voice).toMatchObject({ type: 'audio', body: '🎤 Nota de voz', media: { voice: true } });
    expect(parseWhatsappMessage({ type: 'document', document: { id: 'm3', filename: 'recibo.pdf' } }).media.filename).toBe('recibo.pdf');
    expect(parseWhatsappMessage({ type: 'video', video: { id: 'm4' } }).body).toBe('🎥 Video');
    expect(parseWhatsappMessage({ type: 'sticker', sticker: { id: 'm5', animated: true } }).media.animated).toBe(true);

    expect(parseWhatsappMessage({ type: 'location', location: { latitude: 4.6, longitude: -74.08, name: 'Oficina' } }))
      .toMatchObject({ type: 'location', body: '📍 Ubicación: Oficina', location: { latitude: 4.6, longitude: -74.08, name: 'Oficina' } });
    expect(parseWhatsappMessage({ type: 'contacts', contacts: [{ name: { formatted_name: 'Ana Pérez' }, phones: [{ phone: '+57 300 1234567' }], emails: [{ email: 'ana@x.co' }] }] }))
      .toMatchObject({ type: 'contacts', body: '👤 Contacto: Ana Pérez', contacts: [{ name: 'Ana Pérez', phones: ['+57 300 1234567'], emails: ['ana@x.co'] }] });

    expect(parseWhatsappMessage({ type: 'button', button: { text: 'Ya pagué', payload: 'paid' } })).toMatchObject({ type: 'button', body: 'Ya pagué', interactive: { kind: 'button', title: 'Ya pagué' } });
    expect(parseWhatsappMessage({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'l1', title: 'Lote 12', description: 'Etapa 2' } } }))
      .toMatchObject({ body: 'Lote 12', interactive: { kind: 'list_reply', description: 'Etapa 2' } });

    expect(parseWhatsappMessage({ type: 'reaction', reaction: { message_id: 'wamid.x', emoji: '👍' } })).toMatchObject({ type: 'reaction', reaction: { messageId: 'wamid.x', emoji: '👍' } });
    expect(parseWhatsappMessage({ type: 'unsupported', errors: [{ title: 'Message type unknown' }] })).toMatchObject({ type: 'unsupported' });
    expect(parseWhatsappMessage({ type: 'brand_new_kind' }).body).toMatch(/aún no muestra/);
    expect(messageLabel('document')).toBe('📄 Documento');
    expect(extensionFor('application/pdf')).toBe('pdf');
    expect(extensionFor('audio/ogg; codecs=opus')).toBe('ogg');
    expect(extensionFor('', 'Contrato.DOCX')).toBe('docx');
  });

  it('renders a template as the contact read it and quotes the message a reply answers', () => {
    const sent = templateSendParts([
      { type: 'header', parameters: [{ type: 'document', document: { link: 'https://files.test/estado.pdf', filename: 'estado.pdf' } }] },
      { type: 'body', parameters: [{ type: 'text', text: 'Ana' }, { type: 'text', text: '$200.000' }] },
    ]);
    expect(sent).toEqual({ templateParams: ['Ana', '$200.000'], media: { url: 'https://files.test/estado.pdf', filename: 'estado.pdf' } });
    const rendered = renderTemplateMessage({ templateName: 'aviso', ...sent }, [{
      name: 'aviso', language: 'es', components: [{ type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: 'Hola {{1}}, debes {{2}}.' }, { type: 'FOOTER', text: 'Operix' }, { type: 'BUTTONS', buttons: [{ text: 'Pagar' }] }],
    }]);
    expect(rendered).toEqual({ text: 'Hola Ana, debes $200.000.', header: { format: 'DOCUMENT', text: undefined, mediaUrl: 'https://files.test/estado.pdf' }, footer: 'Operix', buttons: ['Pagar'] });
    expect(renderTemplateMessage({ templateName: 'otra' }, []).text).toBeNull();

    const quoted = withQuotedReplies(
      [{ _id: 1, body: 'Sí', replyTo: 'w1' }, { _id: 2, body: 'x', replyTo: 'gone' }, { _id: 3, body: 'y' }],
      [{ w: 'w1', body: '¿Pagaste?', direction: 'outbound', type: 'text' }], 'w',
    );
    expect(quoted[0].replyTo).toEqual({ waMessageId: 'w1', body: '¿Pagaste?', direction: 'outbound', type: 'text' });
    expect(quoted[1].replyTo).toEqual({ waMessageId: 'gone' });
    expect(quoted[2].replyTo).toBeUndefined();
  });

  it('a file Operix cannot copy stays as not available, a link is used as it is', async () => {
    expect(await storeWhatsappMedia(null, { id: 'm1' })).toMatchObject({ unavailable: true });
    expect(await storeWhatsappMedia(null, { link: 'https://files.test/a.jpg' })).toEqual({ url: 'https://files.test/a.jpg' });
  });
});

describe('Integration Test - WhatsApp chats keep every kind of message', () => {
  const stamp = Date.now();
  const password = 'Password123';
  const email = `media.${stamp}@chat-media.test`;
  const operixPhone = `media-env-phone-${stamp}`;
  const projectPhone = `media-project-phone-${stamp}`;
  const contact = `57304${String(stamp).slice(-7)}`;
  const buyerPhone = `57305${String(stamp).slice(-7)}`;
  const saved = {};
  const ENV_KEYS = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_WABA_ID', 'META_APP_SECRET', 'ENABLE_NOTIFICATIONS'];
  let tokenAs;
  let superadmin;
  let company;
  let fetchSpy;
  const mediaCalls = [];

  const json = (body, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body, headers: { get: () => null } });
  const metaFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/messages')) return json({ messages: [{ id: `wamid.out.${stamp}.${Math.random()}` }] });
    if (u.includes('/message_templates')) return json({ data: [] });
    // Meta's media endpoint: the file info, then the file itself
    if (/\/media-id-/.test(u)) { mediaCalls.push(u); return json({ url: `https://lookaside.test/${u.split('/').pop()}`, mime_type: 'image/jpeg', file_size: 3 }); }
    if (u.startsWith('https://lookaside.test/')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, headers: { get: () => 'image/jpeg' } };
    return json({});
  };
  const as = (role, req) => req.set('Authorization', `Bearer ${tokenAs(role)}`);
  const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', process.env.META_APP_SECRET).update(raw).digest('hex');
  const webhook = (phoneNumberId, value) => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, ...value } }] }] });
    return request(app).post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', sign(raw)).send(raw);
  };
  const toOperix = (message, extra = {}) => webhook(operixPhone, { contacts: [{ wa_id: contact, profile: { name: 'Inmobiliaria Media' } }], messages: [{ from: contact, ...message }], ...extra });
  const until = async (check) => {
    for (let i = 0; i < 60; i += 1) {
      const result = await check();
      if (result) return result;
      await new Promise((r) => setTimeout(r, 40));
    }
    return check();
  };

  beforeAll(async () => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; });
    Object.assign(process.env, {
      WHATSAPP_ACCESS_TOKEN: `media-token-${stamp}`, WHATSAPP_PHONE_NUMBER_ID: operixPhone, WHATSAPP_WABA_ID: `media-waba-${stamp}`,
      META_APP_SECRET: 'media-secret', ENABLE_NOTIFICATIONS: 'true',
    });
    const res = await request(app).post('/api/auth/register').send({
      name: 'Media', fullName: 'Super Media', email, password, confirmPassword: password, tenantName: `Tenant media ${stamp}`, companyName: `Project media ${stamp}`,
    });
    expect(res.statusCode).toBe(201);
    await Promise.all([PlatformWhatsappNumber.deleteMany({}), PlatformSetting.deleteMany({}), PlatformConversation.deleteMany({}), PlatformChatMessage.deleteMany({})]);
    const account = await UserAccount.findOne({ email });
    superadmin = await User.findOne({ accountId: account._id });
    tokenAs = (role, extra = {}) => generateAccessToken({ accountId: account._id, userId: superadmin._id, tenantId: superadmin.tenantId, role, ...extra });
    company = await Company.findOne({ tenantId: superadmin.tenantId });
    await Company.updateOne({ _id: company._id }, {
      'integrations.whatsappConnectedAt': new Date(), 'integrations.whatsappAccessToken': 'project-token', 'integrations.whatsappPhoneId': projectPhone, 'integrations.whatsappWabaId': 'project-waba',
    });
    await Client.create({ tenantId: superadmin.tenantId, companyId: company._id, name: 'Comprador Media', idNumber: `M${stamp}`, phone: buyerPhone.slice(2) });
    await refreshServerWhatsApp();
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(metaFetch);
  });

  afterAll(async () => {
    fetchSpy?.mockRestore();
    await Promise.all([PlatformConversation.deleteMany({}), PlatformChatMessage.deleteMany({})]);
    const conversations = await Conversation.find({ tenantId: String(superadmin.tenantId) }).select('_id').lean();
    await Message.deleteMany({ conversationId: { $in: conversations.map((c) => c._id) } });
    await Conversation.deleteMany({ tenantId: String(superadmin.tenantId) });
    await Client.deleteMany({ tenantId: superadmin.tenantId });
    const account = await UserAccount.findOne({ email });
    if (account) {
      await AuditLog.deleteMany({ userId: account._id });
      await Company.deleteMany({ tenantId: superadmin.tenantId });
      await Tenant.deleteMany({ _id: superadmin.tenantId });
      await User.deleteMany({ accountId: account._id });
      await UserAccount.deleteOne({ _id: account._id });
    }
    ENV_KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    await refreshServerWhatsApp();
  });

  it("Operix's inbox keeps photos, places, contacts and buttons, quotes replies and puts reactions on their message", async () => {
    await toOperix({ id: `in.text.${stamp}`, type: 'text', text: { body: '¿Me envían el estado de cuenta?' } });
    const conversation = await until(() => PlatformConversation.findOne({ waId: contact }).lean());

    await toOperix({ id: `in.img.${stamp}`, type: 'image', image: { id: `media-id-${stamp}`, mime_type: 'image/jpeg', caption: 'el comprobante' } });
    const photo = await until(async () => {
      const m = await PlatformChatMessage.findOne({ waMessageId: `in.img.${stamp}` }).lean();
      return m?.media && (m.media.url || m.media.unavailable) ? m : null;
    });
    expect(photo).toMatchObject({ type: 'image', body: 'el comprobante', media: { id: `media-id-${stamp}`, mimeType: 'image/jpeg', caption: 'el comprobante' } });
    // Downloaded from Meta with the number's token; without R2 in tests the copy fails and says so
    expect(mediaCalls.some((u) => u.endsWith(`media-id-${stamp}`))).toBe(true);
    expect(photo.media.url || photo.media.unavailable).toBeTruthy();
    expect((await PlatformConversation.findById(conversation._id).lean()).lastMessage).toBe('📷 Foto: el comprobante');

    await toOperix({ id: `in.loc.${stamp}`, type: 'location', location: { latitude: 4.65, longitude: -74.05, name: 'Sala de ventas' }, context: { id: `in.text.${stamp}` } });
    await toOperix({ id: `in.card.${stamp}`, type: 'contacts', contacts: [{ name: { formatted_name: 'Asesor' }, phones: [{ phone: '+57 310 0000000' }] }] });
    await toOperix({ id: `in.btn.${stamp}`, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Sí, gracias' } } });
    await until(() => PlatformChatMessage.findOne({ waMessageId: `in.btn.${stamp}` }).lean());

    // The panel answers; the contact reacts to that answer: no new bubble, the emoji goes on the answer
    const reply = await as('superadmin', request(app).post(`/api/platform/whatsapp/conversations/${conversation._id}/messages`)).send({ text: 'Te lo enviamos hoy.' });
    expect(reply.statusCode).toBe(201);
    const answer = await PlatformChatMessage.findOne({ conversationId: conversation._id, direction: 'outbound', body: 'Te lo enviamos hoy.' }).lean();
    const before = await PlatformChatMessage.countDocuments({ conversationId: conversation._id });
    await toOperix({ id: `in.react.${stamp}`, type: 'reaction', reaction: { message_id: answer.waMessageId, emoji: '🙏' } });
    await until(async () => (await PlatformChatMessage.findById(answer._id).lean()).reactions?.length === 1);
    expect(await PlatformChatMessage.countDocuments({ conversationId: conversation._id })).toBe(before);

    // A message written from the WhatsApp Business app on the phone (coexistence echo) shows as sent
    await webhook(operixPhone, { message_echoes: [{ from: 'operix', to: contact, id: `echo.${stamp}`, type: 'text', text: { body: 'Escrito desde el celular' } }] });
    const echo = await until(() => PlatformChatMessage.findOne({ waMessageId: `echo.${stamp}` }).lean());
    expect(echo).toMatchObject({ direction: 'outbound', context: 'whatsapp_app', sentBy: { name: 'App de WhatsApp' }, body: 'Escrito desde el celular' });

    const chat = await as('superadmin', request(app).get(`/api/platform/whatsapp/conversations/${conversation._id}`));
    expect(chat.statusCode).toBe(200);
    const byId = Object.fromEntries(chat.body.data.messages.map((m) => [m.waMessageId, m]));
    expect(byId[`in.loc.${stamp}`]).toMatchObject({ type: 'location', location: { latitude: 4.65, name: 'Sala de ventas' }, replyTo: { waMessageId: `in.text.${stamp}`, body: '¿Me envían el estado de cuenta?', direction: 'inbound' } });
    expect(byId[`in.card.${stamp}`]).toMatchObject({ type: 'contacts', contacts: [{ name: 'Asesor', phones: ['+57 310 0000000'] }] });
    expect(byId[`in.btn.${stamp}`]).toMatchObject({ type: 'interactive', body: 'Sí, gracias', interactive: { kind: 'button_reply' } });
    expect(byId[answer.waMessageId].reactions).toEqual([expect.objectContaining({ emoji: '🙏', by: 'contact' })]);
    expect(byId[`in.react.${stamp}`]).toBeUndefined();

    // An empty emoji takes the reaction back
    await toOperix({ id: `in.unreact.${stamp}`, type: 'reaction', reaction: { message_id: answer.waMessageId, emoji: '' } });
    await until(async () => (await PlatformChatMessage.findById(answer._id).lean()).reactions?.length === 0);
  });

  it('a project chat keeps the buyer\'s voice note and document, statuses never step back, and echoes join the chat', async () => {
    const toProject = (message) => webhook(projectPhone, { contacts: [{ wa_id: buyerPhone, profile: { name: 'Comprador' } }], messages: [{ from: buyerPhone, ...message }] });
    await toProject({ id: `p.voice.${stamp}`, type: 'audio', audio: { id: `media-id-voice-${stamp}`, mime_type: 'audio/ogg', voice: true } });
    const voice = await until(async () => {
      const m = await Message.findOne({ waId: `p.voice.${stamp}` }).lean();
      return m?.media && (m.media.url || m.media.unavailable) ? m : null;
    });
    expect(voice).toMatchObject({ type: 'audio', direction: 'inbound', body: '🎤 Nota de voz', media: { voice: true, mimeType: 'audio/ogg' } });
    const conv = await Conversation.findById(voice.conversationId).lean();
    expect(conv.lastMessage).toBe('🎤 Nota de voz');

    await toProject({ id: `p.doc.${stamp}`, type: 'document', document: { id: `media-id-doc-${stamp}`, filename: 'cedula.pdf', mime_type: 'application/pdf' }, context: { id: `p.voice.${stamp}` } });
    await until(() => Message.findOne({ waId: `p.doc.${stamp}` }).lean());

    await webhook(projectPhone, { message_echoes: [{ from: 'project', to: buyerPhone, id: `p.echo.${stamp}`, type: 'text', text: { body: 'Recibido, gracias' } }] });
    const echo = await until(() => Message.findOne({ waId: `p.echo.${stamp}` }).lean());
    expect(echo).toMatchObject({ direction: 'outbound', context: 'whatsapp_app', conversationId: conv._id });

    await webhook(projectPhone, { statuses: [{ id: `p.echo.${stamp}`, status: 'read' }] });
    await until(async () => (await Message.findOne({ waId: `p.echo.${stamp}` }).lean()).status === 'read');
    await webhook(projectPhone, { statuses: [{ id: `p.echo.${stamp}`, status: 'delivered' }] });
    await new Promise((r) => setTimeout(r, 250));
    expect((await Message.findOne({ waId: `p.echo.${stamp}` }).lean()).status).toBe('read');

    const teamToken = tokenAs('tenant_admin', { companies: [String(company._id)] });
    const sent = await request(app).post(`/api/whatsapp/send?companyId=${company._id}`).set('Authorization', `Bearer ${teamToken}`).send({ phone: buyerPhone, text: 'Ya lo revisamos' });
    expect(sent.statusCode).toBe(200);
    const history = await request(app).get(`/api/whatsapp/history/conversation/${conv._id}?companyId=${company._id}`).set('Authorization', `Bearer ${teamToken}`);
    expect(history.statusCode).toBe(200);
    const doc = history.body.data.find((m) => m.waId === `p.doc.${stamp}`);
    expect(doc).toMatchObject({ type: 'document', media: { filename: 'cedula.pdf' }, replyTo: { waMessageId: `p.voice.${stamp}`, type: 'audio', direction: 'inbound' } });
    expect(history.body.data.find((m) => m.body === 'Ya lo revisamos')).toMatchObject({ direction: 'outbound', context: 'panel', sentBy: { name: 'Super Media' } });
  });
});

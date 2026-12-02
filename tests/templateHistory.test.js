import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../src/app.js';
import Tenant from '../src/models/Tenant.js';
import User from '../src/models/User.js';
import UserAccount from '../src/models/UserAccount.js';
import UserCompany from '../src/models/UserCompany.js';
import Company from '../src/models/Company.js';
import TemplateVersion from '../src/models/TemplateVersion.js';
import TemplateMedia from '../src/models/TemplateMedia.js';
import { buildRestoreEdit } from '../src/services/whatsappTemplates.service.js';
import { actorOf, ensureBaseline, findVersion, listVersions, recordVersion } from '../src/services/templateHistory.service.js';
import connectDB from '../src/config/database.js';

const stamp = Date.now();

describe('Template history: every change is kept and a template can go back to an earlier version', () => {
  let company;
  const meta = (extra = {}) => ({
    id: '900', name: 'recordatorio_demo', language: 'es', status: 'APPROVED', category: 'UTILITY', parameter_format: 'NAMED',
    components: [{ type: 'BODY', text: 'Hola {{nombre_comprador}}, tu cuota vence pronto.', example: { body_text_named_params: [{ param_name: 'nombre_comprador', example: 'Laura' }] } }],
    ...extra,
  });

  beforeAll(async () => {
    await connectDB();
    company = await Company.create({
      tenantId: new mongoose.Types.ObjectId(), name: `Historial ${stamp}`, slug: `historial-${stamp}`,
      integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: 'token', whatsappPhoneId: 'phone', whatsappWabaId: 'waba' },
    });
  });

  afterAll(async () => {
    await TemplateVersion.deleteMany({ companyId: company._id });
    await TemplateMedia.deleteMany({ companyId: company._id });
    await Company.deleteOne({ _id: company._id });
  });

  it('keeps the version found in Meta once, then each change with who made it and under which role', async () => {
    await ensureBaseline(company, meta());
    await ensureBaseline(company, meta());
    const user = { userId: new mongoose.Types.ObjectId(), fullName: 'Ana Cartera', role: 'jefe_cartera' };
    await recordVersion(company, meta({ components: [{ type: 'BODY', text: 'Hola {{nombre_comprador}}, gracias.' }] }), { action: 'edited', actor: actorOf(user) });

    const versions = await listVersions(company, meta());
    expect(versions.map((v) => v.action)).toEqual(['edited', 'found']);
    expect(versions[0].by).toMatchObject({ name: 'Ana Cartera', role: 'jefe_cartera' });
    expect(versions[1].by?.name).toBeUndefined();
    expect(versions[1].components[0].text).toMatch(/vence pronto/);
  });

  it('a version of another template is not found', async () => {
    const [version] = await listVersions(company, meta());
    expect(await findVersion(company, meta({ name: 'otra' }), version._id)).toBeNull();
  });

  it('going back sends the old parts as they were; an approved template keeps its category', async () => {
    const found = (await listVersions(company, meta())).find((v) => v.action === 'found');
    const edit = await buildRestoreEdit(company, meta({ category: 'MARKETING' }), found);
    expect(edit.category).toBeUndefined();
    expect(edit.parameter_format).toBe('NAMED');
    expect(edit.components[0].text).toBe('Hola {{nombre_comprador}}, tu cuota vence pronto.');
  });

  it('a notice of Operix only takes back its text, and only with its data', async () => {
    const notice = { id: '901', name: 'operix_pago_rechazado', language: 'es', status: 'APPROVED', category: 'UTILITY', components: [] };
    const old = { components: [{ type: 'BODY', text: 'Hola {{1}}, {{2}} no pudo aprobar el pago de {{3}} que reportó el {{4}}. Motivo: {{5}}. Puede reportarlo de nuevo.' }] };
    const edit = await buildRestoreEdit(company, notice, old);
    expect(edit.components.find((c) => c.type === 'BODY').text).toBe(old.components[0].text);
    await expect(buildRestoreEdit(company, notice, { components: [{ type: 'BODY', text: 'Hola {{1}}, pago no aprobado.' }] })).rejects.toThrow(/conservar/);
  });

  it('a media header gets a fresh sample; one in review is not edited', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url) => (
      String(url).includes('/uploads?')
        ? { ok: true, json: async () => ({ id: 'upload:1' }) }
        : { ok: true, json: async () => ({ h: 'fresh-handle' }) }
    ));
    try {
      const withDocument = { category: 'UTILITY', components: [{ type: 'HEADER', format: 'DOCUMENT', example: { header_handle: ['old'] } }, { type: 'BODY', text: 'Tu estado de cuenta.' }], media: { source: 'estado_cuenta' } };
      const savedAppId = process.env.META_APP_ID;
      process.env.META_APP_ID = 'app-test';
      let edit;
      try { edit = await buildRestoreEdit(company, meta(), withDocument); } finally {
        if (savedAppId === undefined) delete process.env.META_APP_ID; else process.env.META_APP_ID = savedAppId;
      }
      expect(edit.components[0].example).toEqual({ header_handle: ['fresh-handle'] });
      await expect(buildRestoreEdit(company, meta({ status: 'PENDING' }), withDocument)).rejects.toThrow(/revisando/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

});

/**
 * 27 Nov 2026 in api-dev: restoring recordatorio_demo to the version found in Meta answered 500.
 * That version had no parameter_format (the list of templates did not ask Meta for it), so the edit
 * went without parameter_format NAMED, Meta refused {{nombre_comprador}} as a position, and its
 * refusal was a plain Error, so the person only saw «error interno».
 */
describe('POST /api/whatsapp/templates/:id/restore against Meta', () => {
  const password = 'Password123!';
  const DAY = 24 * 60 * 60 * 1000;
  const editedBody = 'Hola {{nombre_comprador}}, tu cuota de {{valor_cuota}} vence pronto. ¡Gracias por estar al día!';
  const foundBody = 'Hola {{nombre_comprador}}, tu cuota de {{valor_cuota}} vence pronto.';
  let org;
  let foundId;
  let metaAnswer;
  const edits = [];
  const listUrls = [];
  // Meta's template as the list returns it: approved, with the edited text and variables by name
  const inMeta = () => ({
    id: '1483711673681246', name: 'recordatorio_demo', language: 'es', status: 'APPROVED', category: 'UTILITY', parameter_format: 'NAMED',
    components: [{ type: 'BODY', text: editedBody, example: { body_text_named_params: [{ param_name: 'nombre_comprador', example: 'Laura' }, { param_name: 'valor_cuota', example: '$ 850.000' }] } }],
  });
  let fetchSpy;

  const restore = (versionId) => request(app)
    .post(`/api/whatsapp/templates/1483711673681246/restore?companyId=${org.companyId}`)
    .set('Authorization', `Bearer ${org.token}`)
    .send({ versionId });

  beforeAll(async () => {
    // Without a .env (a fresh checkout), the sign-in still gets a key
    process.env.JWT_SECRET ||= 'template-restore-test-secret';
    process.env.JWT_REFRESH_SECRET ||= 'template-restore-test-refresh';
    const stampHttp = `${Date.now()}h`;
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner restore', fullName: 'Owner restore', email: `owner.restore.${stampHttp}@templates.test`,
      password, confirmPassword: password,
      tenantName: `Tenant restore ${stampHttp}`, companyName: `Company restore ${stampHttp}`,
    });
    org = { token: res.body.data.accessToken, companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId) };
    await Company.updateOne({ _id: org.companyId }, {
      'integrations.whatsappConnectedAt': new Date(), 'integrations.whatsappAccessToken': 'token',
      'integrations.whatsappPhoneId': `phone${stampHttp}`, 'integrations.whatsappWabaId': `waba${stampHttp}`,
    });
    const key = { tenantId: org.tenantId, companyId: org.companyId, templateId: '1483711673681246', name: 'recordatorio_demo', language: 'es', category: 'UTILITY' };
    // As saved in api-dev: the version found in Meta without parameterFormat, then the edit of 26 Nov
    const found = await TemplateVersion.create({ ...key, action: 'found', components: [{ type: 'BODY', text: foundBody, example: { body_text_named_params: [{ param_name: 'nombre_comprador', example: 'Laura' }] } }] });
    foundId = String(found._id);
    await TemplateVersion.collection.updateOne({ _id: found._id }, { $set: { createdAt: new Date(Date.now() - 7 * DAY) } });
    const edited = await TemplateVersion.create({ ...key, action: 'edited', parameterFormat: 'NAMED', components: inMeta().components });
    await TemplateVersion.collection.updateOne({ _id: edited._id }, { $set: { createdAt: new Date(Date.now() - 6 * DAY) } });

    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'GET') {
        listUrls.push(String(url));
        return { ok: true, status: 200, json: async () => ({ data: [inMeta()] }) };
      }
      const body = JSON.parse(opts.body);
      edits.push(body);
      if (metaAnswer) return metaAnswer;
      // What Meta does with named variables sent without parameter_format NAMED
      if (body.parameter_format !== 'NAMED') {
        return { ok: false, status: 400, json: async () => ({ error: { message: 'Invalid parameter', code: 100, error_user_title: 'Formato de parámetros no válido', error_user_msg: 'Los parámetros de la plantilla deben ser números.' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    });
  });

  afterAll(async () => {
    fetchSpy?.mockRestore();
    if (!org) return;
    await TemplateVersion.deleteMany({ companyId: org.companyId });
    const users = await User.find({ tenantId: org.tenantId }).select('accountId').lean();
    await UserCompany.deleteMany({ tenantId: org.tenantId });
    await User.deleteMany({ tenantId: org.tenantId });
    await UserAccount.deleteMany({ _id: { $in: users.map((u) => u.accountId) } });
    await Company.deleteMany({ tenantId: org.tenantId });
    await Tenant.deleteOne({ _id: org.tenantId });
  });

  it('asks Meta for parameter_format with the templates', async () => {
    await request(app).get(`/api/whatsapp/templates?all=true&companyId=${org.companyId}`).set('Authorization', `Bearer ${org.token}`);
    expect(listUrls.at(-1)).toMatch(/fields=[^&]*parameter_format/);
  });

  it('a refusal from Meta reaches the person as a 400 with Meta\'s reason, never as a 500', async () => {
    metaAnswer = { ok: false, status: 400, json: async () => ({ error: { message: 'Invalid parameter', code: 100, error_subcode: 2388299, error_user_title: 'Plantilla no válida', error_user_msg: 'El contenido no cumple las políticas.' } }) };
    const res = await restore(foundId);
    metaAnswer = null;
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Meta no aceptó el cambio: Plantilla no válida: El contenido no cumple las políticas/);
    expect(await TemplateVersion.countDocuments({ companyId: org.companyId, action: 'restored' })).toBe(0);
  });

  it('Meta failing on its side is a 502 with a clear message', async () => {
    metaAnswer = { ok: false, status: 500, json: async () => { throw new SyntaxError('Unexpected token <'); } };
    const res = await restore(foundId);
    metaAnswer = null;
    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/Intenta de nuevo/);
  });

  it('restores a version found without parameter_format: the edit goes NAMED, with a sample for every variable', async () => {
    const res = await restore(foundId);
    expect(res.status).toBe(200);
    const sent = edits.at(-1);
    expect(sent.parameter_format).toBe('NAMED');
    expect(sent.category).toBeUndefined();
    expect(sent.components[0].text).toBe(foundBody);
    expect(sent.components[0].example.body_text_named_params).toEqual([
      { param_name: 'nombre_comprador', example: 'Laura' },
      { param_name: 'valor_cuota', example: expect.any(String) },
    ]);
    const restored = await TemplateVersion.findOne({ companyId: org.companyId, action: 'restored' }).lean();
    expect(String(restored.restoredFrom)).toBe(foundId);
    expect(restored.fromStatus).toBe('APPROVED');
    expect(restored.parameterFormat).toBe('NAMED');
  });

  it('a second change within 24 hours is refused before reaching Meta, with the date it can be done', async () => {
    const before = edits.length;
    const res = await restore(foundId);
    expect(res.status).toBe(429);
    expect(res.body.message).toMatch(/una vez cada 24 horas.*podrás volver a editarla desde el/);
    expect(edits.length).toBe(before);
  });
});


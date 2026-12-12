import 'dotenv/config';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../src/app.js';
import UserAccount from '../src/models/UserAccount.js';
import User from '../src/models/User.js';
import UserCompany from '../src/models/UserCompany.js';
import Tenant from '../src/models/Tenant.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import ScheduledNotice from '../src/models/ScheduledNotice.js';
import AuditLog from '../src/models/AuditLog.js';
import { whatsappService } from '../src/services/whatsapp.service.js';
import { planQuotaReminders, processScheduledNotices } from '../src/services/automaticNotices.service.js';
import { DEFAULT_TEMPLATES, TEMPLATE_TRIGGERS } from '../src/services/whatsappTemplates.service.js';

/**
 * A quota due on a Sunday or a holiday: the reminder counts its days from the last business day
 * before (the day the buyer is asked to pay by) and, once the project's template is approved,
 * asks the buyer to pay by then (`operix_cuota_por_vencer_festivo`). Plan: planes/2026-12-11-aviso-pago-anticipado.md.
 */

const stamp = Date.now();
const password = 'Password123!';
// Due dates are stored at noon in Bogotá; reminders are planned and sent at 10:00 in Bogotá
const due = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
const at = (ymd) => new Date(`${ymd}T10:00:00-05:00`);
const FESTIVO = 'operix_cuota_por_vencer_festivo';

const bodyOf = (components) => components.find((c) => c.type === 'body').parameters.map((p) => p.text);

describe('Reminder of a quota due on a Sunday or a holiday', () => {
  let org;
  const sent = [];
  const original = {};
  let templateStatus = 'APPROVED';

  const buyer = async (key, phone, dueYmd) => {
    const client = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: `Comprador ${key}`, idNumber: `F${key}${stamp}`, phone });
    const contract = await Contract.create({ tenantId: org.tenantId, companyId: org.companyId, client: client._id, lot: new mongoose.Types.ObjectId(), totalValue: 1000000 });
    await Quota.create({
      tenantId: org.tenantId, companyId: org.companyId, contract: contract._id, number: 4, type: 'normal', value: 300000, status: 'pendiente', dueDate: due(dueYmd),
    });
    return client;
  };
  const company = () => Company.findById(org.companyId);
  const noticeOf = (client) => ScheduledNotice.findOne({ clientId: client._id }).lean();

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner festivo', fullName: 'Owner festivo', email: `owner.${stamp}@festivo.test`, password, confirmPassword: password,
      tenantName: `Tenant festivo ${stamp}`, companyName: `Company festivo ${stamp}`,
    });
    org = { token: res.body.data.accessToken, companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId) };
    await Company.updateOne({ _id: org.companyId }, {
      slug: `festivo-${stamp}`,
      'integrations.whatsappConnectedAt': new Date(), 'integrations.whatsappAccessToken': 'token', 'integrations.whatsappPhoneId': `fphone${stamp}`,
      reminders: { enabled: true, daysBefore: 1 },
    });

    original.sendTemplateMessage = whatsappService.sendTemplateMessage;
    original.getTemplates = whatsappService.getTemplates;
    original.notifications = process.env.ENABLE_NOTIFICATIONS;
    process.env.ENABLE_NOTIFICATIONS = 'true';
    whatsappService.sendTemplateMessage = async (account, to, name, language, components) => {
      sent.push({ to, name, components });
      return { messages: [{ id: `wamid.f${sent.length}.${stamp}` }] };
    };
    whatsappService.getTemplates = async () => [
      { id: 't1', name: 'operix_cuota_por_vencer', language: 'es', status: 'APPROVED' },
      { id: 't2', name: FESTIVO, language: 'es', status: templateStatus },
    ];
  });

  afterAll(async () => {
    whatsappService.sendTemplateMessage = original.sendTemplateMessage;
    whatsappService.getTemplates = original.getTemplates;
    if (original.notifications === undefined) delete process.env.ENABLE_NOTIFICATIONS; else process.env.ENABLE_NOTIFICATIONS = original.notifications;
    const tenantIds = [org?.tenantId].filter(Boolean);
    await ScheduledNotice.deleteMany({ tenantId: { $in: tenantIds } });
    await Quota.deleteMany({ tenantId: { $in: tenantIds } });
    await Contract.deleteMany({ tenantId: { $in: tenantIds } });
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /festivo\.test$/ });
  });

  beforeEach(() => { sent.length = 0; });
  // Each case pays its quota at the end, so it never comes back as overdue in the next one
  afterEach(() => Quota.updateMany({ tenantId: org.tenantId }, { status: 'pagado', amountPaid: 300000 }));

  it('has a utility template that asks to pay by the last business day before', () => {
    const definition = DEFAULT_TEMPLATES[FESTIVO];
    expect(definition.category).toBe('UTILITY');
    const text = definition.components({ agency: 'Inmobiliaria X' }).find((c) => c.type === 'BODY').text;
    expect(text).toContain('a más tardar el {{7}}');
    expect(text.match(/\{\{\d+\}\}/g)).toHaveLength(8);
    expect(TEMPLATE_TRIGGERS[FESTIVO].to).toBe('Comprador');
  });

  it('a quota due on a Monday holiday gets its reminder before the Saturday, with «1 day before»', async () => {
    // Reyes 2027 falls on Monday 11 Jan: the buyer is asked to pay by Saturday 9 Jan
    const reyes = await buyer('reyes', '3003330001', '2027-01-11');
    expect(await planQuotaReminders(await company(), at('2027-01-07'))).toBe(0); // Thursday: too early
    expect(await planQuotaReminders(await company(), at('2027-01-08'))).toBe(1); // Friday
    expect((await noticeOf(reyes)).notice).toBe('cuota_por_vencer');

    await processScheduledNotices(() => at('2027-01-08'));
    expect(sent).toHaveLength(1);
    expect(sent[0].name).toBe(FESTIVO);
    const params = bodyOf(sent[0].components);
    expect(params[0]).toBe('Comprador reyes');
    expect(params.slice(3, 7)).toEqual(['$300.000', '11/01/2027', 'festivo', 'sábado 09/01/2027']);
    expect(params).toHaveLength(8);
    expect(sent[0].components.find((c) => c.type === 'button').parameters[0].text).toBe(`festivo-${stamp}/payments`);
    expect(await noticeOf(reyes)).toMatchObject({ status: 'sent', template: FESTIVO });
  });

  it('sends the usual reminder while the new template is not approved', async () => {
    templateStatus = 'PENDING';
    // Sunday 24 Jan 2027: pay by Saturday 23, so the reminder goes out on Friday 22
    const sunday = await buyer('sunday', '3003330002', '2027-01-24');
    expect(await planQuotaReminders(await company(), at('2027-01-22'))).toBe(1);
    await processScheduledNotices(() => at('2027-01-22'));
    expect(sent).toHaveLength(1);
    expect(sent[0].name).toBe('operix_cuota_por_vencer');
    expect(bodyOf(sent[0].components)).toHaveLength(6);
    expect(await noticeOf(sunday)).toMatchObject({ status: 'sent', template: 'operix_cuota_por_vencer' });
    templateStatus = 'APPROVED';
  });

  it('leaves quotas due on a business day as they were', async () => {
    // Wednesday 3 Feb 2027, «1 day before»: planned on Tuesday 2 Feb, with the usual template
    const weekday = await buyer('weekday', '3003330003', '2027-02-03');
    expect(await planQuotaReminders(await company(), at('2027-02-01'))).toBe(0);
    expect(await planQuotaReminders(await company(), at('2027-02-02'))).toBe(1);
    await processScheduledNotices(() => at('2027-02-02'));
    expect(sent.map((s) => s.name)).toEqual(['operix_cuota_por_vencer']);
    expect(await noticeOf(weekday)).toMatchObject({ status: 'sent', template: 'operix_cuota_por_vencer' });
  });

  it('a project where Saturday is no payment day asks to pay a Saturday quota by Friday', async () => {
    const put = (saturdayPayment) => request(app).put(`/api/payment-plan/policy?companyId=${org.companyId}`)
      .set('Authorization', `Bearer ${org.token}`).send({ policy: { saturdayPayment } });
    const saved = await put('payByFriday');
    expect(saved.status).toBe(200);
    expect(saved.body.data.policy.saturdayPayment).toBe('payByFriday');
    // Saturday 13 Feb 2027 with «1 day before»: pay by Friday 12, so the reminder goes out on Thursday 11
    const saturday = await buyer('saturday', '3003330004', '2027-02-13');
    expect(await planQuotaReminders(await company(), at('2027-02-10'))).toBe(0);
    expect(await planQuotaReminders(await company(), at('2027-02-11'))).toBe(1);
    await processScheduledNotices(() => at('2027-02-11'));
    expect(sent.map((s) => s.name)).toEqual([FESTIVO]);
    expect(bodyOf(sent[0].components).slice(4, 7)).toEqual(['13/02/2027', 'sábado', 'viernes 12/02/2027']);
    expect(await noticeOf(saturday)).toMatchObject({ status: 'sent', template: FESTIVO });
    expect((await put('payDay')).body.data.policy.saturdayPayment).toBe('payDay');
  });
});

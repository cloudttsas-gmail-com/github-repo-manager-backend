import { jest } from '@jest/globals';
import request from 'supertest';

// The email sender is mocked: every email is kept in `emails`, nothing leaves the machine
const emails = [];
jest.unstable_mockModule('../src/utils/notifications.js', () => ({
  sendEmail: jest.fn(async (to, subject, html) => { emails.push({ to, subject, html }); return { success: true, provider: 'resend' }; }),
  sendWhatsApp: jest.fn(async () => ({ success: true, provider: 'disabled' })),
}));
const { default: app } = await import('../src/app.js');
const { whatsappService } = await import('../src/services/whatsapp.service.js');
const { PLATFORM_TEMPLATES, refreshServerWhatsApp } = await import('../src/services/platformWhatsapp.service.js');
const { DEFAULT_TEMPLATES, TEMPLATE_TRIGGERS } = await import('../src/services/whatsappTemplates.service.js');
const { default: UserAccount } = await import('../src/models/UserAccount.js');
const { default: User } = await import('../src/models/User.js');
const { default: UserCompany } = await import('../src/models/UserCompany.js');
const { default: Tenant } = await import('../src/models/Tenant.js');
const { default: Company } = await import('../src/models/Company.js');
const { default: Lot } = await import('../src/models/Lot.js');
const { default: Client } = await import('../src/models/Client.js');
const { default: Contract } = await import('../src/models/Contract.js');
const { default: AuditLog } = await import('../src/models/AuditLog.js');
const { default: PlatformMessage } = await import('../src/models/PlatformMessage.js');
const { generateAccessToken } = await import('../src/utils/jwt.js');
const { noAccessEmail } = await import('../src/utils/teamProfile.js');

// Advisors' cédula in Equipo and the access of a profile without access
// (planes/2026-12-11-importacion-marbella-terminaciones-asesores.md, part 2 and decision 1). Meta is mocked.
describe('Team profiles: cédula, profiles without access and their access', () => {
  const stamp = Date.now();
  const password = 'Password123!';
  const ENV_KEYS = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_WABA_ID', 'ENABLE_NOTIFICATIONS', 'FRONTEND_URL'];
  const saved = {};
  let org;
  let other;
  let sent = [];
  const auth = (req, token = org.token) => req.set('Authorization', `Bearer ${token}`);
  const superToken = () => generateAccessToken({ accountId: org.accountId, userId: org.userId, tenantId: org.tenantId, role: 'superadmin' });

  const register = async (tag) => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner', fullName: 'Owner', email: `owner.${tag}.${stamp}@teamprofiles.test`, password, confirmPassword: password,
      tenantName: `Tenant team ${tag} ${stamp}`, companyName: `Proyecto ${tag} ${stamp}`,
    });
    const company = res.body.data.company;
    const account = await UserAccount.findOne({ email: `owner.${tag}.${stamp}@teamprofiles.test` });
    const membership = await User.findOne({ accountId: account._id });
    return { token: res.body.data.accessToken, companyId: String(company._id), tenantId: String(company.tenantId), accountId: account._id, userId: membership._id };
  };

  /** A profile without access, as the import creates it. */
  const noAccessAdvisor = async (name, documentNumber) => {
    const account = await UserAccount.create({ email: noAccessEmail(), passwordHash: `x-${stamp}-random`, fullName: name, noAccess: true });
    const member = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'vendedor', documentNumber });
    await UserCompany.create({ userId: member._id, companyId: org.companyId, tenantId: org.tenantId, role: 'vendedor' });
    return member;
  };

  beforeAll(async () => {
    ENV_KEYS.forEach((k) => { saved[k] = process.env[k]; });
    Object.assign(process.env, {
      WHATSAPP_ACCESS_TOKEN: `operix-token-${stamp}`, WHATSAPP_PHONE_NUMBER_ID: `operix-phone-${stamp}`, WHATSAPP_WABA_ID: `operix-waba-${stamp}`,
      ENABLE_NOTIFICATIONS: 'true', FRONTEND_URL: 'https://app.operix.test',
    });
    org = await register('a');
    other = await register('b');
    await refreshServerWhatsApp();
    jest.spyOn(whatsappService, 'getTemplates').mockImplementation(async () => [
      ...Object.keys(PLATFORM_TEMPLATES), ...Object.keys(DEFAULT_TEMPLATES),
    ].map((name) => ({ name, language: 'es', status: 'APPROVED' })));
    jest.spyOn(whatsappService, 'sendTemplateMessage').mockImplementation(async (account, to, name, language, components) => {
      sent.push({ phoneNumberId: account.phoneNumberId, to, name, components });
      return { messages: [{ id: `wamid.${sent.length}` }] };
    });
  });

  beforeEach(() => { sent = []; emails.length = 0; });

  afterAll(async () => {
    jest.restoreAllMocks();
    const tenantIds = [org?.tenantId, other?.tenantId].filter(Boolean);
    const members = await User.find({ tenantId: { $in: tenantIds } });
    await UserAccount.deleteMany({ _id: { $in: members.map((m) => m.accountId) } });
    await UserAccount.deleteMany({ email: /teamprofiles\.test$/ });
    await Promise.all([UserCompany, Lot, Client, Contract, AuditLog, PlatformMessage].map((M) => M.deleteMany({ tenantId: { $in: tenantIds } })));
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    ENV_KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
    await refreshServerWhatsApp();
  });

  it('defines the new templates: Operix\'s from its number and the project\'s, without the email in the body', () => {
    const platform = PLATFORM_TEMPLATES.plataforma_acceso_equipo;
    expect(platform.category).toBe('UTILITY');
    const body = platform.components().find((c) => c.type === 'BODY').text;
    expect(body).toMatch(/^Hola \{\{1\}\}, ya tienes acceso a Operix para el proyecto \{\{2\}\}/);
    expect(body).not.toMatch(/correo|@/i);
    expect(platform.components().find((c) => c.type === 'BUTTONS').buttons[0]).toMatchObject({ type: 'URL', url: 'https://app.operix.test/{{1}}' });

    const project = DEFAULT_TEMPLATES.operix_acceso_equipo;
    expect(project.category).toBe('UTILITY');
    const components = project.components({ agency: 'Inmobiliaria Horizonte' });
    expect(components.find((c) => c.type === 'BODY').text).not.toMatch(/correo|@/i);
    expect(components.find((c) => c.type === 'BUTTONS').buttons[0].url).toBe('https://app.operix.test/admin/create-password/{{1}}');
    expect(TEMPLATE_TRIGGERS.operix_acceso_equipo.to).toMatch(/Equipo/);
  });

  describe('cédula in Equipo', () => {
    it('is created, shown, edited and unique per inmobiliaria', async () => {
      const created = await auth(request(app).post('/api/admin-users/create')).send({
        fullName: 'Asesor Con Cedula', email: `asesor1.${stamp}@teamprofiles.test`, password, role: 'vendedor', companyId: org.companyId, documentNumber: '1.020.304',
      });
      expect(created.statusCode).toBe(201);
      expect(created.body.data.user.documentNumber).toBe('1020304');

      const duplicate = await auth(request(app).post('/api/admin-users/create')).send({
        fullName: 'Otro', email: `asesor2.${stamp}@teamprofiles.test`, password, role: 'vendedor', companyId: org.companyId, documentNumber: '1020304',
      });
      expect(duplicate.statusCode).toBe(409);

      // Another inmobiliaria may have someone with the same cédula
      const elsewhere = await auth(request(app).post('/api/admin-users/create'), other.token).send({
        fullName: 'Otro', email: `asesor3.${stamp}@teamprofiles.test`, password, role: 'vendedor', companyId: other.companyId, documentNumber: '1020304',
      });
      expect(elsewhere.statusCode).toBe(201);

      const list = await auth(request(app).get('/api/admin-users/all?limit=50&search=1020304'));
      expect(list.body.data.users).toEqual([expect.objectContaining({ fullName: 'Asesor Con Cedula', documentNumber: '1020304', profileIncomplete: false })]);

      const id = created.body.data.user.id;
      const bad = await auth(request(app).put(`/api/admin-users/update/${id}`)).send({ documentNumber: 'a b!' });
      expect(bad.statusCode).toBe(400);
      const edited = await auth(request(app).put(`/api/admin-users/update/${id}`)).send({ documentNumber: '99887766' });
      expect(edited.body.data.user.documentNumber).toBe('99887766');
      const cleared = await auth(request(app).put(`/api/admin-users/update/${id}`)).send({ documentNumber: '' });
      expect(cleared.body.data.user.documentNumber).toBe('');
      expect((await User.findById(id)).documentNumber).toBeUndefined();
    });
  });

  describe('completing a profile without access', () => {
    it('needs both the email and the WhatsApp; the email of someone already on the team is refused', async () => {
      const advisor = await noAccessAdvisor('Asesor Incompleto', `55${stamp}`.slice(0, 12));
      const onlyEmail = await auth(request(app).put(`/api/admin-users/update/${advisor._id}`)).send({ email: `incompleto.${stamp}@teamprofiles.test`, companyId: org.companyId });
      expect(onlyEmail.statusCode).toBe(400);
      expect(onlyEmail.body.message).toMatch(/correo y su celular/);
      const taken = await auth(request(app).put(`/api/admin-users/update/${advisor._id}`)).send({ email: `owner.a.${stamp}@teamprofiles.test`, phone: '3001112233', companyId: org.companyId });
      expect(taken.statusCode).toBe(409);
      expect((await UserAccount.findById(advisor.accountId)).noAccess).toBe(true);
      // No password can be set on it either
      const pass = await auth(request(app).put(`/api/admin-users/change-password/${advisor._id}`)).send({ password: 'NuevaClave123' });
      expect(pass.statusCode).toBe(400);
      expect(sent).toHaveLength(0);
      expect(emails).toHaveLength(0);
    });

    it('by the inmobiliaria: the project\'s template from the project\'s number, and the email signed by the inmobiliaria', async () => {
      await Company.updateOne({ _id: org.companyId }, {
        $set: { integrations: { whatsappConnectedAt: new Date(), whatsappAccessToken: `project-token-${stamp}`, whatsappPhoneId: `project-phone-${stamp}`, whatsappWabaId: 'project-waba' } },
      });
      const advisor = await noAccessAdvisor('Andrés Asesor', `66${stamp}`.slice(0, 12));
      const email = `andres.${stamp}@teamprofiles.test`;
      const res = await auth(request(app).put(`/api/admin-users/update/${advisor._id}`)).send({ email, phone: '300 555 1234', companyId: org.companyId });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.user).toMatchObject({ email, phone: '3005551234', profileIncomplete: false });
      expect(res.body.data.access).toMatchObject({ by: 'project', whatsapp: { sent: true }, email: { sent: true } });

      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ phoneNumberId: `project-phone-${stamp}`, name: 'operix_acceso_equipo' });
      const token = sent[0].components.find((c) => c.type === 'button').parameters[0].text;
      expect(token).toMatch(/^[A-Za-z0-9_-]{30,}$/);
      expect(emails).toHaveLength(1);
      expect(emails[0].to).toBe(email);
      expect(emails[0].html).toContain(`admin/create-password/${token}`);

      // The account cannot sign in until the password is created with the link
      const account = await UserAccount.findById(advisor.accountId);
      expect(account.noAccess).toBeUndefined();
      expect((await request(app).post('/api/auth/login').send({ email, password: 'ClaveNueva123' })).statusCode).toBe(401);
      expect((await request(app).post('/api/auth/password-setup').send({ token, password: 'ClaveNueva123' })).statusCode).toBe(200);
      expect((await request(app).post('/api/auth/login').send({ email, password: 'ClaveNueva123' })).statusCode).toBe(200);
      expect(await AuditLog.exists({ action: 'COMPLETE_TEAM_PROFILE', targetId: advisor._id })).toBeTruthy();
    });

    it('a project without its own number sends no WhatsApp (never Operix\'s), and the email still goes', async () => {
      await Company.updateOne({ _id: org.companyId }, { $unset: { integrations: 1 } });
      const advisor = await noAccessAdvisor('Beatriz Asesora', `77${stamp}`.slice(0, 12));
      const res = await auth(request(app).put(`/api/admin-users/update/${advisor._id}`)).send({ email: `beatriz.${stamp}@teamprofiles.test`, phone: '3005550000', companyId: org.companyId });
      expect(res.body.data.access.whatsapp).toMatchObject({ sent: false, reason: expect.stringMatching(/no tiene un número de WhatsApp/) });
      expect(res.body.data.access.email.sent).toBe(true);
      expect(sent).toHaveLength(0);
    });

    it('by an Operix account (superadmin): Operix\'s template from Operix\'s number and Operix\'s email', async () => {
      const advisor = await noAccessAdvisor('Carla Asesora', `88${stamp}`.slice(0, 12));
      const email = `carla.${stamp}@teamprofiles.test`;
      const res = await auth(request(app).put(`/api/admin-users/update/${advisor._id}?tenantId=${org.tenantId}`), superToken())
        .send({ email, phone: '3005559999', companyId: org.companyId });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.access).toMatchObject({ by: 'operix', whatsapp: { sent: true }, email: { sent: true } });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ phoneNumberId: `operix-phone-${stamp}`, name: 'plataforma_acceso_equipo' });
      const params = sent[0].components.find((c) => c.type === 'body').parameters.map((p) => p.text);
      expect(params[0]).toBe('Carla');
      expect(params[1]).toBe(`Proyecto a ${stamp}`);
      expect(params.join(' ')).not.toContain(email);
      expect(sent[0].components.find((c) => c.type === 'button').parameters[0].text).toMatch(/^admin\/create-password\//);
      expect(emails).toHaveLength(1);
      expect(emails[0].subject).toMatch(/Tu acceso a Operix para el proyecto/);
      expect(emails[0].html).toContain(email);
    });

    it('with the email of an account from another inmobiliaria, the profile moves to that account', async () => {
      const advisor = await noAccessAdvisor('Daniel Asesor', `99${stamp}`.slice(0, 12));
      const placeholderId = advisor.accountId;
      const res = await auth(request(app).put(`/api/admin-users/update/${advisor._id}`)).send({ email: `owner.b.${stamp}@teamprofiles.test`, phone: '3005557777', companyId: org.companyId });
      expect(res.statusCode).toBe(200);
      expect(String((await User.findById(advisor._id)).accountId)).toBe(String(other.accountId));
      expect(await UserAccount.exists({ _id: placeholderId })).toBeNull();
    });
  });

  describe('someone who already has an account', () => {
    const tokenOf = (mail) => mail.html.match(/create-password\/([\w-]+)/)[1];
    const setPassword = (token) => request(app).post('/api/auth/password-setup').send({ token, password: 'MiClave2026' });
    const resend = (who, member) => auth(request(app).post(`/api/admin-users/${member._id}/resend-access?companyId=${who.companyId}`), who.token).send({ companyId: who.companyId });
    const statusIn = async (who, accountId) => (await User.findOne({ accountId, tenantId: who.tenantId })).status;
    /** A seller of the other inmobiliaria, with the phone that one wrote */
    const sellerOfOther = async (tag) => {
      const account = await UserAccount.create({ email: `${tag}.${stamp}@teamprofiles.test`, passwordHash: password, fullName: 'Gloria Vendedora', phone: '3005554444' });
      return { account, member: await User.create({ accountId: account._id, tenantId: other.tenantId, role: 'vendedor' }) };
    };
    const invite = (account, token) => auth(request(app).post(`/api/admin-users/create?companyId=${org.companyId}&tenantId=${org.tenantId}`), token)
      .send({ fullName: 'Gloria', email: account.email, phone: '3009990000', role: 'vendedor', companyIds: [org.companyId] });

    it('gets the invitation only by email, whoever sends it, and that link accepts it', async () => {
      for (const [tag, token] of [['gloria', undefined], ['gloria-operix', superToken()]]) {
        const { account } = await sellerOfOther(tag);
        emails.length = 0;
        const res = await invite(account, token);
        expect(res.statusCode).toBe(201);
        expect(res.body.data.access).toMatchObject({ email: { sent: true }, whatsapp: { sent: false, reason: expect.stringMatching(/solo a su correo/) } });
        expect(emails.map((m) => m.to)).toEqual([account.email]);
        expect(await statusIn(org, account._id)).toBe('inactive');
        expect((await setPassword(tokenOf(emails[0]))).statusCode).toBe(200);
        expect(await statusIn(org, account._id)).toBe('active');
      }
      expect(sent).toHaveLength(0);
    });

    it('the email of the inmobiliaria says the new password replaces the one they had', async () => {
      const { account } = await sellerOfOther('gloria-text');
      await invite(account);
      expect(emails[0].html).toContain('Ya tienes una cuenta en Operix: la contraseña que crees reemplaza la de antes.');
    });

    it('the other inmobiliaria does not accept with «Reenviar acceso», and once accepted its link goes only to the email', async () => {
      const { account, member } = await sellerOfOther('gloria-other');
      await invite(account);
      const invitation = tokenOf(emails[0]);
      await resend(other, member); // its own link, that may also go to the phone it wrote
      expect((await setPassword(invitation)).statusCode).toBe(400); // the last link is the one that works
      expect((await setPassword(tokenOf(emails[1]))).statusCode).toBe(200);
      expect(await statusIn(org, account._id)).toBe('inactive');

      await resend(org, await User.findOne({ accountId: account._id, tenantId: org.tenantId }));
      await setPassword(tokenOf(emails[2]));
      expect(await statusIn(org, account._id)).toBe('active');
      const again = await resend(other, member);
      expect(again.body.data.access.whatsapp).toMatchObject({ sent: false, reason: expect.stringMatching(/solo a su correo/) });
    });

    it('an invitation to an email the person no longer uses is not sent to the new one', async () => {
      const { account } = await sellerOfOther('gloria-moved');
      await invite(account);
      emails.length = 0;
      await UserAccount.updateOne({ _id: account._id }, { email: `gloria-new.${stamp}@teamprofiles.test` });
      const res = await resend(org, await User.findOne({ accountId: account._id, tenantId: org.tenantId }));
      expect(res.body.data.access.email).toMatchObject({ sent: false, reason: expect.stringMatching(/invítala otra vez/) });
      expect(emails).toHaveLength(0);
    });
  });

  describe('Reenviar acceso', () => {
    it('sends a new link by both channels; a profile without access cannot get it yet', async () => {
      const advisor = await noAccessAdvisor('Elena Asesora', `44${stamp}`.slice(0, 12));
      const blocked = await auth(request(app).post(`/api/admin-users/${advisor._id}/resend-access?companyId=${org.companyId}`));
      expect(blocked.statusCode).toBe(400);
      expect(blocked.body.message).toMatch(/completa su perfil/);

      await auth(request(app).put(`/api/admin-users/update/${advisor._id}`)).send({ email: `elena.${stamp}@teamprofiles.test`, phone: '3005553333', companyId: org.companyId });
      emails.length = 0;
      const res = await auth(request(app).post(`/api/admin-users/${advisor._id}/resend-access?companyId=${org.companyId}`)).send({ companyId: org.companyId });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.access).toMatchObject({ by: 'project', email: { sent: true }, whatsapp: { sent: false } });
      expect(emails).toHaveLength(1);
      expect(await AuditLog.exists({ action: 'RESEND_TEAM_ACCESS', targetId: advisor._id })).toBeTruthy();
    });

    it('in a residential complex it goes only by email, with its own text, whoever sends it', async () => {
      const tenant = await Tenant.create({ name: `Altos ${stamp}`, status: 'active', businessType: 'residential_complex' });
      const company = await Company.create({ tenantId: tenant._id, name: tenant.name, slug: `altos-${stamp}`, propertyType: 'apartamentos' });
      const person = async (tag, role) => {
        const account = await UserAccount.create({ email: `${tag}.altos.${stamp}@teamprofiles.test`, passwordHash: password, fullName: 'Fabio Auxiliar', phone: '+573005551111' });
        const member = await User.create({ accountId: account._id, tenantId: tenant._id, role });
        return { account, member };
      };
      const owner = await person('owner', 'tenant_admin');
      const helper = await person('helper', 'auxiliar_cartera');
      await UserCompany.create({ userId: helper.member._id, companyId: company._id, tenantId: tenant._id, role: 'auxiliar_cartera' });
      try {
        const ownerToken = generateAccessToken({ accountId: owner.account._id, userId: owner.member._id, tenantId: tenant._id, role: 'tenant_admin' });
        for (const [token, by] of [[superToken(), 'operix'], [ownerToken, 'project']]) {
          emails.length = 0;
          const res = await auth(request(app).post(`/api/admin-users/${helper.member._id}/resend-access?tenantId=${tenant._id}`), token);
          expect(res.statusCode).toBe(200);
          expect(res.body.data.access).toMatchObject({ by, email: { sent: true }, whatsapp: { sent: false, reason: 'En un conjunto el acceso se envía solo por correo.' } });
          expect(emails).toHaveLength(1);
          expect(emails[0].subject).toBe(`Tu acceso a Operix para ${tenant.name}`);
          expect(emails[0].html).toContain(`Hola Fabio, ya tienes acceso a Operix para ${tenant.name}.`);
          expect(emails[0].html).toContain('El enlace sirve una sola vez y vence en 7 días.');
          expect(emails[0].html).toContain('https://app.operix.test/admin/create-password/');
          expect(`${emails[0].subject} ${emails[0].html}`).not.toMatch(/lotes|proyecto|comprador|inmobiliaria/i);
        }
        expect(sent).toHaveLength(0);
      } finally {
        await User.deleteMany({ tenantId: tenant._id });
        await UserCompany.deleteMany({ tenantId: tenant._id });
        await UserAccount.deleteMany({ _id: { $in: [owner.account._id, helper.account._id] } });
        await Company.deleteOne({ _id: company._id });
        await Tenant.deleteOne({ _id: tenant._id });
      }
    });

    it('with notifications off, nothing goes out and it says why', async () => {
      const advisor = await User.findOne({ tenantId: org.tenantId, documentNumber: `44${stamp}`.slice(0, 12) });
      process.env.ENABLE_NOTIFICATIONS = 'false';
      try {
        const res = await auth(request(app).post(`/api/admin-users/${advisor._id}/resend-access?companyId=${org.companyId}`));
        expect(res.body.data.access.email).toMatchObject({ sent: false, reason: expect.stringMatching(/ENABLE_NOTIFICATIONS/) });
        expect(emails).toHaveLength(0);
      } finally {
        process.env.ENABLE_NOTIFICATIONS = 'true';
      }
    });
  });

  describe('paz y salvo', () => {
    it('is registered by whoever records legal states, with today by default, and refused on a terminated contract', async () => {
      const lot = await Lot.create({ tenantId: org.tenantId, companyId: org.companyId, lotNumber: `PZ${stamp}`, manzana: 'P', status: 'vendido' });
      const client = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Comprador Paz', idNumber: `PZ${stamp}` });
      const contract = await Contract.create({ tenantId: org.tenantId, companyId: org.companyId, lot: lot._id, client: client._id, status: 'FIRMADO', totalValue: 1000 });
      const put = (body, id = contract._id) => auth(request(app).put(`/api/contracts/${id}/paz-y-salvo?companyId=${org.companyId}`)).send(body);

      expect((await put({})).statusCode).toBe(400);
      const issued = await put({ issued: true, date: '2025-11-20' });
      expect(issued.statusCode).toBe(200);
      expect(issued.body.data.contract.pazYSalvo.issued).toBe(true);
      expect(new Date(issued.body.data.contract.pazYSalvo.date).toISOString().slice(0, 10)).toBe('2025-11-20');
      expect((await put({ issued: true, date: '2999-01-01' })).statusCode).toBe(400);
      const today = await put({ issued: true });
      expect(today.body.data.contract.pazYSalvo.date).toBeTruthy();
      const undone = await put({ issued: false });
      expect(undone.body.data.contract.pazYSalvo).toMatchObject({ issued: false });
      expect(undone.body.data.contract.pazYSalvo.date).toBeUndefined();
      expect(await AuditLog.exists({ action: 'UPDATE_PAZ_Y_SALVO', targetId: contract._id })).toBeTruthy();

      await Contract.updateOne({ _id: contract._id }, { $set: { status: 'TERMINADO' } });
      expect((await put({ issued: true })).statusCode).toBe(400);
      // Another inmobiliaria's contract is not found
      const res = await auth(request(app).put(`/api/contracts/${contract._id}/paz-y-salvo?companyId=${other.companyId}`), other.token).send({ issued: true });
      expect(res.statusCode).toBe(404);
    });
  });
});

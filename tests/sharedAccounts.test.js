import jwt from 'jsonwebtoken';
import request from 'supertest';
import app from '../src/app.js';
import Client from '../src/models/Client.js';
import User from '../src/models/User.js';
import UserAccount from '../src/models/UserAccount.js';
import VerificationToken from '../src/models/VerificationToken.js';
import { registerPortalUserForClient } from '../src/utils/clientAuthHelper.js';
import { issuePasswordSetupToken } from '../src/utils/passwordSetup.js';
import { noAccessEmail } from '../src/utils/teamProfile.js';
import { PASSWORD, as, organizations } from './helpers/organizations.js';

/**
 * An account is one person and may open several companies (and the portal of a buyer). What one
 * company does never takes over, or changes, how that person enters the others.
 */
describe('Accounts shared between companies', () => {
  const { stamp, emailOf, createOrganization, addMember, addBuyer, cleanup } = organizations('shared.test');
  let a;
  let b;
  let documents = 0;

  const newDocument = () => { documents += 1; return `7${String(stamp).slice(-7)}${String(documents).padStart(2, '0')}`; };
  const accountOf = (id) => UserAccount.findById(id).select('+passwordHash');
  const opens = async (id, password) => (await accountOf(id)).comparePassword(password);
  const membershipIn = (org, accountId) => User.findOne({ tenantId: org.tenantId, accountId });
  const update = (org, userId, body) => as(org.token).put(`/api/admin-users/update/${userId}?companyId=${org.companyId}`).send(body);
  const setPassword = (org, userId) => as(org.token).put(`/api/admin-users/change-password/${userId}?companyId=${org.companyId}`).send({ password: 'Impuesta2026' });
  const create = (org, body) => as(org.token).post(`/api/admin-users/create?companyId=${org.companyId}`)
    .send({ fullName: 'Persona', role: 'auxiliar_cartera', companyIds: [org.companyId], ...body });
  const signIn = (email, password, portal) => request(app).post('/api/auth/admin/login').send({ email, password, portal });
  /** A team member of B who also works in A */
  const sharedMember = async (name) => {
    const first = await UserAccount.create({ email: emailOf(name), passwordHash: PASSWORD, fullName: 'Persona Compartida', phone: '3101112233' });
    const inB = await addMember(b, 'auxiliar_cartera', { accountId: first._id });
    const inA = await addMember(a, 'vendedor', { accountId: first._id });
    return { accountId: first._id, inA, inB, email: first.email };
  };

  beforeAll(async () => {
    a = await createOrganization('a');
    b = await createOrganization('b');
  });
  afterAll(() => cleanup());

  describe('what the admin of one company can change', () => {
    it('not the password, name or phone of a person who also works in another', async () => {
      const person = await sharedMember('both');
      const answers = [
        await setPassword(b, person.inB.userId),
        await update(b, person.inB.userId, { phone: '3209998877' }),
        await update(b, person.inB.userId, { fullName: 'Otro Nombre' }),
      ];
      expect(answers.map((res) => res.statusCode)).toEqual([403, 403, 403]);
      expect(answers[0].body.message).toMatch(/otra empresa/);
      const account = await accountOf(person.accountId);
      expect(account).toMatchObject({ fullName: 'Persona Compartida', phone: '3101112233' });
      expect(await account.comparePassword(PASSWORD)).toBe(true);
    });

    it('its role and projects, even when the app sends the same name and phone', async () => {
      const person = await sharedMember('role');
      const res = await update(b, person.inB.userId, { role: 'auxiliar_contable', fullName: 'Persona Compartida', phone: '310 111 2233', companyIds: [b.companyId] });
      expect(res.statusCode).toBe(200);
      expect((await User.findById(person.inB.userId)).role).toBe('auxiliar_contable');
    });

    it('not the password of a buyer who also bought in another company', async () => {
      const buyer = await addBuyer(a, { idNumber: newDocument() });
      const inB = await addBuyer(b, { idNumber: buyer.idNumber, accountId: buyer.accountId });
      expect((await setPassword(b, inB.userId)).statusCode).toBe(403);
      expect(await opens(buyer.accountId, buyer.idNumber)).toBe(true);
    });

    it('everything of a person who only works there', async () => {
      const own = await addMember(b, 'auxiliar_cartera', { email: emailOf('own') });
      expect((await update(b, own.userId, { fullName: 'Nombre Nuevo', phone: '3205556677' })).statusCode).toBe(200);
      expect((await setPassword(b, own.userId)).statusCode).toBe(200);
      expect(await opens(own.accountId, 'Impuesta2026')).toBe(true);
    });

    it('adding a person of another company to the team does not give them a phone to receive the access', async () => {
      const inA = await addMember(a, 'vendedor', { email: emailOf('nophone') });
      const res = await create(b, { email: inA.email, phone: '3201234567' });
      expect(res.statusCode).toBe(201);
      expect((await accountOf(inA.accountId)).phone).toBeFalsy();
      expect(await opens(inA.accountId, PASSWORD)).toBe(true);
    });
  });

  describe('a buyer who joins a team stops entering with the document', () => {
    it('when the team adds their email', async () => {
      const buyer = await addBuyer(a, { idNumber: newDocument(), email: emailOf('tobe-team') });
      const res = await create(b, { email: emailOf('tobe-team') });
      expect(res.statusCode).toBe(201);
      expect(res.body.data.access).toBeTruthy(); // how the link to create a password was sent
      expect((await signIn(emailOf('tobe-team'), buyer.idNumber)).statusCode).toBe(401);
      expect((await as(buyer.token).get('/api/auth/me')).statusCode).toBe(401); // the open portal session ends
      // With the link they create their own, and it opens the team
      const token = await issuePasswordSetupToken(buyer.accountId);
      await request(app).post('/api/auth/password-setup').send({ token, password: 'MiClave2026' });
      expect((await signIn(emailOf('tobe-team'), 'MiClave2026')).body.data.user.role).toBe('auxiliar_cartera');
    });

    it('when the role of the buyer changes in the same company', async () => {
      const buyer = await addBuyer(b, { idNumber: newDocument(), email: emailOf('role-change') });
      const res = await update(b, buyer.userId, { role: 'auxiliar_cartera', companyIds: [b.companyId] });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.access).toBeTruthy();
      expect(await opens(buyer.accountId, buyer.idNumber)).toBe(false);
    });

    it('and without an email, to receive the link, they cannot join', async () => {
      const buyer = await addBuyer(b, { idNumber: newDocument() });
      await UserAccount.updateOne({ _id: buyer.accountId }, { email: `${buyer.idNumber}@portal.com` });
      const res = await update(b, buyer.userId, { role: 'auxiliar_cartera' });
      expect(res.statusCode).toBe(400);
      expect(res.body.message).toMatch(/correo/);
      expect((await User.findById(buyer.userId)).role).toBe('cliente');
      expect(await opens(buyer.accountId, buyer.idNumber)).toBe(true);
    });

    it('but a password created with a link stays', async () => {
      const buyer = await addBuyer(a, { idNumber: newDocument(), email: emailOf('own-password') });
      const account = await accountOf(buyer.accountId);
      account.set({ passwordHash: 'MiClave2026', passwordCreatedAt: new Date() });
      await account.save();
      const res = await create(b, { email: emailOf('own-password') });
      expect(res.statusCode).toBe(201);
      expect(res.body.data.access).toBeUndefined();
      expect(await opens(buyer.accountId, 'MiClave2026')).toBe(true);
    });
  });

  describe('completing the profile of an advisor with the email of an existing account', () => {
    const advisor = async () => {
      const account = await UserAccount.create({ email: noAccessEmail(), passwordHash: PASSWORD, fullName: 'Asesor', phone: '3207778899', noAccess: true });
      return User.create({ accountId: account._id, tenantId: b.tenantId, role: 'vendedor' });
    };

    it('a buyer gets a new password and keeps their phone', async () => {
      const buyer = await addBuyer(a, { idNumber: newDocument(), email: emailOf('advisor-buyer') });
      const res = await update(b, (await advisor())._id, { email: emailOf('advisor-buyer') });
      expect(res.statusCode).toBe(200);
      expect(await opens(buyer.accountId, buyer.idNumber)).toBe(false);
      expect((await accountOf(buyer.accountId)).phone).toBeFalsy();
    });

    it('an account of Operix cannot be taken', async () => {
      await UserAccount.create({ email: emailOf('operix'), passwordHash: PASSWORD, fullName: 'Operix', role: 'superadmin' });
      const membership = await advisor();
      expect((await update(b, membership._id, { email: emailOf('operix') })).statusCode).toBe(403);
      expect(String((await User.findById(membership._id)).accountId)).toBe(String(membership.accountId));
    });
  });

  describe('forgotten password of the portal', () => {
    const ask = (document) => request(app).post('/api/auth/client-password/request').send({ document });
    const codeSent = (res) => VerificationToken.findOne({ token: res.body.data.otpToken });

    it('a code sent to the phone one company wrote never opens an account that also works in a team', async () => {
      const document = newDocument();
      const member = await addMember(a, 'vendedor', { email: emailOf('member-buyer'), documentoIdentidad: document });
      await addBuyer(b, { idNumber: document, accountId: member.accountId, phone: '3000000009' });
      const res = await ask(document);
      expect(res.statusCode).toBe(200);
      expect(await codeSent(res)).toBeNull();
      expect(await opens(member.accountId, PASSWORD)).toBe(true);
    });

    it('nor when they joined the team after the code was sent', async () => {
      const buyer = await addBuyer(b, { idNumber: newDocument(), email: emailOf('late-team') });
      const res = await ask(buyer.idNumber);
      const { code } = await codeSent(res);
      await User.create({ accountId: buyer.accountId, tenantId: a.tenantId, role: 'vendedor' });
      const reset = await request(app).post('/api/auth/client-password/reset').send({ otpToken: res.body.data.otpToken, otpCode: code, password: 'Robada2026' });
      expect(reset.statusCode).toBe(400);
      expect(await opens(buyer.accountId, buyer.idNumber)).toBe(true);
    });

    it('a buyer of two companies gets the code only when both have the same phone', async () => {
      const document = newDocument();
      const buyer = await addBuyer(a, { idNumber: document, phone: '3001112233' });
      const inB = await addBuyer(b, { idNumber: document, accountId: buyer.accountId, phone: '3009990000' });
      expect(await codeSent(await ask(document))).toBeNull();
      await Client.updateOne({ _id: inB.client._id }, { phone: '+57 300 111 2233' });
      expect(await codeSent(await ask(document))).toBeTruthy();
    });

    it('a company without a phone for the buyer does not decide for the other', async () => {
      const document = newDocument();
      const buyer = await addBuyer(a, { idNumber: document, phone: ' ' });
      await addBuyer(b, { idNumber: document, accountId: buyer.accountId, phone: '3009990000' });
      expect(await codeSent(await ask(document))).toBeNull();
    });
  });

  describe('switching between the projects of a buyer', () => {
    it('only opens the ones with the phone that received the code', async () => {
      const document = newDocument();
      const buyer = await addBuyer(a, { idNumber: document, phone: '3001112233' });
      const inB = await addBuyer(b, { idNumber: document, accountId: buyer.accountId, phone: '3009990000' });
      const list = () => as(inB.token).get('/api/auth/client-projects');
      const open = () => as(inB.token).post('/api/auth/switch-client').send({ clientId: buyer.client._id });

      expect((await list()).body.data.projects.map((p) => p.clientId)).toEqual([String(inB.client._id)]);
      expect((await open()).statusCode).toBe(404);

      await Client.updateOne({ _id: inB.client._id }, { phone: '573001112233' });
      expect((await list()).body.data.projects).toHaveLength(2);
      expect((await open()).statusCode).toBe(200);
    });
  });

  describe('registering a buyer', () => {
    const register = async (org, fields) => {
      const client = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Compradora', phone: '3000000002', ...fields });
      await registerPortalUserForClient(client, org.tenantId, org.companyId);
      return client;
    };

    it('does not put the document on an account of a team', async () => {
      const member = await addMember(a, 'vendedor', { email: emailOf('seller-buys') });
      const client = await register(b, { idNumber: newDocument(), email: emailOf('seller-buys') });
      expect((await accountOf(member.accountId)).documentoIdentidad).toBeFalsy();
      expect((await membershipIn(b, member.accountId)).clientId).toEqual(client._id); // still has the portal
    });

    it('the first sign-in with a document whose email has another account answers like a wrong password', async () => {
      const client = await Client.create({ tenantId: b.tenantId, companyId: b.companyId, name: 'Compradora', idNumber: newDocument(), phone: '3000000003', email: a.email });
      const res = await signIn(client.idNumber, client.idNumber, 'cliente');
      const wrong = await signIn(client.idNumber, 'otra-clave', 'cliente');
      expect([res.statusCode, res.body.message]).toEqual([401, wrong.body.message]);
    });

    it('editing the buyer in one company does not change the sign-in they use in the other', async () => {
      const document = newDocument();
      const buyer = await addBuyer(a, { idNumber: document, email: emailOf('two-companies') });
      const inB = await addBuyer(b, { idNumber: document, accountId: buyer.accountId, email: emailOf('two-companies') });
      const res = await as(b.token).put(`/api/clients/${inB.client._id}?companyId=${b.companyId}`)
        .send({ name: 'Compradora', idNumber: newDocument(), phone: '3000000001', email: emailOf('changed-by-b') });
      expect(res.statusCode).toBe(200);
      expect(res.body.portalAccess.skipped.sort()).toEqual(['email', 'idNumber']);
      expect(await accountOf(buyer.accountId)).toMatchObject({ documentoIdentidad: document, email: emailOf('two-companies') });
    });
  });

  describe('renewing the session', () => {
    const cookieOf = (res) => res.headers['set-cookie'].find((c) => c.startsWith('refreshToken=')).split(';')[0];
    const renew = (cookie, tenantId) => request(app).post('/api/auth/refresh').set('Cookie', cookie).send({ tenantId });
    /** Someone on the team of A who is also a buyer of B */
    const both = async (name) => {
      const member = await addMember(a, 'vendedor', { email: emailOf(name) });
      const buyer = await addBuyer(b, { idNumber: newDocument(), accountId: member.accountId });
      return { member, buyer };
    };

    it('a portal session never becomes a team session', async () => {
      const { buyer } = await both('renew-portal');
      const asked = await signIn(emailOf('renew-portal'), PASSWORD, 'cliente');
      const { otpToken } = asked.body.data;
      const { code } = await VerificationToken.findOne({ token: otpToken });
      const cookie = cookieOf(await request(app).post('/api/auth/verify-client-otp').send({ otpToken, otpCode: code }));

      expect((await renew(cookie, a.tenantId)).statusCode).toBe(401);
      const same = await renew(cookie, b.tenantId);
      expect(jwt.decode(same.body.data.accessToken)).toMatchObject({ role: 'cliente', clientId: String(buyer.client._id) });
      const again = await renew(cookieOf(same));
      expect(jwt.decode(again.body.data.accessToken).role).toBe('cliente');
    });

    it('a team session never opens the portal without its code', async () => {
      await both('renew-team');
      const cookie = cookieOf(await signIn(emailOf('renew-team'), PASSWORD));
      expect((await renew(cookie, b.tenantId)).statusCode).toBe(401);
      expect(jwt.decode((await renew(cookie, a.tenantId)).body.data.accessToken).role).toBe('vendedor');
      expect(jwt.decode((await renew(cookie)).body.data.accessToken).role).toBe('vendedor');
    });

    it('a team session goes on after switching to another business', async () => {
      const person = await sharedMember('renew-switch');
      const switched = await as(person.inA.token).post('/api/auth/switch-tenant').send({ tenantId: b.tenantId });
      expect(switched.statusCode).toBe(200);
      const renewed = await renew(cookieOf(switched), b.tenantId);
      expect(jwt.decode(renewed.body.data.accessToken)).toMatchObject({ tenantId: b.tenantId, role: 'auxiliar_cartera' });
    });

    it('a session opened before this change goes on unless it could be either', async () => {
      const before = (accountId) => `refreshToken=${jwt.sign({ accountId: String(accountId) }, process.env.JWT_REFRESH_SECRET, { expiresIn: '7d' })}`;
      const { member } = await both('renew-old');
      const onlyTeam = await sharedMember('renew-old-team');
      const onlyBuyer = await addBuyer(a, { idNumber: newDocument() });
      const answers = [await renew(before(member.accountId), a.tenantId), await renew(before(onlyTeam.accountId), a.tenantId), await renew(before(onlyBuyer.accountId), a.tenantId)];
      expect(answers.map((res) => res.statusCode)).toEqual([401, 200, 200]);
    });
  });

  it('a portal session does not change the account from the team profile', async () => {
    const buyer = await addBuyer(a, { idNumber: newDocument() });
    const answers = [
      await as(buyer.token).put('/api/admin-users/change-my-password').send({ password: 'SinLaActual2026' }),
      await as(buyer.token).put('/api/admin-users/profile').send({ fullName: 'Otra', phone: '3200000000' }),
      await as(buyer.token).put('/api/admin-users/profile/email').send({ email: emailOf('x'), currentPassword: buyer.idNumber }),
    ];
    expect(answers.map((res) => res.statusCode)).toEqual([403, 403, 403]);
    expect(await opens(buyer.accountId, buyer.idNumber)).toBe(true);
  });
});

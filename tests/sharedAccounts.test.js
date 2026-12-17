import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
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

    it('also when the phone was saved with the country code, as the sign-up does', async () => {
      const person = await sharedMember('country-code');
      await UserAccount.updateOne({ _id: person.accountId }, { phone: '+573101112233' });
      const res = await update(b, person.inB.userId, { role: 'auxiliar_contable', fullName: 'Persona Compartida', phone: '3101112233' });
      expect(res.statusCode).toBe(200);
      expect((await accountOf(person.accountId)).phone).toBe('+573101112233');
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

  describe('adding a person who already has an account is an invitation', () => {
    const membershipOf = (org, accountId) => membershipIn(org, accountId).lean();
    const listed = async (org, userId) => (await as(org.token).get(`/api/admin-users/all?companyId=${org.companyId}&limit=100`))
      .body.data.users.find((u) => u.id === String(userId));
    const createPassword = (token, password = 'MiClave2026') => request(app).post('/api/auth/password-setup').send({ token, password });
    /** Accepts with the link sent to the email. The sessions until that second end, so the next one waits for it to pass */
    const accept = async (accountId, password) => {
      const res = await createPassword(await issuePasswordSetupToken(accountId, { invitation: true }), password);
      await new Promise((resolve) => { setTimeout(resolve, 1001); });
      return res;
    };
    const teamOf = (res) => jwt.decode(res.body.data.accessToken)?.tenantId;

    it('it changes nothing of the account, and opens nothing until they accept', async () => {
      const inA = await addMember(a, 'vendedor', { email: emailOf('invited'), fullName: 'Invitada Real', phone: '3101110000' });
      const res = await create(b, { email: inA.email, phone: '3201234567' });
      expect(res.statusCode).toBe(201);
      expect(res.body.data.access).toBeTruthy(); // how the link was sent
      expect(await membershipOf(b, inA.accountId)).toMatchObject({ status: 'inactive', invitedEmail: inA.email });
      // Their password, phone, name and open session stay
      expect(await opens(inA.accountId, PASSWORD)).toBe(true);
      expect(await accountOf(inA.accountId)).toMatchObject({ fullName: 'Invitada Real', phone: '3101110000' });
      expect((await as(inA.token).get('/api/auth/me')).statusCode).toBe(200);
      // Whoever knows the password enters A, as before, and not B
      const signed = await signIn(inA.email, PASSWORD);
      expect(teamOf(signed)).toBe(a.tenantId);
      expect((await as(signed.body.data.accessToken).post('/api/auth/switch-tenant').send({ tenantId: b.tenantId })).statusCode).toBe(403);
    });

    it('the link sent to that email opens the team, and ends what was open with the password before', async () => {
      const inA = await addMember(a, 'vendedor', { email: emailOf('accepts') });
      await create(b, { email: inA.email });
      const before = await signIn(inA.email, PASSWORD);
      expect((await accept(inA.accountId)).statusCode).toBe(200);

      expect(await membershipOf(b, inA.accountId)).toMatchObject({ status: 'active' });
      expect((await membershipOf(b, inA.accountId)).invitedEmail).toBeUndefined();
      expect((await as(before.body.data.accessToken).get('/api/auth/me')).statusCode).toBe(401);
      expect((await signIn(inA.email, PASSWORD)).statusCode).toBe(401);
      const signed = await signIn(inA.email, 'MiClave2026');
      expect(signed.body.data.memberships.map((m) => m.tenantId).sort()).toEqual([a.tenantId, b.tenantId].sort());
    });

    it('the other company never accepts for them: not with a password link of its own, nor after changing the email', async () => {
      const inA = await addMember(a, 'vendedor', { email: emailOf('not-for-them'), phone: '3101110000' });
      await create(b, { email: inA.email });
      // A link of A may go to the phone A wrote: it creates the password, and the invitation goes on waiting
      expect((await createPassword(await issuePasswordSetupToken(inA.accountId), 'DeLaEmpresaA1')).statusCode).toBe(200);
      expect(await membershipOf(b, inA.accountId)).toMatchObject({ status: 'inactive' });
      // With that password they change the email to one of theirs: the invitation was for the one before
      await UserAccount.updateOne({ _id: inA.accountId }, { email: emailOf('taken-by-a') });
      await accept(inA.accountId, 'DeLaEmpresaA2');
      expect(await membershipOf(b, inA.accountId)).toMatchObject({ status: 'inactive' });
    });

    it('nor does the team that invited them, until they accept', async () => {
      const inA = await addMember(a, 'vendedor', { email: emailOf('not-activated'), fullName: 'Nombre Privado', phone: '3101119999' });
      const created = await create(b, { email: inA.email });
      const { id } = created.body.data.user;
      const activated = await update(b, id, { status: 'active' });
      expect(activated.statusCode).toBe(400);
      expect(activated.body.message).toMatch(/invitación/);
      expect((await setPassword(b, id)).statusCode).toBe(403);
      // What the account says of them is not shown either
      const row = await listed(b, id);
      expect(row).toMatchObject({ email: inA.email, fullName: inA.email, phone: '', invitationPending: true, status: 'inactive' });
      expect(JSON.stringify([created.body, row])).not.toMatch(/Nombre Privado|3101119999/);
      // The role may be corrected; the screen sends the rest as it shows it
      expect((await update(b, id, { role: 'auxiliar_contable', fullName: inA.email, phone: '', status: 'inactive' })).statusCode).toBe(200);
      expect(await accountOf(inA.accountId)).toMatchObject({ fullName: 'Nombre Privado', phone: '3101119999' });
      expect(await membershipOf(b, inA.accountId)).toMatchObject({ role: 'auxiliar_contable', status: 'inactive', invitedEmail: inA.email });
    });

    it('an invitation not accepted does not stop the company where they already work', async () => {
      const inA = await addMember(a, 'vendedor', { email: emailOf('still-of-a') });
      await create(b, { email: inA.email });
      expect((await update(a, inA.userId, { phone: '3205550000' })).statusCode).toBe(200);
      expect((await setPassword(a, inA.userId)).statusCode).toBe(200);
      expect((await signIn(inA.email, 'Impuesta2026')).statusCode).toBe(200);
    });

    it('a buyer never opens the team with the document', async () => {
      const buyer = await addBuyer(a, { idNumber: newDocument(), email: emailOf('tobe-team') });
      expect((await create(b, { email: emailOf('tobe-team') })).statusCode).toBe(201);
      const signed = await signIn(emailOf('tobe-team'), buyer.idNumber);
      expect([signed.statusCode, signed.body.code]).toEqual([403, 'BUYER_ACCOUNT']); // the portal goes on as it was
      await accept(buyer.accountId);
      expect((await signIn(emailOf('tobe-team'), buyer.idNumber)).statusCode).toBe(401);
      expect((await signIn(emailOf('tobe-team'), 'MiClave2026')).body.data.user.role).toBe('auxiliar_cartera');
    });

    it('nor when their role changes in the same company', async () => {
      const buyer = await addBuyer(b, { idNumber: newDocument(), email: emailOf('role-change') });
      const res = await update(b, buyer.userId, { role: 'auxiliar_cartera', status: 'active', companyIds: [b.companyId] });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.access).toBeTruthy();
      expect((await signIn(emailOf('role-change'), buyer.idNumber)).statusCode).toBe(401);
      expect((await as(buyer.token).get('/api/auth/me')).statusCode).toBe(401);
      await accept(buyer.accountId);
      expect((await signIn(emailOf('role-change'), 'MiClave2026')).body.data.user.role).toBe('auxiliar_cartera');
    });

    it('a buyer without an email cannot join, not even with the internal address of the account', async () => {
      const buyer = await addBuyer(b, { idNumber: newDocument() });
      const elsewhere = await addBuyer(a, { idNumber: newDocument() });
      const internal = `${elsewhere.idNumber}@portal.com`;
      await UserAccount.updateOne({ _id: buyer.accountId }, { email: `${buyer.idNumber}@portal.com` });
      await UserAccount.updateOne({ _id: elsewhere.accountId }, { email: internal });
      const advisor = await UserAccount.create({ email: noAccessEmail(), passwordHash: PASSWORD, fullName: 'Asesor', phone: '3207778899', noAccess: true });
      const profile = await User.create({ accountId: advisor._id, tenantId: b.tenantId, role: 'vendedor' });

      const answers = [
        await update(b, buyer.userId, { role: 'auxiliar_cartera' }),
        await create(b, { email: internal }),
        await update(b, profile._id, { email: internal }),
      ];
      expect(answers.map((res) => res.statusCode)).toEqual([400, 400, 400]);
      answers.forEach((res) => expect(res.body.message).toMatch(/correo/));
      expect((await User.findById(buyer.userId)).role).toBe('cliente');
      expect(await membershipOf(b, elsewhere.accountId)).toBeNull();
      expect(await opens(elsewhere.accountId, elsewhere.idNumber)).toBe(true);
      expect(await opens(buyer.accountId, buyer.idNumber)).toBe(true);
    });
  });

  describe('completing the profile of an advisor with the email of an existing account', () => {
    const advisor = async () => {
      const account = await UserAccount.create({ email: noAccessEmail(), passwordHash: PASSWORD, fullName: 'Asesor', phone: '3207778899', noAccess: true });
      return User.create({ accountId: account._id, tenantId: b.tenantId, role: 'vendedor' });
    };

    it('is an invitation too: the account stays as it was', async () => {
      const buyer = await addBuyer(a, { idNumber: newDocument(), email: emailOf('advisor-buyer') });
      const profile = await advisor();
      const res = await update(b, profile._id, { email: emailOf('advisor-buyer') });
      expect(res.statusCode).toBe(200);
      expect(await User.findById(profile._id).lean()).toMatchObject({ accountId: new mongoose.Types.ObjectId(buyer.accountId), status: 'inactive', invitedEmail: emailOf('advisor-buyer') });
      expect(await opens(buyer.accountId, buyer.idNumber)).toBe(true);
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

    it('a portal that does not open, or without a phone, does not decide for the others', async () => {
      const document = newDocument();
      const buyer = await addBuyer(a, { idNumber: document, phone: ' ' });
      await addBuyer(b, { idNumber: document, accountId: buyer.accountId, phone: '3009990000' });
      expect(await codeSent(await ask(document))).toMatchObject({ destination: '3009990000' });

      await Client.updateOne({ _id: buyer.client._id }, { phone: '3001112233' });
      expect(await codeSent(await ask(document))).toBeNull();
      await User.updateOne({ _id: buyer.userId }, { status: 'inactive' });
      expect(await codeSent(await ask(document))).toBeTruthy();
    });

    it('an invitation to a team that was not accepted does not block it', async () => {
      const buyer = await addBuyer(a, { idNumber: newDocument(), email: emailOf('reset-invited') });
      await create(b, { email: emailOf('reset-invited') });
      expect(await codeSent(await ask(buyer.idNumber))).toBeTruthy();
    });
  });

  describe('a buyer of two companies', () => {
    const MINE = '3001112233';
    const OTHER = '3009990000';
    const buyerOfBoth = async (phoneInA, phoneInB) => {
      const document = newDocument();
      const inA = await addBuyer(a, { idNumber: document, phone: phoneInA });
      const inB = await addBuyer(b, { idNumber: document, accountId: inA.accountId, phone: phoneInB });
      return { document, inA, inB };
    };
    /** Signs in and answers the codes that were sent: { otpToken, codes: { phone: code } } */
    const askCodes = async (document) => {
      const { otpToken, phone } = (await signIn(document, document, 'cliente')).body.data;
      const sent = await VerificationToken.find({ token: otpToken });
      return { otpToken, phone, codes: Object.fromEntries(sent.map((t) => [t.destination, t.code])) };
    };
    const verify = (otpToken, otpCode) => request(app).post('/api/auth/verify-client-otp').send({ otpToken, otpCode });
    const enter = async (document, phone) => {
      const { otpToken, codes } = await askCodes(document);
      return verify(otpToken, codes[phone]);
    };
    const projects = async (token) => (await as(token).get('/api/auth/client-projects')).body.data.projects.map((p) => p.clientId).sort();
    const open = (token, buyer) => as(token).post('/api/auth/switch-client').send({ clientId: buyer.client._id });
    const idsOf = (...buyers) => buyers.map((x) => String(x.client._id)).sort();

    it('with the same phone gets one code and switches between both', async () => {
      const { document, inA, inB } = await buyerOfBoth(MINE, `+57 ${MINE}`);
      expect(Object.keys((await askCodes(document)).codes)).toHaveLength(1);
      const { accessToken } = (await enter(document, MINE)).body.data;
      expect(await projects(accessToken)).toEqual(idsOf(inA, inB));
      const switched = await open(accessToken, inB);
      expect(switched.statusCode).toBe(200);
      expect(await projects(switched.body.data.accessToken)).toEqual(idsOf(inA, inB)); // and back
    });

    it('with another phone in each gets a code in each, that opens the one of that phone', async () => {
      const { document, inA, inB } = await buyerOfBoth(MINE, OTHER);
      const { codes, phone } = await askCodes(document);
      expect(Object.keys(codes).sort()).toEqual([MINE, OTHER]);
      expect(codes[MINE]).not.toBe(codes[OTHER]);
      expect(phone).toBe('******2233'); // only the first is named, so nobody learns there is another
      for (const [number, mine, theirs] of [[MINE, inA, inB], [OTHER, inB, inA]]) {
        const { accessToken } = (await enter(document, number)).body.data;
        expect(jwt.decode(accessToken).clientId).toBe(String(mine.client._id));
        expect(await projects(accessToken)).toEqual(idsOf(mine));
        expect((await open(accessToken, theirs)).statusCode).toBe(404);
        await VerificationToken.deleteMany({ clientId: { $in: [inA.client._id, inB.client._id] } }); // the limit of codes
      }
    });

    it('a company that writes the phone of the other after entering does not reach it', async () => {
      const { document, inA, inB } = await buyerOfBoth(MINE, OTHER);
      const { accessToken, refreshToken } = await enter(document, MINE).then((res) => ({
        accessToken: res.body.data.accessToken,
        refreshToken: res.headers['set-cookie'].find((c) => c.startsWith('refreshToken=')).split(';')[0],
      }));
      await Client.updateOne({ _id: inA.client._id }, { phone: OTHER });
      expect(await projects(accessToken)).toEqual(idsOf(inA));
      expect((await open(accessToken, inB)).statusCode).toBe(404);
      const renewed = await request(app).post('/api/auth/refresh').set('Cookie', refreshToken).send({});
      expect((await open(renewed.body.data.accessToken, inB)).statusCode).toBe(404);
    });

    it('the code of one phone is for one use, and the others of that sign-in end with it', async () => {
      const { document } = await buyerOfBoth(MINE, OTHER);
      const { otpToken, codes } = await askCodes(document);
      expect((await verify(otpToken, codes[MINE])).statusCode).toBe(200);
      expect((await verify(otpToken, codes[MINE])).statusCode).toBe(400);
      expect((await verify(otpToken, codes[OTHER])).statusCode).toBe(400);
    });

    it('five wrong codes burn all of them, also when they arrive together', async () => {
      const { document } = await buyerOfBoth(MINE, OTHER);
      const { otpToken, codes } = await askCodes(document);
      const wrong = ['111111', '222222', '333333', '444444', '555555', '666666'].filter((c) => !Object.values(codes).includes(c));
      const answers = await Promise.all([...wrong, ...wrong].slice(0, 10).map((c) => verify(otpToken, c)));
      expect(new Set(answers.map((res) => res.statusCode))).toEqual(new Set([400]));
      expect((await VerificationToken.find({ token: otpToken })).every((t) => t.isUsed && t.attempts === 5)).toBe(true);
      expect((await verify(otpToken, codes[MINE])).statusCode).toBe(400);
    });

    it('a session opened before this change only has its own project', async () => {
      const { inA, inB } = await buyerOfBoth(MINE, MINE);
      expect(await projects(inA.token)).toEqual(idsOf(inA));
      expect((await open(inA.token, inB)).statusCode).toBe(404);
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

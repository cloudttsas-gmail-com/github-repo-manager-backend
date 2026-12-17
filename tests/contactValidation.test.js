import request from 'supertest';
import app from '../src/app.js';
import { as, organizations } from './helpers/organizations.js';
import Client from '../src/models/Client.js';
import UserAccount from '../src/models/UserAccount.js';
import VerificationToken from '../src/models/VerificationToken.js';
import { registerPortalUserForClient, resendWelcomeNotification } from '../src/utils/clientAuthHelper.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NEW_PHONE = '3209998877';

describe('The link that confirms the contact data of a buyer', () => {
  const { stamp, emailOf, createOrganization, addBuyer, addMember, cleanup } = organizations('contactvalidation.test');
  let org;
  let count = 0;

  beforeAll(async () => { org = await createOrganization('contact'); });
  afterAll(() => cleanup());

  /** A buyer with a portal account and a link just sent */
  const buyerWithLink = async (fields = {}) => {
    count += 1;
    const tag = `${count}${String(stamp).slice(-5)}`;
    const person = { name: 'Compradora Enlace', idNumber: `55${tag}`, phone: `310${tag.padStart(7, '0').slice(-7)}`, email: emailOf(`link-${count}`), ...fields };
    const buyer = await addBuyer(org, person);
    await resendWelcomeNotification(buyer.client, org.tenantId, org.companyId);
    const { validationToken: link } = await stored(buyer.client._id);
    return { ...buyer, ...person, id: buyer.client._id, link };
  };
  const stored = (id) => Client.findById(id).select('+validationToken +validationTokenExpiresAt').lean();
  const open = (link, slug = org.slug) => request(app).get(`/api/public/${slug}/client-validation/${link}`);
  const askCode = (link, channel, slug = org.slug) => request(app).post(`/api/public/${slug}/client-validation/code`).send({ token: link, channel });
  const confirm = (link, body, slug = org.slug) => request(app).post(`/api/public/${slug}/client-validation/confirm`).send({ token: link, ...body });
  /** Asks for a code and reads it as the owner of that phone or email would */
  const codeFor = async (link, channel = 'phone') => {
    const { otpToken } = (await askCode(link, channel)).body.data;
    const { code } = await VerificationToken.findOne({ token: otpToken });
    return { otpToken, code };
  };
  const expectUnchanged = async (buyer) => expect(await stored(buyer.id)).toMatchObject({ phone: buyer.phone, email: buyer.email, validationToken: buyer.link });

  describe('with the link alone', () => {
    it('the buyer confirms the data as it is, once', async () => {
      const buyer = await buyerWithLink();
      const res = await confirm(buyer.link, { email: buyer.email.toUpperCase(), phone: buyer.phone });
      expect(res.statusCode).toBe(200);
      expect(res.body.data).toMatchObject({ isEmailVerified: true, isPhoneVerified: true });
      expect((await open(buyer.link)).statusCode).toBe(404);
      expect((await confirm(buyer.link, { email: buyer.email, phone: buyer.phone })).statusCode).toBe(404);
    });

    it('the same phone written in another way is not a change', async () => {
      const buyer = await buyerWithLink();
      const res = await confirm(buyer.link, { email: buyer.email, phone: `+57 ${buyer.phone.slice(0, 3)} ${buyer.phone.slice(3)}` });
      expect(res.statusCode).toBe(200);
      expect((await stored(buyer.id)).phone).toBe(buyer.phone);
    });

    it.each([
      ['the phone', (buyer) => ({ email: buyer.email, phone: NEW_PHONE })],
      ['the email', (buyer) => ({ email: emailOf('intruder'), phone: buyer.phone })],
      ['a phone of another country with the same digits', (buyer) => ({ email: buyer.email, phone: `+1 ${buyer.phone}` })],
    ])('nobody changes %s', async (_, change) => {
      const buyer = await buyerWithLink();
      const res = await confirm(buyer.link, change(buyer));
      expect(res.statusCode).toBe(403);
      // Where the code may go: the phone only changes with the one before
      expect(res.body.data).toEqual({ codeRequired: true, channels: change(buyer).phone === buyer.phone ? ['phone', 'email'] : ['phone'] });
      await expectUnchanged(buyer);
    });

    it('nor adds an email to a buyer who has none', async () => {
      const buyer = await buyerWithLink({ email: undefined });
      expect((await confirm(buyer.link, { email: emailOf('added'), phone: buyer.phone })).statusCode).toBe(403);
      expect((await stored(buyer.id)).email).toBeUndefined();
    });
  });

  describe('with a code sent to the registered data', () => {
    it('the code goes to the registered phone or email, never to one in the request', async () => {
      const buyer = await buyerWithLink();
      const ask = await request(app).post(`/api/public/${org.slug}/client-validation/code`)
        .send({ token: buyer.link, channel: 'phone', phone: NEW_PHONE, destination: NEW_PHONE });
      expect(ask.statusCode).toBe(200);
      expect(Object.keys(ask.body.data)).toEqual(['otpToken']);
      expect(await VerificationToken.findOne({ token: ask.body.data.otpToken })).toMatchObject({ type: 'phone', destination: buyer.phone, purpose: 'contact_change' });
      const { otpToken } = (await askCode(buyer.link, 'email')).body.data;
      expect(await VerificationToken.findOne({ token: otpToken })).toMatchObject({ type: 'email', destination: buyer.email });
    });

    it.each([['phone', NEW_PHONE], ['email', undefined]])('a code to the %s corrects the data, and what is new stays unverified', async (channel, newPhone) => {
      const buyer = await buyerWithLink();
      const email = emailOf(`corrected-${channel}`);
      const phone = newPhone || buyer.phone;
      const res = await confirm(buyer.link, { email, phone, ...(await codeFor(buyer.link, channel)) });
      expect(res.statusCode).toBe(200);
      expect(await stored(buyer.id)).toMatchObject({ email, phone, isEmailVerified: false, isPhoneVerified: !newPhone });
      // The buyer signs in with the corrected email, and the link is spent
      expect((await UserAccount.findById(buyer.accountId)).email).toBe(email);
      expect((await open(buyer.link)).statusCode).toBe(404);
    });

    it('the phone opens the portal: a code to the email, that may be of someone else, does not change it', async () => {
      const buyer = await buyerWithLink();
      const proof = await codeFor(buyer.link, 'email');
      expect((await confirm(buyer.link, { email: buyer.email, phone: NEW_PHONE, ...proof })).statusCode).toBe(400);
      await expectUnchanged(buyer);
    });

    it('a buyer without a registered phone asks the company to write it', async () => {
      const buyer = await buyerWithLink({ phone: undefined });
      const change = { email: buyer.email, phone: NEW_PHONE };
      const res = await confirm(buyer.link, change);
      expect([res.statusCode, res.body.data]).toEqual([403, { codeRequired: true, channels: [] }]);
      expect(res.body.message).toMatch(/inmobiliaria/);
      expect((await confirm(buyer.link, { ...change, ...(await codeFor(buyer.link, 'email')) })).statusCode).toBe(400);
      expect((await stored(buyer.id)).phone).toBeFalsy();
    });

    it('says when the new email is not the one to enter the portal', async () => {
      const buyer = await buyerWithLink();
      const taken = emailOf('already-taken');
      await UserAccount.create({ email: taken, passwordHash: 'x'.repeat(12), fullName: 'Otra Persona' });
      const res = await confirm(buyer.link, { email: taken, phone: buyer.phone, ...(await codeFor(buyer.link)) });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.signInEmailKept).toBe(true);
      expect(res.body.message).toMatch(/documento/);
      expect((await stored(buyer.id)).email).toBe(taken);
      expect((await UserAccount.findById(buyer.accountId)).email).toBe(buyer.email);
    });

    it('what did not change stays verified', async () => {
      const buyer = await buyerWithLink();
      await confirm(buyer.link, { email: buyer.email, phone: NEW_PHONE, ...(await codeFor(buyer.link)) });
      expect(await stored(buyer.id)).toMatchObject({ phone: NEW_PHONE, isPhoneVerified: false, isEmailVerified: true });
    });

    it('five wrong codes burn it', async () => {
      const buyer = await buyerWithLink();
      const { otpToken, code } = await codeFor(buyer.link);
      const change = { email: buyer.email, phone: NEW_PHONE, otpToken };
      const wrong = code === '123456' ? '654321' : '123456';
      for (let i = 0; i < 5; i += 1) expect((await confirm(buyer.link, { ...change, code: wrong })).statusCode).toBe(400);
      expect((await confirm(buyer.link, { ...change, code })).statusCode).toBe(400);
      await expectUnchanged(buyer);
    });

    it('a code of another buyer, or one asked for another thing, does not change the data', async () => {
      const buyer = await buyerWithLink();
      const other = await buyerWithLink();
      const change = { email: buyer.email, phone: NEW_PHONE };
      expect((await confirm(buyer.link, { ...change, ...(await codeFor(other.link)) })).statusCode).toBe(400);
      const payment = (await request(app).post(`/api/public/${org.slug}/verification/send-code`).send({ idNumber: buyer.idNumber, type: 'phone' })).body.data;
      const { code } = await VerificationToken.findOne({ token: payment.token });
      expect((await confirm(buyer.link, { ...change, otpToken: payment.token, code })).statusCode).toBe(400);
      await expectUnchanged(buyer);
    });

    it('and the code to change the data does not open the statement or the payments', async () => {
      const buyer = await buyerWithLink();
      const { otpToken, code } = await codeFor(buyer.link);
      const verify = await request(app).post(`/api/public/${org.slug}/verification/verify-code`).send({ token: otpToken, code });
      expect(verify.statusCode).toBe(400);
      expect((await request(app).post(`/api/public/${org.slug}/statement`).send({ token: otpToken })).statusCode).toBe(401);
    });

    it.each([
      ['email', 'not-an-email'], ['phone', '123'], ['email', { a: 1 }],
    ])('a wrong %s is said before spending the code', async (field, value) => {
      const buyer = await buyerWithLink();
      const proof = await codeFor(buyer.link);
      const change = { email: buyer.email, phone: NEW_PHONE };
      expect((await confirm(buyer.link, { ...change, [field]: value, ...proof })).statusCode).toBe(400);
      await expectUnchanged(buyer);
      expect((await confirm(buyer.link, { ...change, ...proof })).statusCode).toBe(200);
    });

    it('asks for a channel the buyer has', async () => {
      const buyer = await buyerWithLink({ email: undefined });
      const none = await askCode(buyer.link, 'email');
      expect(none.statusCode).toBe(400);
      expect(none.body.message).toMatch(/correo/);
      expect((await askCode(buyer.link, 'sms')).statusCode).toBe(400);
      expect((await askCode(buyer.link)).statusCode).toBe(400);
    });
  });

  describe('the link', () => {
    const expectClosed = async (buyer, slug) => {
      const answers = [await open(buyer.link, slug), await askCode(buyer.link, 'phone', slug), await confirm(buyer.link, { email: buyer.email, phone: buyer.phone }, slug)];
      expect(answers.map((res) => res.statusCode)).toEqual([404, 404, 404]);
    };

    it('lasts seven days, and sending it again gives a new one', async () => {
      const buyer = await buyerWithLink();
      const { validationTokenExpiresAt } = await stored(buyer.id);
      expect(Math.abs(validationTokenExpiresAt - (Date.now() + 7 * DAY_MS))).toBeLessThan(60 * 1000);
      await Client.updateOne({ _id: buyer.id }, { validationTokenExpiresAt: new Date(Date.now() - 1000) });
      await expectClosed(buyer);

      await resendWelcomeNotification(await Client.findById(buyer.id), org.tenantId, org.companyId);
      const { validationToken } = await stored(buyer.id);
      expect(validationToken).not.toBe(buyer.link);
      expect((await open(validationToken)).statusCode).toBe(200);
      await expectClosed(buyer);
    });

    it('sent before links had an end date no longer opens', async () => {
      const buyer = await buyerWithLink();
      await Client.updateOne({ _id: buyer.id }, { $unset: { validationTokenExpiresAt: 1 } });
      await expectClosed(buyer);
    });

    it('does not open from the page of another company', async () => {
      const other = await createOrganization('other-contact');
      const buyer = await buyerWithLink();
      await expectClosed(buyer, other.slug);
    });

    it('goes with an end date in the welcome, and a later sale does not break it', async () => {
      const client = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Compradora Nueva', idNumber: `66${stamp}`, phone: '3151234567' });
      await registerPortalUserForClient(client, org.tenantId, org.companyId);
      const first = await stored(client._id);
      expect((await open(first.validationToken)).statusCode).toBe(200);
      await registerPortalUserForClient(await Client.findById(client._id), org.tenantId, org.companyId);
      expect((await stored(client._id)).validationToken).toBe(first.validationToken);
    });

    it('never reaches the panel, not even the one of the seller', async () => {
      const buyer = await buyerWithLink();
      const seller = await addMember(org, 'vendedor');
      const created = await as(org.token).post(`/api/clients?companyId=${org.companyId}`).send({ name: 'Compradora Panel', idNumber: `77${stamp}`, phone: '3161234567' });
      expect(created.statusCode).toBe(201);
      const answers = await Promise.all([org.token, seller.token].flatMap((token) => [
        as(token).get(`/api/clients?companyId=${org.companyId}&limit=100`), as(token).get(`/api/clients/${buyer.id}?companyId=${org.companyId}`),
      ]));
      expect(answers[0].text).toContain(buyer.idNumber);
      [created, ...answers].forEach((res) => expect(res.text).not.toContain('validationToken'));
      expect((await Client.findById(buyer.id)).toObject()).not.toHaveProperty('validationToken');
    });
  });
});

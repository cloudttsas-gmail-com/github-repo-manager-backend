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
import AuditLog from '../src/models/AuditLog.js';
import { exclusionStateOf, setAutoExclusion } from '../src/services/clientNoticeExclusions.service.js';

const stamp = Date.now();
const password = 'Password123!';
const NOTICE = 'cuota_vencida';
const actor = { accountId: new mongoose.Types.ObjectId(), name: 'Ana Admin', email: 'ana@recipients.test', role: 'admin', ip: '10.0.0.1' };

describe('Notice recipients', () => {
  let org;
  let otherCompany;
  let seq = 0;

  const buyer = (noticeExclusions) => Client.create({
    tenantId: org.tenantId, companyId: org.companyId, name: `Comprador ${seq += 1}`, idNumber: `R${seq}${stamp}`, phone: `+57300${String(stamp).slice(-4)}${seq}`,
    ...(noticeExclusions ? { noticeExclusions } : {}),
  });
  const entry = (notice, mode, reason = 'Motivo previo') => ({ notice, mode, reason, by: { name: 'Otro', role: 'admin' }, at: new Date('2026-01-01') });
  const stored = async (client) => (await Client.findById(client._id).lean()).noticeExclusions || [];
  const run = (clientIds, off, reason) => setAutoExclusion({
    tenantId: org.tenantId, companyId: org.companyId, clientIds: clientIds.map((c) => String(c._id)), notice: NOTICE, off, reason, actor,
  });

  beforeAll(async () => {
    const res = await request(app).post('/api/auth/register').send({
      name: 'Owner recipients', fullName: 'Owner recipients', email: `owner.${stamp}@recipients.test`, password, confirmPassword: password,
      tenantName: `Tenant recipients ${stamp}`, companyName: `Company recipients ${stamp}`,
    });
    org = { companyId: String(res.body.data.company._id), tenantId: String(res.body.data.company.tenantId) };
    otherCompany = await Company.create({ tenantId: org.tenantId, name: `Otro proyecto ${stamp}`, slug: `otro-rec-${stamp}` });
  });

  afterAll(async () => {
    const tenantIds = [org?.tenantId].filter(Boolean);
    await Client.deleteMany({ tenantId: { $in: tenantIds } });
    await AuditLog.deleteMany({ tenantId: { $in: tenantIds } });
    await UserCompany.deleteMany({ tenantId: { $in: tenantIds } });
    await User.deleteMany({ tenantId: { $in: tenantIds } });
    await Company.deleteMany({ tenantId: { $in: tenantIds } });
    await Tenant.deleteMany({ _id: { $in: tenantIds } });
    await UserAccount.deleteMany({ email: /recipients\.test$/ });
  });

  describe('exclusionStateOf', () => {
    it('reads the state of a notice and lets «all» win', () => {
      expect(exclusionStateOf({}, NOTICE)).toBe('none');
      expect(exclusionStateOf({ noticeExclusions: [] }, NOTICE)).toBe('none');
      expect(exclusionStateOf({ noticeExclusions: [entry(NOTICE, 'auto')] }, NOTICE)).toBe('auto');
      expect(exclusionStateOf({ noticeExclusions: [entry(NOTICE, 'manual')] }, NOTICE)).toBe('manual');
      expect(exclusionStateOf({ noticeExclusions: [entry(NOTICE, 'both')] }, NOTICE)).toBe('both');
      expect(exclusionStateOf({ noticeExclusions: [entry('plan_pagos', 'both')] }, NOTICE)).toBe('none');
      expect(exclusionStateOf({ noticeExclusions: [entry(NOTICE, 'auto'), entry('all', 'manual')] }, NOTICE)).toBe('all');
    });

    it('follows the switch of the holiday reminder', () => {
      expect(exclusionStateOf({ noticeExclusions: [entry('cuota_por_vencer', 'auto')] }, 'cuota_por_vencer_festivo')).toBe('auto');
    });
  });

  describe('setAutoExclusion', () => {
    it('toggles only the automatic part', async () => {
      const none = await buyer();
      const manual = await buyer([entry(NOTICE, 'manual', 'Pidió no recibir manuales')]);
      const auto = await buyer([entry(NOTICE, 'auto')]);
      const both = await buyer([entry(NOTICE, 'both', 'Ambos')]);

      const off = await run([none, manual, auto, both], true, '  Cobra por otro canal  ');
      expect(off).toEqual({ changed: 2, locked: [] });
      let [e] = await stored(none);
      expect(e).toMatchObject({ notice: NOTICE, mode: 'auto', reason: 'Cobra por otro canal' });
      expect(e.by).toMatchObject({ name: 'Ana Admin', email: 'ana@recipients.test', role: 'admin', ip: '10.0.0.1' });
      expect(String(e.by.accountId)).toBe(String(actor.accountId));
      expect(e.at).toBeInstanceOf(Date);
      [e] = await stored(manual);
      expect(e).toMatchObject({ notice: NOTICE, mode: 'both', reason: 'Cobra por otro canal' });
      expect(await stored(auto)).toHaveLength(1);
      expect((await stored(both))[0]).toMatchObject({ mode: 'both', reason: 'Ambos' });

      const on = await run([none, manual, auto, both], false);
      expect(on).toEqual({ changed: 4, locked: [] });
      expect(await stored(none)).toEqual([]);
      expect(await stored(auto)).toEqual([]);
      const back = await stored(manual);
      expect(back).toHaveLength(1);
      expect(back[0]).toMatchObject({ notice: NOTICE, mode: 'manual', reason: 'Cobra por otro canal' });
      const fromBoth = await stored(both);
      expect(fromBoth).toHaveLength(1);
      expect(fromBoth[0]).toMatchObject({ notice: NOTICE, mode: 'manual', reason: 'Ambos' });
      expect(fromBoth[0].by).toMatchObject({ name: 'Ana Admin', ip: '10.0.0.1' });
    });

    it('leaves the exclusions of other notices untouched', async () => {
      const c = await buyer([entry('plan_pagos', 'manual')]);
      await run([c], true, 'Motivo');
      const list = await stored(c);
      expect(list.map((e) => `${e.notice}:${e.mode}`).sort()).toEqual([`${NOTICE}:auto`, 'plan_pagos:manual']);
    });

    it('requires a reason to turn off', async () => {
      const c = await buyer();
      await expect(run([c], true, '   ')).rejects.toMatchObject({ statusCode: 400 });
      await expect(run([c], true)).rejects.toMatchObject({ statusCode: 400 });
      expect(await stored(c)).toEqual([]);
      await expect(run([c], false)).resolves.toEqual({ changed: 0, locked: [] });
    });

    it('refuses clients excluded from all', async () => {
      const c = await buyer([entry('all', 'manual', 'Fuera de todo')]);
      const free = await buyer();
      const res = await run([c, free], true, 'Motivo');
      expect(res).toEqual({ changed: 1, locked: [String(c._id)] });
      const list = await stored(c);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ notice: 'all', mode: 'manual', reason: 'Fuera de todo' });
      expect((await run([c], false)).locked).toEqual([String(c._id)]);
    });

    it('validates the notice, the ids and the size', async () => {
      const c = await buyer();
      const base = { tenantId: org.tenantId, companyId: org.companyId, clientIds: [String(c._id)], off: true, reason: 'Motivo', actor };
      await expect(setAutoExclusion({ ...base, notice: 'estado_cuenta' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(setAutoExclusion({ ...base, notice: 'all' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(setAutoExclusion({ ...base, notice: 'nope' })).rejects.toMatchObject({ statusCode: 400 });
      await expect(setAutoExclusion({ ...base, notice: NOTICE, clientIds: [] })).rejects.toMatchObject({ statusCode: 400 });
      await expect(setAutoExclusion({ ...base, notice: NOTICE, clientIds: ['not-an-id'] })).rejects.toMatchObject({ statusCode: 400 });
      const many = Array.from({ length: 1001 }, () => String(new mongoose.Types.ObjectId()));
      await expect(setAutoExclusion({ ...base, notice: NOTICE, clientIds: many })).rejects.toMatchObject({ statusCode: 400 });
    });

    it('ignores buyers outside the project and counts a repeated id once', async () => {
      const c = await buyer();
      const stranger = await Client.create({ tenantId: org.tenantId, companyId: otherCompany._id, name: 'Ajeno', idNumber: `X${stamp}`, phone: '+573001112233' });
      const res = await setAutoExclusion({
        tenantId: org.tenantId, companyId: org.companyId, clientIds: [String(c._id), String(c._id), String(stranger._id)], notice: NOTICE, off: true, reason: 'Motivo', actor,
      });
      expect(res).toEqual({ changed: 1, locked: [] });
      expect(await stored(c)).toHaveLength(1);
      expect(await stored(stranger)).toEqual([]);
    });
  });
});

import request from 'supertest';
import app from '../../src/app.js';
import { generateAccessToken } from '../../src/utils/jwt.js';
import UserAccount from '../../src/models/UserAccount.js';
import User from '../../src/models/User.js';
import UserCompany from '../../src/models/UserCompany.js';
import Tenant from '../../src/models/Tenant.js';
import Company from '../../src/models/Company.js';
import Client from '../../src/models/Client.js';
import AuditLog from '../../src/models/AuditLog.js';
import VerificationToken from '../../src/models/VerificationToken.js';

export const PASSWORD = 'Password123!';

/** A supertest call with someone's session: as(token).get('/api/…') */
export const as = (token) => Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map((method) => [
  method, (path) => request(app)[method](path).set('Authorization', `Bearer ${token}`),
]));

/**
 * Inmobiliarias for a test file, each one registered through the API with its owner and one project.
 * `domain` is unique per file: every account gets an email in it, and cleanup() deletes by it.
 */
export const organizations = (domain) => {
  const stamp = Date.now();
  const created = [];
  const emailOf = (name) => `${name}.${stamp}@${domain}`;

  const createOrganization = async (name) => {
    const res = await request(app).post('/api/auth/register').send({
      name: `Owner ${name}`, fullName: `Owner ${name}`, email: emailOf(`owner-${name}`), password: PASSWORD, confirmPassword: PASSWORD,
      tenantName: `Tenant ${name} ${stamp}`, companyName: `Project ${name} ${stamp}`,
    });
    if (!res.body.success) throw new Error(`Registration failed: ${JSON.stringify(res.body)}`);
    const { company, user, accessToken } = res.body.data;
    const org = {
      name, token: accessToken, email: user.email, accountId: String(user._id), tenantId: String(company.tenantId), companyId: String(company._id), slug: company.slug,
    };
    created.push(org);
    return org;
  };

  /** A team member with the role, working in the organization's project. `accountId` joins an existing person. */
  const addMember = async (org, role, { accountId, ...fields } = {}) => {
    const account = accountId
      ? await UserAccount.findById(accountId)
      : await UserAccount.create({ email: emailOf(`${role}-${created.indexOf(org)}`), passwordHash: PASSWORD, fullName: `Member ${role}`, ...fields });
    const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role });
    await UserCompany.create({ userId: user._id, companyId: org.companyId, tenantId: org.tenantId, role });
    const token = generateAccessToken({
      accountId: String(account._id), userId: String(user._id), tenantId: org.tenantId, role, companies: [{ id: org.companyId, role }],
    });
    return { token, accountId: String(account._id), userId: String(user._id), email: account.email };
  };

  /** A buyer of the organization's project with an open portal session. `accountId` joins an existing person. */
  const addBuyer = async (org, { accountId, ...fields } = {}) => {
    const idNumber = fields.idNumber || `8${String(stamp).slice(-7)}${created.indexOf(org)}`;
    const client = await Client.create({ tenantId: org.tenantId, companyId: org.companyId, name: 'Compradora de Prueba', phone: '3000000001', ...fields, idNumber });
    const account = accountId
      ? await UserAccount.findById(accountId)
      : await UserAccount.create({ email: client.email || emailOf(`buyer-${idNumber}`), passwordHash: idNumber, fullName: client.name, documentoIdentidad: idNumber });
    const user = await User.create({ accountId: account._id, tenantId: org.tenantId, role: 'cliente', clientId: client._id });
    const token = generateAccessToken({
      accountId: String(account._id), userId: String(user._id), tenantId: org.tenantId, role: 'cliente', companies: [], clientId: String(client._id),
    });
    return { token, client, accountId: String(account._id), userId: String(user._id), idNumber };
  };

  const cleanup = async (...models) => {
    const tenantId = { $in: created.map((org) => org.tenantId) };
    const accounts = await User.distinct('accountId', { tenantId });
    await Promise.all([...models, VerificationToken, AuditLog, Client, UserCompany, User, Company].map((Model) => Model.deleteMany({ tenantId })));
    await Tenant.deleteMany({ _id: tenantId });
    await UserAccount.deleteMany({ $or: [{ _id: { $in: accounts } }, { email: new RegExp(`@${domain.replace(/\./g, '\\.')}$`) }] });
  };

  return { stamp, emailOf, createOrganization, addMember, addBuyer, cleanup };
};

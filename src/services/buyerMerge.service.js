import mongoose from 'mongoose';
import CallLog from '../models/CallLog.js';
import CampaignRecipient from '../models/CampaignRecipient.js';
import Client from '../models/Client.js';
import CollectionAction from '../models/CollectionAction.js';
import Contract from '../models/Contract.js';
import Conversation from '../models/Conversation.js';
import Escalation from '../models/Escalation.js';
import Lot from '../models/Lot.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import ScheduledNotice from '../models/ScheduledNotice.js';
import StatementDelivery from '../models/StatementDelivery.js';
import User from '../models/User.js';
import UserCompany from '../models/UserCompany.js';
import VerificationToken from '../models/VerificationToken.js';
import AppError from '../utils/AppError.js';
import { documentProblem, documentSpellings, exactFirst } from '../utils/identityDocument.js';
import { assertContractOpen } from './contractTermination.service.js';

/**
 * Fixes of who bought: two buyers that are one person (merge) and a contract written on the wrong
 * buyer (move). Every record that points at the buyer follows, in one transaction.
 */

// Records of a contract that also name its buyer
const BY_CONTRACT = [PaymentAttempt, ScheduledNotice, CollectionAction, StatementDelivery, CampaignRecipient];
// Every record that names a buyer, with its field
const BY_BUYER = [
  [Contract, 'client'], [PaymentAttempt, 'clientId'], [ScheduledNotice, 'clientId'], [CollectionAction, 'clientId'], [StatementDelivery, 'clientId'],
  [CampaignRecipient, 'clientId'], [Conversation, 'clientId'], [VerificationToken, 'clientId'], [CallLog, 'client'], [Escalation, 'client'], [Lot, 'reservationBy'],
];
// Contact data the kept buyer takes from the others when it has none
const FILLED_FIELDS = ['phone', 'address', 'expeditionPlace', 'email', 'behavior'];

const inTransaction = async (work) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await work(session); });
    return result;
  } finally {
    await session.endSession();
  }
};

const text = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');

/**
 * Moves a contract, with its payments and notices, to another buyer of the project: `clientId`, or
 * `buyer` ({ name, documentType, idNumber, phone, email }), which is created unless its document already exists.
 * Returns { contract, from, to, created }.
 */
export const moveContractToBuyer = async ({ tenantId, companyId, contractId, clientId, buyer, userId }) => inTransaction(async (session) => {
  const scope = { tenantId, companyId };
  const contract = await Contract.findOne({ _id: contractId, ...scope }).session(session);
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  assertContractOpen(contract);

  let target;
  let created = false;
  if (clientId) {
    target = mongoose.isValidObjectId(clientId) ? await Client.findOne({ _id: clientId, ...scope }).session(session) : null;
    if (!target) throw new AppError('Comprador no encontrado', 404);
  } else {
    const [name, idNumber] = [text(buyer?.name), text(buyer?.idNumber)];
    if (!name || !idNumber) throw new AppError('Escribe el nombre y el documento del comprador', 400);
    const documentType = text(buyer.documentType) || undefined;
    const problem = documentProblem(idNumber, documentType);
    if (problem) throw new AppError(problem, 400);
    target = exactFirst(await Client.find({ idNumber: { $in: documentSpellings(idNumber) }, ...scope }).session(session), idNumber);
    if (!target) {
      [target] = await Client.create([{
        ...scope, name, documentType, idNumber, phone: text(buyer.phone) || undefined, email: text(buyer.email) || undefined, createdBy: userId,
      }], { session });
      created = true;
    }
  }
  const from = contract.client;
  if (String(from) === String(target._id)) throw new AppError('El contrato ya es de ese comprador', 400);
  if (await Contract.exists({ ...scope, client: target._id, lot: contract.lot, status: { $ne: 'TERMINADO' } }).session(session)) {
    throw new AppError('Ese comprador ya tiene un contrato de este lote', 409);
  }

  contract.client = target._id;
  await contract.save({ session });
  for (const Model of BY_CONTRACT) {
    await Model.updateMany({ ...scope, contractId: contract._id }, { $set: { clientId: target._id } }, { session });
  }
  return { contract, from, to: target, created };
});

/**
 * Merges buyers that are the same person into `keepId`: their contracts, payments and history go to it,
 * it takes the contact data it lacks, and the others are deleted. An opt-out of any of them stays. The
 * portal access of the kept buyer wins; without one, it takes over the access of another.
 * Returns { kept, removed: [{ _id, name, idNumber, email }], contracts } (contracts moved).
 */
export const mergeBuyers = async ({ tenantId, companyId, keepId, removeIds }) => inTransaction(async (session) => {
  const scope = { tenantId, companyId };
  const ids = [...new Set((Array.isArray(removeIds) ? removeIds : []).map(String))].filter((id) => id !== String(keepId));
  if (!ids.length || ![keepId, ...ids].every((id) => mongoose.isValidObjectId(id))) throw new AppError('Elige los compradores que se unen', 400);
  const kept = await Client.findOne({ _id: keepId, ...scope }).session(session);
  const others = await Client.find({ _id: { $in: ids }, ...scope }).session(session);
  if (!kept || others.length !== ids.length) throw new AppError('Comprador no encontrado', 404);

  const lotsOf = async (buyers) => (await Contract.find({ ...scope, client: { $in: buyers }, status: { $ne: 'TERMINADO' } }).select('lot').session(session).lean()).map((c) => String(c.lot));
  const lots = await lotsOf([kept._id, ...ids]);
  if (new Set(lots).size !== lots.length) {
    throw new AppError('Los dos compradores tienen un contrato abierto del mismo lote: termina el que sobra antes de unirlos', 409);
  }

  let contracts = 0;
  for (const [Model, field] of BY_BUYER) {
    const { modifiedCount } = await Model.updateMany({ ...(Model === Conversation ? { tenantId } : scope), [field]: { $in: ids } }, { $set: { [field]: kept._id } }, { session });
    if (Model === Contract) contracts = modifiedCount;
  }

  for (const other of others) {
    for (const field of FILLED_FIELDS) if (!kept[field] && other[field]) kept[field] = other[field];
    if (other.contactConsent?.status === 'baja') kept.contactConsent = other.contactConsent;
    const known = new Set((kept.noticeExclusions || []).map((e) => e.notice));
    const extra = (other.noticeExclusions || []).filter((e) => !known.has(e.notice));
    if (extra.length) kept.noticeExclusions = [...(kept.noticeExclusions || []), ...extra];
  }
  kept.phones = [...new Set([kept.phone, ...kept.phones, ...others.flatMap((o) => [o.phone, ...o.phones])].filter(Boolean))];
  await kept.save({ session });

  let hasAccess = Boolean(await User.exists({ tenantId, role: 'cliente', clientId: kept._id }).session(session));
  for (const member of await User.find({ tenantId, role: 'cliente', clientId: { $in: ids } }).session(session)) {
    if (hasAccess) {
      await UserCompany.deleteMany({ userId: member._id }, { session });
      await User.deleteOne({ _id: member._id }, { session });
    } else {
      member.clientId = kept._id;
      await member.save({ session });
      hasAccess = true;
    }
  }

  await Client.deleteMany({ _id: { $in: ids }, ...scope }, { session });
  return { kept, removed: others.map(({ _id, name, idNumber, email }) => ({ _id, name, idNumber, email })), contracts };
});

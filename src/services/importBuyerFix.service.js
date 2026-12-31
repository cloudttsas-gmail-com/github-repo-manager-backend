import Client from '../models/Client.js';
import Contract from '../models/Contract.js';
import { clientDataOf } from '../controllers/import.controller.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { errorForLog } from '../utils/logPrivacy.js';
import { couldBeSamePerson, isSamePerson } from '../utils/personName.js';
import { syncPortalAccount } from '../utils/portalAccount.js';
import { mergeBuyers, moveContractToBuyer } from './buyerMerge.service.js';
import { documentTypeAfter } from '../utils/identityDocument.js';

/**
 * Cédulas corrected in the spreadsheet (the change `buyerId` of importSyncDiff.service.js, only when the
 * row kept its buyer's name). They are written before the rest of the row, so the same row can also
 * correct its payment plan: the importer finds a sale by the cédula of its buyer.
 */

export const ID_TAKEN = 'La cédula de la fila ya es de otro comprador del proyecto. Revisa cuál de los dos la tiene mal escrita.';

/** Contact data of a buyer who gets a record of their own: from the one they had, or from their row */
const contactOf = (previous, sameBuyer, row) => {
  if (!sameBuyer) return clientDataOf(row.raw);
  const { phone, phones, email, address, expeditionPlace, behavior, contactConsent, noticeExclusions } = previous;
  return { phone, phones, email, address, expeditionPlace, behavior, contactConsent, noticeExclusions };
};
const withValue = (fields) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== ''));

/** What a person asked not to receive goes with them to the record they already had */
const keepOptOuts = async (scope, clientId, previous) => {
  const kept = await Client.findOne({ _id: clientId, ...scope });
  if (previous.contactConsent?.status === 'baja') kept.contactConsent = previous.contactConsent;
  const known = new Set((kept.noticeExclusions || []).map((e) => e.notice));
  const extra = (previous.noticeExclusions || []).filter((e) => !known.has(e.notice));
  if (extra.length) kept.noticeExclusions = [...(kept.noticeExclusions || []), ...extra];
  await kept.save({ validateModifiedOnly: true });
};

const portalFollows = (client, previousEmail) => syncPortalAccount(client, { previousEmail })
  .catch((error) => console.error('[IMPORT_SYNC] Could not update the portal account:', errorForLog(error)));

/** Corrects the cédula of one buyer in the units of `group`. Returns the client each of them ends with. */
const correctBuyer = async (req, { clientId, idNumber, documentType, units }) => {
  const { tenantId, companyId, userId } = req.user;
  const scope = { tenantId, companyId };
  const [client, twin, contracts] = await Promise.all([
    Client.findOne({ _id: clientId, ...scope }),
    Client.findOne({ ...scope, idNumber, _id: { $ne: clientId } }).lean(),
    Contract.countDocuments({ ...scope, client: clientId }),
  ]);
  if (!client) throw new AppError('El comprador cambió en Operix mientras se sincronizaba.', 409);
  const names = units.map((unit) => unit.next.buyerName);
  const onePerson = names.every((name) => couldBeSamePerson(names[0], name)) && (!twin || names.every((name) => isSamePerson(twin.name, name)));
  if (!onePerson) throw new AppError(ID_TAKEN, 409);

  const sameBuyer = units.every((unit) => unit.sameBuyer);
  if (sameBuyer && contracts === units.length) {
    const before = { name: client.name, documentType: client.documentType, idNumber: client.idNumber };
    // Every contract of the buyer follows: their record is corrected, or joins the one that already had the cédula
    if (twin) {
      const { kept, removed } = await mergeBuyers({ ...scope, keepId: twin._id, removeIds: [clientId] });
      await portalFollows(kept, removed.find((r) => r.email)?.email);
      await logAudit(req, { action: 'MERGE_CLIENTS', module: 'CLIENTS', targetId: kept._id, details: { kept: { name: kept.name, idNumber: kept.idNumber }, removed: [before], contracts, source: 'import' } });
      return units.map(() => kept._id);
    }
    client.documentType = documentTypeAfter(before, idNumber, documentType);
    client.idNumber = idNumber;
    await client.save({ validateModifiedOnly: true });
    await portalFollows(client);
    await logAudit(req, { action: 'UPDATE_CLIENT', module: 'CLIENTS', targetId: client._id, details: { before, idNumber, source: 'import' } });
    return units.map(() => client._id);
  }

  // The buyer keeps other contracts with the cédula they had: only the ones of these rows move
  const owners = [];
  for (const unit of units) {
    const { contract, from, to, created } = await moveContractToBuyer({
      ...scope, userId, contractId: unit.ids.contract, buyer: { name: unit.next.buyerName || client.name, documentType: unit.sameBuyer ? documentTypeAfter(client, idNumber, documentType) : documentType, idNumber },
    });
    if (created) await Client.updateOne({ _id: to._id, ...scope }, { $set: withValue(contactOf(client, unit.sameBuyer, unit.next)) });
    else if (unit.sameBuyer) await keepOptOuts(scope, to._id, client);
    await logAudit(req, {
      action: 'CHANGE_CONTRACT_BUYER', module: 'CONTRACTS', targetId: contract._id, details: { from, to: to._id, name: to.name, idNumber: to.idNumber, created, source: 'import' },
    });
    owners.push(to._id);
  }
  return owners;
};

/**
 * Applies the corrected cédulas of the chosen units, buyer by buyer: one that fails leaves the others in.
 * @returns {{ clientOf: Map<string, ObjectId>, failed: Map<string, string> }} by unit key: the buyer the
 * unit has now, and why it could not be corrected.
 */
export const applyBuyerFixes = async (req, units) => {
  const groups = new Map();
  units.forEach((unit) => {
    const key = `${unit.ids.client}|${unit.next.cedula}`;
    if (!groups.has(key)) groups.set(key, { clientId: unit.ids.client, idNumber: unit.next.cedula, documentType: unit.next.documentType, units: [] });
    groups.get(key).units.push(unit);
  });
  const clientOf = new Map();
  const failed = new Map();
  for (const group of groups.values()) {
    try {
      const owners = await correctBuyer(req, group);
      group.units.forEach((unit, i) => clientOf.set(unit.key, owners[i]));
    } catch (error) {
      if (!(error instanceof AppError)) console.error('[IMPORT_SYNC] A cédula was not corrected:', errorForLog(error));
      const why = error instanceof AppError ? error.message : 'No se pudo corregir la cédula del comprador.';
      group.units.forEach((unit) => failed.set(unit.key, why));
    }
  }
  return { clientOf, failed };
};

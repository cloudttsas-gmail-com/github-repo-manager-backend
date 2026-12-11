import mongoose from 'mongoose';
import Contract from '../models/Contract.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { parseBusinessDate } from '../utils/dates.js';
import { assertContractOpen } from './contractTermination.service.js';
import { bogotaDay } from './statementSummary.service.js';

/**
 * «Paz y salvo» of a contract: the certificate that the buyer owes nothing is issued outside Operix;
 * here the team only registers whether it was issued and when (also loaded by the import, PAZ Y
 * SALVO and FECHA PAZ Y SALVO). Issuing it without a date takes today; un-issuing clears the date.
 */
export const setPazYSalvo = async ({ contractId, tenantId, companyId, body = {}, req }) => {
  if (!mongoose.isValidObjectId(contractId)) throw new AppError('Contrato no encontrado', 404);
  if (typeof body.issued !== 'boolean') throw new AppError('Indica si el paz y salvo está expedido (sí o no)', 400);
  const contract = await Contract.findOne({ _id: contractId, tenantId, companyId });
  if (!contract) throw new AppError('Contrato no encontrado', 404);
  assertContractOpen(contract, 'Este contrato está terminado: no lleva paz y salvo.');

  let date;
  if (body.issued) {
    date = body.date ? parseBusinessDate(String(body.date), null) : parseBusinessDate(bogotaDay(new Date()), null);
    if (!date) throw new AppError('La fecha del paz y salvo no es válida', 400);
    if (bogotaDay(date) > bogotaDay(new Date())) throw new AppError('La fecha del paz y salvo no puede ser futura', 400);
  }
  const previous = contract.pazYSalvo ? { issued: contract.pazYSalvo.issued, date: contract.pazYSalvo.date || null } : null;
  contract.pazYSalvo = {
    issued: body.issued,
    ...(date ? { date } : {}),
    updatedBy: req?.user?.userId,
    updatedByName: req?.user?.fullName,
    updatedAt: new Date(),
  };
  await contract.save();
  if (req) {
    await logAudit(req, {
      action: 'UPDATE_PAZ_Y_SALVO',
      module: 'CONTRACTS',
      targetId: contract._id,
      details: { issued: body.issued, date: date ? bogotaDay(date) : null, previous },
    });
  }
  return contract;
};

import {
  getPaymentPlanPolicy,
  updatePaymentPlanPolicy,
  registerInitialExtension,
  changeInitialDeadline,
  deadlineAuthorizers,
  myDeadlineChanges,
  markDeadlineChangesSeen,
  registerOtrosi,
  setContractLegalStatus,
} from '../services/paymentPlan.service.js';
import { terminateContract as terminate, listTerminatedContracts } from '../services/contractTermination.service.js';
import { setPazYSalvo } from '../services/pazYSalvo.service.js';

/**
 * «Paz y salvo»: registers whether the certificate was issued and its date (issued outside Operix).
 */
export const updatePazYSalvo = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const contract = await setPazYSalvo({ contractId: req.params.id, tenantId, companyId, body: req.body, req });
    res.json({ success: true, message: 'Paz y salvo registrado', data: { contract: { _id: contract._id, pazYSalvo: contract.pazYSalvo } } });
  } catch (error) {
    next(error);
  }
};

/**
 * Payment plan policy of the active company (project).
 */
export const getPolicy = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const policy = await getPaymentPlanPolicy({ tenantId, companyId });
    res.json({ success: true, data: { policy } });
  } catch (error) {
    next(error);
  }
};

export const updatePolicy = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const policy = await updatePaymentPlanPolicy({ tenantId, companyId, input: req.body.policy || req.body, req });
    res.json({ success: true, message: 'Política del plan de pagos actualizada', data: { policy } });
  } catch (error) {
    next(error);
  }
};

/**
 * Registers the contract's legal state (signed outside Operix).
 */
export const updateLegalStatus = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const contract = await setContractLegalStatus({
      contractId: req.params.id, tenantId, companyId, body: req.body, file: req.file, req,
    });
    res.json({ success: true, message: 'Estado del contrato registrado', data: { contract } });
  } catch (error) {
    next(error);
  }
};

/**
 * «Registrar ampliación del plazo de la inicial» (approved outside Operix).
 */
export const createInitialExtension = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const contract = await registerInitialExtension({
      contractId: req.params.id, tenantId, companyId, body: req.body, req,
    });
    res.json({ success: true, message: 'Ampliación del plazo de la cuota inicial registrada', data: { contract } });
  } catch (error) {
    next(error);
  }
};

/**
 * «Cambiar plazo de la inicial»: 15 or 30 days from the sale, or more days, with note and authorizer.
 */
export const updateInitialDeadline = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { contract, notice } = await changeInitialDeadline({
      contractId: req.params.id, tenantId, companyId, body: req.body, req,
    });
    res.json({ success: true, message: 'Plazo de la cuota inicial cambiado', data: { contract, notice } });
  } catch (error) {
    next(error);
  }
};

/**
 * Who can authorize a deadline change in the active project.
 */
export const listDeadlineAuthorizers = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    const authorizers = await deadlineAuthorizers({ tenantId, companyId });
    // The modal picks the person registering when they can authorize
    res.json({ success: true, data: authorizers.map((u) => ({ ...u, isMe: String(u._id) === String(userId) })) });
  } catch (error) {
    next(error);
  }
};

/**
 * Deadline changes authorized in my name by someone else (last 7 days).
 */
export const listMyDeadlineChanges = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    res.json({ success: true, data: await myDeadlineChanges({ tenantId, companyId, userId }) });
  } catch (error) {
    next(error);
  }
};

export const seeMyDeadlineChanges = async (req, res, next) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    await markDeadlineChangesSeen({ tenantId, companyId, userId });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
};

/**
 * «Registrar otrosí» (approved and signed outside Operix).
 */
export const createOtrosi = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const contract = await registerOtrosi({
      contractId: req.params.id, tenantId, companyId, body: req.body, file: req.file, req,
    });
    res.json({ success: true, message: 'Otrosí registrado y plan recalculado', data: { contract } });
  } catch (error) {
    next(error);
  }
};

/**
 * «Terminar contrato»: desistimiento, incumplimiento or mutuo acuerdo. Cancels the unpaid quotas
 * and frees the lot; payments and receipts stay.
 */
export const terminateContract = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const { contract, lot, cancelledQuotas, cancelledCommissionInstallments } = await terminate({
      contractId: req.params.id, tenantId, companyId, body: req.body, file: req.file, req,
    });
    res.json({
      success: true,
      message: lot?.status === 'disponible'
        ? 'Contrato terminado. El inmueble quedó disponible.'
        : 'Contrato terminado.',
      data: { contract, lot, cancelledQuotas, cancelledCommissionInstallments },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Terminated contracts of the active project (filters: type, from, to, search, lotId; paged).
 */
export const getTerminatedContracts = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const result = await listTerminatedContracts({ tenantId, companyId, user: req.user, query: req.query });
    res.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

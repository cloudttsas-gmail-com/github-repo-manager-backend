import { catchAsync } from '../utils/catchAsync.js';
import { logAudit } from '../utils/auditLogger.js';
import { inTransaction } from '../services/complex/residents.service.js';
import { paymentAudit } from './complexPayments.controller.js';
import {
  listConcepts, previewConcept, createConcept, updateConcept, raiseConcept,
} from '../services/complex/concepts.service.js';
import {
  draftRun, issueRun, voidRun, voidCharge, createManualCharge, listRuns, getRun, listCharges, runView,
  getBillingSettings, updateBillingSettings,
} from '../services/complex/billingRuns.service.js';

const MODULE = 'COMPLEX_BILLING';
const sumOf = (lines) => lines.reduce((sum, l) => sum + l.amount, 0);

export const getConcepts = catchAsync(async (req, res) => {
  res.json({ success: true, data: await listConcepts(req.user, req.query) });
});

export const postConceptPreview = catchAsync(async (req, res) => {
  res.json({ success: true, data: await previewConcept(req.user, req.body) });
});

export const postConcept = catchAsync(async (req, res) => {
  const data = await inTransaction(async (session) => {
    const result = await createConcept(req.user, req.body, session);
    const { concept } = result;
    await logAudit(req, {
      action: 'CREATE_CHARGE_CONCEPT', module: MODULE, targetId: String(concept._id), session,
      details: { name: concept.name, kind: concept.kind, amountMode: concept.rates[0].amountMode, startsOn: concept.startsOn, warnings: result.warnings.map((w) => w.code) },
    });
    return result;
  });
  res.status(201).json({ success: true, data });
});

export const putConcept = catchAsync(async (req, res) => {
  const data = await inTransaction(async (session) => {
    const result = await updateConcept(req.user, req.params.id, req.body, session);
    // A change that moves amounts and was not confirmed is only a preview: nothing to log
    if (!result.confirmed) return result;
    await logAudit(req, {
      action: 'UPDATE_CHARGE_CONCEPT', module: MODULE, targetId: String(req.params.id), session,
      details: { fields: Object.keys(req.body || {}), newRateFrom: result.newRate?.from ?? null, active: result.concept.active },
    });
    return result;
  });
  res.json({ success: true, data });
});

export const postConceptIncrease = catchAsync(async (req, res) => {
  // Only a confirmed raise saves; anything else is its preview
  if (req.body?.confirm !== true) {
    res.json({ success: true, data: await raiseConcept(req.user, req.params.id, req.body) });
    return;
  }
  const data = await inTransaction(async (session) => {
    const result = await raiseConcept(req.user, req.params.id, req.body, session);
    await logAudit(req, {
      action: 'RAISE_CHARGE_CONCEPT', module: MODULE, targetId: String(req.params.id), session,
      details: {
        from: result.newRate.from, mode: req.body.change?.mode, value: req.body.change?.value ?? null,
        retroactiveUnits: result.retroactive.length, retroactiveTotal: sumOf(result.retroactive),
        retroactiveConceptId: result.retroactiveConcept ? String(result.retroactiveConcept._id) : null,
      },
    });
    return result;
  });
  res.json({ success: true, data });
});

// ---------------------------------------------------------------- runs and charges

/** Who acts: the scope of the complex plus the account, kept on what is drafted, issued or voided. */
const actorScope = (user) => ({ tenantId: user.tenantId, companyId: user.companyId, accountId: user.accountId || user._id || null });
const runDetails = (run) => ({ period: run.period, status: run.status, lines: run.lines?.length ?? 0, total: run.totals?.amount ?? 0 });

export const getRuns = catchAsync(async (req, res) => {
  res.json({ success: true, data: await listRuns(req.user) });
});

export const getRunDetail = catchAsync(async (req, res) => {
  res.json({ success: true, data: await getRun(req.user, req.params.id) });
});

export const postDraftRun = catchAsync(async (req, res) => {
  const run = await draftRun(actorScope(req.user), req.body?.period);
  await logAudit(req, { action: 'DRAFT_BILLING_RUN', module: MODULE, targetId: String(run._id), details: runDetails(run) });
  res.json({ success: true, data: runView(run) });
});

export const postIssueRun = catchAsync(async (req, res) => {
  // Logged only by the call that issued it (a repeated or resumed request that finds it issued is not)
  const run = await issueRun(actorScope(req.user), req.params.id, {
    onIssued: (issued) => logAudit(req, { action: 'ISSUE_BILLING_RUN', module: MODULE, targetId: String(issued._id), details: runDetails(issued) }),
    onCreditApplied: paymentAudit(req, 'APPLY_UNIT_CREDIT'),
    expectedRevision: req.body?.expectedRevision,
  });
  res.json({ success: true, data: runView(run) });
});

export const postVoidRun = catchAsync(async (req, res) => {
  const run = await voidRun(actorScope(req.user), req.params.id, {
    reason: req.body?.reason,
    audit: (session, details) => logAudit(req, { action: 'VOID_BILLING_RUN', module: MODULE, targetId: String(req.params.id), session, details }),
    onCreditApplied: paymentAudit(req, 'APPLY_UNIT_CREDIT'),
  });
  res.json({ success: true, data: runView(run) });
});

export const getCharges = catchAsync(async (req, res) => {
  const { charges, pagination } = await listCharges(req.user, req.query);
  res.json({ success: true, data: charges, pagination });
});

export const postCharge = catchAsync(async (req, res) => {
  const data = await createManualCharge(actorScope(req.user), req.body, {
    audit: (session, details) => logAudit(req, { action: 'CREATE_MANUAL_CHARGE', module: MODULE, session, details }),
    onCreditApplied: paymentAudit(req, 'APPLY_UNIT_CREDIT'),
  });
  res.status(201).json({ success: true, data });
});

export const postVoidCharge = catchAsync(async (req, res) => {
  const charge = await voidCharge(actorScope(req.user), req.params.id, {
    reason: req.body?.reason,
    audit: (session, details) => logAudit(req, { action: 'VOID_CHARGE', module: MODULE, targetId: String(req.params.id), session, details }),
    onCreditApplied: paymentAudit(req, 'APPLY_UNIT_CREDIT'),
  });
  res.json({ success: true, data: charge });
});

export const getSettings = catchAsync(async (req, res) => {
  res.json({ success: true, data: await getBillingSettings(req.user) });
});

export const putSettings = catchAsync(async (req, res) => {
  const before = await getBillingSettings(req.user);
  const data = await updateBillingSettings(req.user, req.body);
  await logAudit(req, { action: 'UPDATE_COMPLEX_BILLING_SETTINGS', module: MODULE, details: { before, after: data } });
  res.json({ success: true, data });
});

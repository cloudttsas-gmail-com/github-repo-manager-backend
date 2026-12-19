import { catchAsync } from '../utils/catchAsync.js';
import { logAudit } from '../utils/auditLogger.js';
import { inTransaction } from '../services/complex/residents.service.js';
import {
  listConcepts, previewConcept, createConcept, updateConcept, raiseConcept,
} from '../services/complex/concepts.service.js';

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
      },
    });
    return result;
  });
  res.json({ success: true, data });
});

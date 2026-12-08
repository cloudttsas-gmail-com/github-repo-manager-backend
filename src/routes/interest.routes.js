import express from 'express';
import { protect, restrictTo } from '../middleware/auth.js';
import UsuryRate from '../models/UsuryRate.js';
import { currentUsury, monthlyRate, usuryOf } from '../services/usury.service.js';
import { parseBusinessDate } from '../utils/dates.js';
import { logAudit } from '../utils/auditLogger.js';

// Configuración › Intereses: the usury rate and the interest policy of the agency and its projects
const router = express.Router();

router.use(protect);

const HISTORY_PERIODS = 24;

/** GET /api/interest/usury: the rate in force (or the last known, «por confirmar») and the history. */
router.get('/usury', async (req, res) => {
  try {
    const { rate, stale } = await currentUsury();
    const history = await UsuryRate.find().sort({ validFrom: -1 }).limit(HISTORY_PERIODS).lean();
    res.json({
      success: true,
      data: { current: rate, stale, monthly: rate ? monthlyRate(rate.usuryEA) : null, history },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'No se pudo consultar la tasa de usura' });
  }
});

/** POST /api/interest/usury: loads a period by hand when datos.gov.co does not have it (superadmin). */
router.post('/usury', restrictTo('superadmin'), async (req, res) => {
  try {
    const { validFrom, validTo, resolution } = req.body || {};
    const ibcEA = Number(req.body?.ibcEA);
    const from = parseBusinessDate(validFrom, null);
    const to = parseBusinessDate(validTo, null);
    if (!from || !to || to < from) return res.status(400).json({ success: false, message: 'Indica las fechas de vigencia, del primer al último día.' });
    if (!Number.isFinite(ibcEA) || ibcEA <= 0 || ibcEA >= 100) return res.status(400).json({ success: false, message: 'El interés bancario corriente debe ser un porcentaje entre 0 y 100.' });
    if (await UsuryRate.exists({ validFrom: from })) return res.status(409).json({ success: false, message: 'Ya hay una tasa para ese periodo; las tasas de meses cargados no se cambian.' });
    const rate = await UsuryRate.create({
      validFrom: from, validTo: to, ibcEA, usuryEA: usuryOf(ibcEA),
      resolution: String(resolution || '').trim(), source: 'manual', createdBy: req.user.accountId,
    });
    await logAudit(req, { action: 'CREATE_USURY_RATE', module: 'INTEREST', targetId: rate._id, details: { validFrom, validTo, ibcEA, usuryEA: rate.usuryEA, resolution: rate.resolution } });
    res.status(201).json({ success: true, data: rate });
  } catch (error) {
    res.status(500).json({ success: false, message: 'No se pudo guardar la tasa de usura' });
  }
});

export default router;

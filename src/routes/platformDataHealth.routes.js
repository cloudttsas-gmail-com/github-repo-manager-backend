import express from 'express';
import { protect, restrictTo } from '../middleware/auth.js';
import { diagnoseProject, fixProject } from '../services/dataHealth.service.js';
import { logAudit } from '../utils/auditLogger.js';

// Administración › Plataforma › Salud de datos: only the superadmin, every other role gets 403
const router = express.Router();

router.use(protect, restrictTo('superadmin'));

/** GET /api/platform/data-health?companyId= — what keeps the project's figures from adding up. Reads only. */
router.get('/', async (req, res, next) => {
  try {
    res.json({ success: true, data: await diagnoseProject(req.query.companyId) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/platform/data-health/fix { companyId, fixes: [...], dryRun }
 * Dry run unless `dryRun` is exactly false; a real run is recorded in the audit log.
 */
router.post('/fix', async (req, res, next) => {
  try {
    const { companyId, fixes, dryRun } = req.body || {};
    const realRun = dryRun === false;
    const result = await fixProject(companyId, {
      fixes: Array.isArray(fixes) ? fixes : [],
      dryRun: !realRun,
      userId: req.user.userId || req.user._id,
    });
    if (realRun) {
      await logAudit(req, { action: 'DATA_HEALTH_FIX', module: 'PLATFORM', targetId: companyId, details: result });
    }
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
});

export default router;

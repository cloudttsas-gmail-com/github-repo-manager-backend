import Company from '../models/Company.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import {
  importReviewChecks, importReviewOverdue, importReviewPreview, resumeImportReview,
} from '../services/importReview.service.js';
import { kickNotices, planProjectReminders } from '../services/automaticNotices.service.js';
import { kickCampaigns } from '../services/campaignSender.service.js';

/** Review of the active project after an import: its automatic messages wait until someone activates them. */

const loadCompany = async (req) => {
  const company = await Company.findOne({ _id: req.user.companyId, tenantId: req.user.tenantId });
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  return company;
};

/** GET /api/import-review: { paused: false } or the pause with what would go out and the data to check. */
export const getImportReview = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const review = company.importReview;
    if (!review?.pausedAt) return res.json({ success: true, data: { paused: false } });
    const now = new Date();
    const overdue = await importReviewOverdue(company, now);
    const [preview, checks] = await Promise.all([importReviewPreview(company, now, { overdue }), importReviewChecks(company, now, { overdue })]);
    res.json({
      success: true,
      data: {
        paused: true,
        pausedAt: review.pausedAt,
        by: { name: review.by?.name || '', role: review.by?.role || '' },
        file: review.file || '',
        canResume: hasPermission(req.user.role, PERMISSIONS.CARTERA_FOLLOWUP, req.user.businessType),
        preview,
        checks,
      },
    });
  } catch (error) { next(error); }
};

/** POST /api/import-review/resume: «Activar», the automatic messages of the project go out again. */
export const resumeReview = async (req, res, next) => {
  try {
    const company = await loadCompany(req);
    const { resumed, review } = await resumeImportReview(company._id);
    if (resumed) {
      await logAudit(req, {
        action: 'IMPORT_REVIEW_RESUME', module: 'IMPORT', targetId: company._id,
        details: { pausedAt: review?.pausedAt, pausedBy: review?.by?.name, file: review?.file },
      });
    }
    if (resumed) {
      // Today's reminders are queued now instead of at the next hourly round, and the held sends go on
      planProjectReminders(company._id);
      kickCampaigns();
    } else {
      kickNotices();
    }
    res.json({ success: true, data: { resumed } });
  } catch (error) { next(error); }
};

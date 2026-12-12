import express from 'express';
import { protect, restrictTo } from '../middleware/auth.js';
import { listSuperadmins, inviteSuperadmin, resendInvitation } from '../controllers/platformSuperadmins.controller.js';

// Administración › Plataforma › Superadministradores: only the superadmin, every other role gets 403
const router = express.Router();

router.use(protect, restrictTo('superadmin'));

router.get('/', listSuperadmins);
router.post('/', inviteSuperadmin);
router.post('/:accountId/resend', resendInvitation);

export default router;

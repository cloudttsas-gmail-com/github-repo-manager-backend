import express from 'express';
import { protect, restrictTo } from '../middleware/auth.js';
import {
  getOverview, updateSettings, listTenants, previewManual, sendManual, resendWelcome, setMarketingOptIn, getHistory, unsubscribeNews,
} from '../controllers/platformMessages.controller.js';

// Administración › Plataforma › Mensajes a inmobiliarias: only the superadmin, every other role gets 403
const router = express.Router();

// Public: the link of the news email to stop them (signed token, it only turns the news off)
router.get('/unsubscribe/:token', unsubscribeNews);

router.use(protect, restrictTo('superadmin'));

router.get('/', getOverview);
router.put('/settings', updateSettings);
router.get('/tenants', listTenants);
router.post('/tenants/:id/welcome', resendWelcome);
router.put('/tenants/:id/marketing', setMarketingOptIn);
router.post('/preview', previewManual);
router.post('/send', sendManual);
router.get('/history', getHistory);

export default router;

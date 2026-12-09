import express from 'express';
import { protect, restrictTo } from '../middleware/auth.js';
import {
  getOverview, connectNumber,
  registerManualNumber, refreshNumber, setSender, disconnectNumber, releaseNumber,
  getWabaTemplates, createWabaTemplates, sendTest, searchProjects, setServerProjects, getHistory,
} from '../controllers/platformWhatsapp.controller.js';

// Administración › Plataforma › WhatsApp de Operix: only the superadmin, every other role gets 403
const router = express.Router();

router.use(protect, restrictTo('superadmin'));

router.get('/', getOverview);
router.get('/history', getHistory);
router.get('/projects', searchProjects);
router.post('/numbers', connectNumber);
router.post('/numbers/manual', registerManualNumber);
router.post('/numbers/:id/refresh', refreshNumber);
router.delete('/numbers/:id', disconnectNumber);
router.post('/numbers/:id/release', releaseNumber);
router.put('/sender', setSender);
router.get('/wabas/:wabaId/templates', getWabaTemplates);
router.post('/wabas/:wabaId/templates/defaults', createWabaTemplates);
router.post('/test', sendTest);
router.put('/server-projects', setServerProjects);

export default router;

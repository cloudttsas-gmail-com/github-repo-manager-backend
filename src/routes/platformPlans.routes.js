import express from 'express';
import { protect, restrictTo } from '../middleware/auth.js';
import { listPlans, quotePlans, createPlan, updatePlan, listProjects, setProjectPlan } from '../controllers/platformPlans.controller.js';

// Administración › Plataforma › Planes: only the superadmin, every other role gets 403
const router = express.Router();

router.use(protect, restrictTo('superadmin'));

router.get('/', listPlans);
router.post('/', createPlan);
router.get('/quote', quotePlans);
router.get('/projects', listProjects);
router.put('/projects/:id', setProjectPlan);
router.put('/:key', updatePlan);

export default router;

import express from 'express';
import { protect, restrictTo } from '../middleware/auth.js';
import { getProject } from '../controllers/platformViewAs.controller.js';

// «Ver como» of the top bar: only the superadmin, every other role gets 403
const router = express.Router();

router.use(protect, restrictTo('superadmin'));

router.get('/', getProject);

export default router;

import express from 'express';
import {
  getAllUsers,
  createUser,
  updateUser,
  changeUserEmail,
  deleteUser,
  changeUserPassword,
  resendAccess,
  updateProfile,
  changeMyPassword,
  requestMyEmailChange,
  uploadProfileImage,
  getSellers,
  getSystemLogs,
  getSystemLogsMetadata,
  exportSystemLogs,
} from '../controllers/admin.controller.js';
import { protect, checkPermission, restrictTo, teamOnly } from '../middleware/auth.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import upload from '../middleware/upload.js';

const router = express.Router();

// All admin-user routes require auth + tenant context
router.use(protect);
router.use(tenantMiddleware);

// Superadmin only
router.get('/logs', checkPermission(PERMISSIONS.SYSTEM_LOGS), getSystemLogs);
router.get('/logs/metadata', checkPermission(PERMISSIONS.SYSTEM_LOGS), getSystemLogsMetadata);
router.get('/logs/export', checkPermission(PERMISSIONS.SYSTEM_LOGS), exportSystemLogs);

// Other admin routes
router.get('/all', checkPermission(PERMISSIONS.EQUIPO_VIEW), getAllUsers);
// The seller list also feeds the sale, the reservation and the seller change: whoever names a seller needs it
router.get('/sellers', (req, res, next) => (
  hasPermission(req.user.role, PERMISSIONS.LOTES_ASSIGN_SELLER, req.user.businessType)
    ? next()
    : checkPermission(PERMISSIONS.EQUIPO_VIEW)(req, res, next)
), getSellers);
router.post('/create', checkPermission(PERMISSIONS.EQUIPO_MANAGE), createUser);
router.put('/update/:id', checkPermission(PERMISSIONS.EQUIPO_MANAGE), updateUser);
// Only Operix's team changes the email someone signs in with
router.put('/update/:id/email', restrictTo('superadmin'), changeUserEmail);
router.put('/change-password/:id', checkPermission(PERMISSIONS.EQUIPO_MANAGE), changeUserPassword);
// «Reenviar acceso»: a new link to create the password, by email and WhatsApp
router.post('/:id/resend-access', checkPermission(PERMISSIONS.EQUIPO_MANAGE), resendAccess);
router.delete('/delete/:id', checkPermission(PERMISSIONS.EQUIPO_DELETE), deleteUser);

// Profile routes: anyone on a team, for their own account. A buyer uses the portal's (/auth/client-password,
// which asks for the current password)
router.put('/profile', teamOnly, updateProfile);
router.put('/change-my-password', teamOnly, changeMyPassword);
router.put('/profile/email', teamOnly, requestMyEmailChange);
router.put('/upload-photo', teamOnly, upload.single('image'), uploadProfileImage);

export default router;

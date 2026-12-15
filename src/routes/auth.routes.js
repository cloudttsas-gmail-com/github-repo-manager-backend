import { Router } from 'express';
import {
  register,
  login,
  logout,
  getMe,
  selectTenant,
  switchTenant,
  getBusinesses,
  refreshTokenHandler,
  verifyClientOtp,
  requestClientPasswordReset,
  resetClientPassword,
  getClientProjects,
  switchClient,
  changeClientPassword,
  checkPasswordSetup,
  completePasswordSetup,
  confirmEmailChange,
} from '../controllers/auth.controller.js';
import { protect } from '../middleware/auth.js';
import validate from '../middleware/validate.js';
import {
  registerValidation,
  loginValidation,
  passwordSetupValidation,
} from '../validators/auth.validators.js';

const router = Router();

// Public auth routes
router.post('/register', validate(registerValidation), register);
router.post('/login', validate(loginValidation), login);
router.post('/admin/login', validate(loginValidation), login); // alias for frontend compatibility
router.post('/verify-client-otp', verifyClientOtp);
router.post('/select-tenant', selectTenant);
router.post('/refresh', refreshTokenHandler);
router.post('/client-password/request', requestClientPasswordReset);
router.post('/client-password/reset', resetClientPassword);
// One-time link of the welcome to an inmobiliaria's admin (plataforma_bienvenida)
router.get('/password-setup/:token', checkPasswordSetup);
router.post('/password-setup', validate(passwordSetupValidation), completePasswordSetup);
router.post('/confirm-email', confirmEmailChange);
// Only clears the session cookies, so it also works once the access token has expired
router.post('/logout', logout);

// Protected auth routes
router.get('/me', protect, getMe);
router.get('/client-projects', protect, getClientProjects);
router.post('/switch-client', protect, switchClient);
router.get('/businesses', protect, getBusinesses);
router.post('/switch-tenant', protect, switchTenant);
router.put('/client-password', protect, changeClientPassword);

export default router;

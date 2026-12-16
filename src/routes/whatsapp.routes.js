import express from 'express';
import { 
  verifyWebhook, 
  handleWebhook, 
  getChatHistory, 
  getConversations,
  getTemplates,
  createDefaultTemplates,
  createTemplate,
  editTemplate, getTemplateHistory, restoreTemplateVersion,
  getTemplateFields,
  prepareTemplateHeader,
  deleteTemplate,
  sendMessage,
  connect,
  connectManual,
  disconnect,
  getConfig,
  getNoticeSwitches,
  updateNoticeSwitch,
  getHeldNotices,
  sendHeldNoticesNow,
  getClientExclusionOptions,
  getNoticeRecipients,
  updateRecipientsAuto,
  sendRecipientsNotice,
  getClientNoticeHistory,
  updateClientExclusion,
} from '../controllers/whatsapp.controller.js';
import { protect, checkPermission, teamOnly } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { PERMISSIONS } from '../config/permissions.js';
import { uploadTemplateMedia } from '../middleware/upload.js';

const router = express.Router();

// Public Webhook routes (called by Meta)
router.get('/webhook', verifyWebhook);
router.post('/webhook', handleWebhook);

// Protected routes (called by CRM)
router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));

// The buyer's portal account belongs to the same tenant, but never uses the company's WhatsApp
router.use(teamOnly);

// Connecting the company's number is configuration; chats and reading templates are collection
// follow-up; whoever runs the campaigns writes their templates (a seller does not)
const canConfigure = checkPermission(PERMISSIONS.CONFIG_TENANT);
const canFollowUp = checkPermission(PERMISSIONS.CARTERA_FOLLOWUP);
const canWriteTemplates = checkPermission(PERMISSIONS.COBRANZA_CAMPAIGNS);

// Everything but the public signup values acts on the active project (`?companyId=`)
router.get('/config', canConfigure, getConfig);
router.post('/connect', canConfigure, companyMiddleware, connect);
router.post('/connect/manual', canConfigure, companyMiddleware, connectManual);
router.post('/templates/defaults', canConfigure, companyMiddleware, createDefaultTemplates);
// Which notices the project sends on its own: anyone who follows up sees them, configuration changes them
router.get('/notices', canFollowUp, companyMiddleware, getNoticeSwitches);
router.put('/notices/:notice', canConfigure, companyMiddleware, updateNoticeSwitch);
// What a turned-off notice would have sent, and sending it by hand to the numbers picked
router.get('/notices/:notice/held', canConfigure, companyMiddleware, getHeldNotices);
router.post('/notices/:notice/held/send', canConfigure, companyMiddleware, sendHeldNoticesNow);
// Buyers the team leaves out of notices (automatic, manual or both), apart from the buyer's opt-out
router.get('/client-exclusions/options', canFollowUp, getClientExclusionOptions);
router.put('/client-exclusions', canFollowUp, companyMiddleware, updateClientExclusion);
router.get('/client-exclusions/:clientId/history', canFollowUp, companyMiddleware, getClientNoticeHistory);
// Who each notice goes to, buyer by buyer: turning the automatic send off per buyer and sending by hand
router.get('/recipients/:notice', canFollowUp, companyMiddleware, getNoticeRecipients);
router.put('/recipients/:notice/auto', canFollowUp, companyMiddleware, updateRecipientsAuto);
router.post('/recipients/:notice/send', canFollowUp, companyMiddleware, sendRecipientsNotice);
router.post('/disconnect', canConfigure, companyMiddleware, disconnect);
router.get('/conversations', canFollowUp, companyMiddleware, getConversations);
router.get('/templates', canFollowUp, companyMiddleware, getTemplates);
router.get('/template-fields', canFollowUp, companyMiddleware, getTemplateFields);
router.post('/templates/header-sample', canWriteTemplates, companyMiddleware, uploadTemplateMedia.single('file'), prepareTemplateHeader);
router.post('/templates', canWriteTemplates, companyMiddleware, createTemplate);
router.put('/templates/:id', canWriteTemplates, companyMiddleware, editTemplate);
router.get('/templates/:id/history', canFollowUp, companyMiddleware, getTemplateHistory);
router.post('/templates/:id/restore', canWriteTemplates, companyMiddleware, restoreTemplateVersion);
router.delete('/templates/:name', canWriteTemplates, companyMiddleware, deleteTemplate);
router.get('/history/conversation/:conversationId', canFollowUp, companyMiddleware, getChatHistory);
router.get('/history/:clientId', canFollowUp, companyMiddleware, getChatHistory);
router.post('/send', canFollowUp, companyMiddleware, sendMessage);

export default router;

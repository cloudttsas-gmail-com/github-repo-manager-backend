import 'dotenv/config';
import app from './src/app.js';
import connectDB from './src/config/database.js';
import { startCampaignWorker } from './src/services/campaignSender.service.js';
import { startUsuryWorker } from './src/services/usury.service.js';
import { startNoticeWorker } from './src/services/automaticNotices.service.js';
import { startBusinessCalendarRefresh } from './src/services/businessCalendar.service.js';
import { refreshServerWhatsApp } from './src/services/platformWhatsapp.service.js';
import { startTenantMessagesWorker } from './src/services/tenantMessages.service.js';
import { startLegalRequirementWorker } from './src/services/legalFollowUp.service.js';
import { startDocumentTypeMigration } from './src/services/documentTypeMigration.service.js';
import { startComplexBillingWorker } from './src/services/complex/billingRuns.service.js';

const PORT = process.env.PORT || 5000;

// On Vercel, the database connection is also handled via middleware in app.js
// but we keep this here for local development and warm-up.
const startServer = async () => {
  try {
    await connectDB();
    // One-time adjustment of the buyers' documents, before the imports and the notices read them
    await startDocumentTypeMigration();
    // Operix's sender number (panel or WHATSAPP_* variables), read once before the first send
    await refreshServerWhatsApp().catch((error) => console.error('[PLATFORM WHATSAPP] not loaded:', error.message));
    // Whether Saturday is a payment day in each project, before the first overdue check
    await startBusinessCalendarRefresh();

    // Only listen if NOT on Vercel (local development)
    if (!process.env.VERCEL) {
      app.listen(PORT, () => {
        console.log(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
      });
      // WhatsApp sends go out from this process (there is no other scheduler)
      startCampaignWorker();
      // Plan de pagos, quota reminders and rejected payments, inside the contact hours of Ley 2300
      startNoticeWorker();
      // Usury rate of the month from datos.gov.co (Configuración › Intereses)
      startUsuryWorker();
      // Operix's subscription notices to the inmobiliarias, once a day from 9:00 in Bogotá
      startTenantMessagesWorker();
      // «Alarma: para requerimiento»: each project once a day from 7:00 in Bogotá
      startLegalRequirementWorker();
      // Residential complexes: next month's billing run from day 25 in Bogotá (issued only with autoIssue)
      startComplexBillingWorker();
    }
  } catch (error) {
    console.error('Failed to start database connection:', error.message);
    // In local dev we exit, in serverless we let Vercel handle the function state
    if (!process.env.VERCEL) {
      process.exit(1);
    }
  }
};

startServer();

// Important for Vercel: export the app as the default export
export default app;

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err.message);
  if (!process.env.VERCEL) process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err.message);
  if (!process.env.VERCEL) process.exit(1);
});

import Quota from '../models/Quota.js';
import Company from '../models/Company.js';
import Contract from '../models/Contract.js';
import { sendEmail } from './notifications.js';
import { agencyName, inProject } from './agency.js';
import { sendCompanyNotice, money, shortDate, propertyName } from '../services/whatsappTemplates.service.js';
import { quotaLabel } from '../services/statementSummary.service.js';
import { publicLinkUrl, signReceiptUrl } from './publicLinks.js';

/**
 * Send a single consolidated notification when multiple quotas are paid/processed in cascade.
 * `attempt` (the payment) gives the receipt of the whole payment and what it put on each quota,
 * partial ones included; without it, the first quota's receipt and what each quota has paid.
 */
export const sendConsolidatedPaymentNotifications = async (req, paidQuotaIds, companyId, attempt = null) => {
  try {
    if (!paidQuotaIds || paidQuotaIds.length === 0) return false;

    const quotaIds = attempt ? attempt.quotas.map((entry) => entry.quotaId) : paidQuotaIds;
    const quotas = await Quota.find({ _id: { $in: quotaIds } })
      .populate({
        path: 'contract',
        populate: [
          { path: 'client' },
          { path: 'lot' },
        ],
      })
      .sort({ type: 1, number: 1 });

    if (quotas.length === 0) return false;

    const firstQuota = quotas[0];
    const contract = firstQuota.contract;
    if (!contract || !contract.client) return false;

    const client = contract.client;
    const company = await Company.findById(companyId);
    const agency = await agencyName(company, 'Inmobiliaria');
    const inside = inProject(company, agency);

    const apiUrl = process.env.API_URL || `${req.protocol}://${req.get('host')}`;
    const statementUrl = publicLinkUrl('statement', contract._id, apiUrl);

    // Ensure all quotas have receiptUrl set
    for (const q of quotas) {
      const signedUrl = q.receiptUrl ? signReceiptUrl(q.receiptUrl) : publicLinkUrl('receipt', q._id, apiUrl);
      if (q.receiptUrl !== signedUrl) {
        q.receiptUrl = signedUrl;
        await Quota.findByIdAndUpdate(q._id, { receiptUrl: q.receiptUrl });
      }
    }

    // What the payment covered: the late interest first, then each quota, then what no quota took
    const paidOn = (q) => (attempt
      ? attempt.quotas.reduce((sum, entry) => (String(entry.quotaId) === String(q._id) ? sum + entry.amount : sum), 0)
      : q.amountPaid || q.value);
    const rows = [
      { label: 'Intereses de mora', amount: attempt?.lateInterestPaid || 0 },
      ...quotas.map((q) => ({ label: quotaLabel(q), amount: paidOn(q), receiptUrl: q.receiptUrl })),
      { label: 'Sin aplicar a cuotas', amount: attempt?.unappliedAmount || 0 },
    ].filter((row) => row.amount > 0);
    const totalAmount = attempt?.amount || rows.reduce((sum, row) => sum + row.amount, 0);

    // WhatsApp from the company's number, with the receipt of the whole payment attached
    if (client.phone) {
      await sendCompanyNotice({
        company,
        to: client.phone,
        clientId: client._id,
        notice: 'pago_recibido',
        values: {
          clientName: client.name,
          amount: money(totalAmount),
          date: shortDate(attempt?.fechaPago || firstQuota.paymentDate || new Date()),
          property: propertyName(contract.lot, company?.propertyType),
          receiptNumber: attempt?.receiptNumber || firstQuota.receiptNumber,
          receiptUrl: attempt?._id ? publicLinkUrl('receipt-attempt', attempt._id, apiUrl) : firstQuota.receiptUrl,
          statementUrl,
        },
      });
    }

    // Send Consolidated Email
    if (client.email) {
      const subject = `Comprobante de Pago Consolidado - ${agency}`;
      const quotaRowsHtml = rows.map((row) => `
        <tr style="border-bottom: 1px solid #e2e8f0;">
          <td style="padding: 10px; font-weight: bold;">${row.label}</td>
          <td style="padding: 10px; text-align: right;">$${row.amount.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
          <td style="padding: 10px; text-align: center;">${row.receiptUrl ? `<a href="${row.receiptUrl}" style="color: #0284c7; text-decoration: none; font-weight: bold;">Ver Recibo</a>` : ''}</td>
        </tr>
      `).join('');

      const emailHtml = `
        <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; padding: 25px; border-radius: 10px;">
          <h2 style="color: #22c55e; text-align: center;">¡Pago Recibido Exitosamente!</h2>
          <p>Hola <strong>${client.name}</strong>,</p>
          <p>En <strong>${agency}</strong> aprobamos un pago para tu inmueble${inside ? ` ${inside}` : ''}. Este es el resumen de las cuotas que cubre:</p>
          
          <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 14px;">
            <thead>
              <tr style="background: #f8fafc; border-bottom: 2px solid #cbd5e1;">
                <th style="padding: 10px; text-align: left;">Cuota</th>
                <th style="padding: 10px; text-align: right;">Monto</th>
                <th style="padding: 10px; text-align: center;">Recibo</th>
              </tr>
            </thead>
            <tbody>
              ${quotaRowsHtml}
            </tbody>
            <tfoot>
              <tr style="font-weight: bold; border-top: 2px solid #cbd5e1; background: #f8fafc;">
                <td style="padding: 10px;">TOTAL PAGADO:</td>
                <td style="padding: 10px; text-align: right;">$${totalAmount.toLocaleString('es-CO', { maximumFractionDigits: 0 })}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>

          <div style="text-align: center; margin: 25px 0;">
            <a href="${statementUrl}" style="background: #2e7d32; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block; font-size: 14px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1);">
              VER ESTADO DE CUENTA COMPLETO
            </a>
          </div>

          <p style="font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 15px; margin-top: 25px;">
            Gracias por tu cumplimiento.<br>
            <strong>${agency}</strong>
          </p>
        </div>
      `;
      await sendEmail(client.email, subject, emailHtml);
    }

    return true;
  } catch (error) {
    console.error('Error sending consolidated payment notifications:', error);
    return false;
  }
};

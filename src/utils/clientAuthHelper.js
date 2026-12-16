import crypto from 'crypto';
import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';
import Company from '../models/Company.js';
import Contract from '../models/Contract.js';
import { sendEmail } from './notifications.js';
import { errorForLog } from './logPrivacy.js';
import { isTeamAccount, opensAnotherTenant } from './sharedAccount.js';
import { agencyName, inProject } from './agency.js';
import { quotaLabel, quotaState, QUOTA_STATE_LABELS } from '../services/statementSummary.service.js';
import { sendCompanyNotice, propertyName } from '../services/whatsappTemplates.service.js';

// «el lote 12 de la manzana B» from the buyer's latest contract in the project
const buyerProperty = async (client, companyId, company) => {
  const contract = await Contract.findOne({ client: client._id, companyId, status: { $ne: 'TERMINADO' } }).sort({ createdAt: -1 }).populate('lot');
  return propertyName(contract?.lot, company?.propertyType);
};

/**
 * Registers a portal user account for a client, generates a validation token,
 * and sends welcome notifications with access credentials.
 */
const PASSWORD_HINTS = {
  document: 'Tu contraseña inicial es tu número de documento. Al entrar te enviaremos un código a tu celular para confirmar que eres tú.',
  given: 'Usa la contraseña que te entregó tu asesor.',
  existing: 'Usa la contraseña con la que ya entras al portal.',
};

export const registerPortalUserForClient = async (client, tenantId, companyId, passwordInput = null, quotas = null, contract = null) => {
  try {
    // 1. Generate validation token for the client if they don't have one
    if (!client.validationToken) {
      client.validationToken = crypto.randomBytes(32).toString('hex');
      await client.save();
    }

    const company = await Company.findById(companyId);
    const agency = await agencyName(company, 'Inmobiliaria');
    const inside = inProject(company, agency);
    const project = inside ? ` ${inside}` : '';
    const companySlug = company?.slug || companyId.toString();
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3002';
    
    // Unique validation link
    const validationUrl = `${frontendUrl}/p/${companySlug}/validate-client?token=${client.validationToken}`;

    // 2. Check if a User membership for this client already exists
    const existingMembership = await User.findOne({
      tenantId,
      role: 'cliente',
      clientId: client._id,
    });

    if (existingMembership) {
      console.log(`[CLIENT_AUTH_HELPER] Client portal user already exists for client: ${client._id}`);
      return;
    }

    // 3. Create or find UserAccount
    let account = null;
    let generatedPin = null;
    // How the buyer signs in the first time, for the welcome message
    let passwordSource = 'existing';

    if (client.idNumber) {
      account = await UserAccount.findOne({ documentoIdentidad: client.idNumber });
    }
    if (!account && client.email) {
      account = await UserAccount.findOne({ email: client.email });
    }

    if (!account) {
      // Use document (idNumber) as default password if no passwordInput is provided, otherwise generate random PIN
      const defaultPassword = passwordInput || client.idNumber || Math.floor(100000 + Math.random() * 900000).toString();
      if (!passwordInput && !client.idNumber) {
        generatedPin = defaultPassword;
      }
      passwordSource = passwordInput ? 'given' : client.idNumber ? 'document' : 'pin';
      
      const emailValue = client.email || `${client.idNumber || Math.floor(100000 + Math.random() * 900000)}@portal.com`;

      account = await UserAccount.create({
        email: emailValue,
        passwordHash: defaultPassword,
        fullName: client.name,
        documentoIdentidad: client.idNumber,
      });
      console.log(`[CLIENT_AUTH_HELPER] Created UserAccount: ${account._id}`);
    } else {
      console.log(`[CLIENT_AUTH_HELPER] Found existing UserAccount: ${account._id}`);
      // The document signs in too: it is only added to an account that opens nothing else
      if (!account.documentoIdentidad && client.idNumber
        && !(await isTeamAccount(account)) && !(await opensAnotherTenant(account._id, tenantId))) {
        account.documentoIdentidad = client.idNumber;
        await account.save({ validateBeforeSave: false });
      }
    }

    // 4. Create User membership
    if (account) {
      await User.create({
        accountId: account._id,
        tenantId,
        role: 'cliente',
        clientId: client._id,
      });
      console.log(`[CLIENT_AUTH_HELPER] Created User membership (role: cliente) linking account: ${account._id} to client: ${client._id}`);
    }

    // 5. Send Welcome & Validation Notifications
    const finalPin = passwordInput || generatedPin;
    
    // Generate payment plan table if quotas are provided
    let planHtml = '';
    if (quotas && quotas.length > 0) {
      const sortedQuotas = [...quotas].sort((a, b) => {
        if (a.number === 0) return -1;
        if (b.number === 0) return 1;
        if (a.type !== b.type) {
          return a.type === 'inicial' ? -1 : 1;
        }
        return a.number - b.number;
      });

      const rows = sortedQuotas.map((q) => {
        const typeStr = quotaLabel(q);
        const formattedDueDate = q.dueDate
          ? new Date(q.dueDate).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', year: 'numeric' })
          : 'N/A';
        const formattedValue = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', minimumFractionDigits: 0 }).format(q.value);
        return `
          <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 13px;">${typeStr}</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 13px;">${formattedDueDate}</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: bold; text-align: right;">${formattedValue}</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 13px; text-align: center;">${QUOTA_STATE_LABELS[quotaState(q)]}</td>
          </tr>
        `;
      }).join('');

      planHtml = `
        <div style="margin: 25px 0; border-top: 1px solid #e2e8f0; padding-top: 20px;">
          <h4 style="margin: 0 0 10px 0; color: #0f172a;">Resumen de tu Plan de Pagos:</h4>
          <table style="width: 100%; border-collapse: collapse; text-align: left;">
            <thead>
              <tr style="background: #f8fafc; border-bottom: 2px solid #e2e8f0;">
                <th style="padding: 8px; font-size: 12px; color: #64748b;">Concepto</th>
                <th style="padding: 8px; font-size: 12px; color: #64748b;">Vencimiento</th>
                <th style="padding: 8px; font-size: 12px; color: #64748b; text-align: right;">Valor</th>
                <th style="padding: 8px; font-size: 12px; color: #64748b; text-align: center;">Estado</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
            </tbody>
          </table>
        </div>
      `;
    }

    // Email Notification
    if (client.email) {
      const subject = `Te damos la bienvenida${project} - ${agency}`;
      const emailHtml = `
        <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; padding: 25px; border-radius: 10px;">
          <h2 style="color: #0284c7; text-align: center;">¡Te damos la bienvenida al comienzo de tus sueños${project}!</h2>
          <p>Hola <strong>${client.name}</strong>,</p>
          <p>En <strong>${agency}</strong> nos alegra acompañarte en esta nueva etapa. Ya puedes entrar a tu portal para ver tu plan de pagos, tus recibos y tu estado de cuenta.</p>
          
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; padding: 15px; border-radius: 8px; margin: 20px 0;">
            <h4 style="margin: 0 0 10px 0; color: #0f172a;">Tus Datos de Acceso al Portal:</h4>
            <p style="margin: 5px 0;"><strong>Usuario:</strong> ${client.email}</p>
            ${generatedPin ? `<p style="margin: 5px 0;"><strong>PIN / Contraseña Temporal:</strong> <span style="font-family: monospace; font-size: 16px; font-weight: bold; background: #e2e8f0; padding: 2px 6px; rounded: 4px;">${generatedPin}</span></p>` : `<p style="margin: 5px 0; font-size: 12px; color: #64748b;">${PASSWORD_HINTS[passwordSource] || ''}</p>`}
          </div>

          <p style="font-weight: bold; color: #0f172a; margin-top: 25px;">IMPORTANTE: Validación de tus Datos de Contacto</p>
          <p>Para asegurar que recibas tus estados de cuenta, recordatorios y comprobantes de pago sin inconvenientes, por favor verifica y valida tus datos haciendo clic en el siguiente botón:</p>
          
          <div style="text-align: center; margin: 25px 0;">
            <a href="${validationUrl}" style="background: #22c55e; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block; font-size: 14px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1);">
              VALIDAR MIS DATOS
            </a>
          </div>

          <p style="font-size: 13px; color: #64748b;">
            O copia y pega esta dirección en tu navegador:<br>
            <a href="${validationUrl}" style="color: #0284c7; word-break: break-all;">${validationUrl}</a>
          </p>

          <p style="font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 15px; margin-top: 25px;">
            Este mensaje fue enviado automáticamente. Por favor no respondas a esta dirección.<br>
            <strong>Operix Cobranza Inmobiliaria</strong>
          </p>
        </div>
      `;
      
      await sendEmail(client.email, subject, emailHtml);
    }

    // WhatsApp from the company's number: the welcome template never carries the password
    if (client.phone) {
      await sendCompanyNotice({
        company,
        to: client.phone,
        clientId: client._id,
        notice: 'bienvenida',
        values: { clientName: client.name, property: await buyerProperty(client, companyId, company), slug: companySlug },
      });
    }

  } catch (error) {
    console.error('[CLIENT_AUTH_HELPER] Error registering portal user for client:', errorForLog(error));
  }
};

/**
 * Sends a separate email containing the client's payment plan.
 */
// updateReason: why an already sent plan changed (e.g. the initial was paid or an otrosí); empty on the first plan
// Says whether the email left and whether the WhatsApp was queued: { sent, reason, whatsapp } (reason: 'no_email', 'no_quotas' or 'send_failed')
export const sendPaymentPlanEmail = async (client, quotas, contract, companyId, updateReason = '') => {
  if (!quotas || quotas.length === 0) return { sent: false, reason: 'no_quotas', whatsapp: false };

  // By WhatsApp too, with the PDF (operix_plan_pagos / operix_plan_actualizado), inside the contact hours
  let whatsapp = false;
  if (client.phone) {
    try {
      const company = await Company.findById(companyId);
      const { queuePaymentPlanNotice } = await import('../services/automaticNotices.service.js');
      whatsapp = Boolean(await queuePaymentPlanNotice({ company, client, contract, quotas, updateReason }));
    } catch (error) {
      console.error('[CLIENT_AUTH_HELPER] Error queuing the payment plan WhatsApp:', errorForLog(error));
    }
  }
  if (!client.email) return { sent: false, reason: 'no_email', whatsapp };

  try {
    const company = await Company.findById(companyId);
    const agency = await agencyName(company, 'Inmobiliaria');
    
    const sortedQuotas = [...quotas].sort((a, b) => {
      if (a.number === 0) return -1;
      if (b.number === 0) return 1;
      if (a.type !== b.type) {
        return a.type === 'inicial' ? -1 : 1;
      }
      return a.number - b.number;
    });

    const rows = sortedQuotas.map((q) => {
      const typeStr = quotaLabel(q);
      const formattedDueDate = q.dueDate
        ? new Date(q.dueDate).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', year: 'numeric' })
        : 'N/A';
      const formattedValue = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', minimumFractionDigits: 0 }).format(q.value);
      return `
        <tr>
          <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 13px;">${typeStr}</td>
          <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 13px;">${formattedDueDate}</td>
          <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: bold; text-align: right;">${formattedValue}</td>
          <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-size: 13px; text-align: center;">${QUOTA_STATE_LABELS[quotaState(q)]}</td>
        </tr>
      `;
    }).join('');

    let lotNumber = contract?.lot?.lotNumber;
    if (!lotNumber && contract?.lot) {
      const Lot = (await import('../models/Lot.js')).default;
      lotNumber = (await Lot.findById(contract.lot).select('lotNumber'))?.lotNumber;
    }
    const lotLabel = lotNumber ? ` - Lote ${lotNumber}` : '';
    const subject = updateReason
      ? `Tu plan de pagos se actualizó${lotLabel} - ${agency}`
      : `Tu Plan de Pagos${lotLabel} - ${agency}`;
    const intro = updateReason
      ? `Tu plan de pagos se actualizó: ${updateReason}. Este es el plan vigente; reemplaza al que recibiste antes:`
      : 'A continuación adjuntamos el detalle de tu plan de pagos acordado para la compra de tu inmueble:';
    const emailHtml = `
      <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; padding: 25px; border-radius: 10px;">
        <h2 style="color: #0284c7; text-align: center;">Tu Plan de Pagos - ${agency}</h2>
        <p>Hola <strong>${client.name}</strong>,</p>
        <p>${intro}</p>
        
        <div style="margin: 25px 0;">
          <table style="width: 100%; border-collapse: collapse; text-align: left;">
            <thead>
              <tr style="background: #f8fafc; border-bottom: 2px solid #e2e8f0;">
                <th style="padding: 8px; font-size: 12px; color: #64748b;">Concepto</th>
                <th style="padding: 8px; font-size: 12px; color: #64748b;">Vencimiento</th>
                <th style="padding: 8px; font-size: 12px; color: #64748b; text-align: right;">Valor</th>
                <th style="padding: 8px; font-size: 12px; color: #64748b; text-align: center;">Estado</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
            </tbody>
          </table>
        </div>

        <p style="font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 15px; margin-top: 25px;">
          Este mensaje fue enviado automáticamente. Por favor no respondas a esta dirección.<br>
          <strong>Operix Cobranza Inmobiliaria</strong>
        </p>
      </div>
    `;

    const result = await sendEmail(client.email, subject, emailHtml);
    if (result && result.success === false) return { sent: false, reason: 'send_failed', whatsapp };
    console.log(`[CLIENT_AUTH_HELPER] Payment plan email sent to client: ${client._id}`);
    return { sent: true, whatsapp };
  } catch (error) {
    console.error('[CLIENT_AUTH_HELPER] Error sending payment plan email:', errorForLog(error));
    return { sent: false, reason: 'send_failed', whatsapp };
  }
};

/**
 * Force regenerates a validation token and sends welcome validation message via email, SMS, and WhatsApp.
 */
export const resendWelcomeNotification = async (client, tenantId, companyId) => {
  try {
    // What happened on each channel (null: the buyer has no such contact), so the panel never says «sent» when it was not
    const outcome = { email: null, whatsapp: null };

    // Force generate new validation token
    client.validationToken = crypto.randomBytes(32).toString('hex');
    await client.save();

    const company = await Company.findById(companyId);
    const agency = await agencyName(company, 'Inmobiliaria');
    const companySlug = company?.slug || companyId.toString();
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3002';
    
    // Unique validation link
    const validationUrl = `${frontendUrl}/p/${companySlug}/validate-client?token=${client.validationToken}`;

    // Email Notification
    if (client.email) {
      const subject = `Verificación de Datos y Acceso al Portal - ${agency}`;
      const emailHtml = `
        <div style="font-family: Arial, sans-serif; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #eee; padding: 25px; border-radius: 10px;">
          <h2 style="color: #0284c7; text-align: center;">¡Acceso a tu Portal - ${agency}!</h2>
          <p>Hola <strong>${client.name}</strong>,</p>
          <p>Este es un recordatorio para validar tus datos de contacto y acceder a tu portal de cliente.</p>
          
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; padding: 15px; border-radius: 8px; margin: 20px 0;">
            <h4 style="margin: 0 0 10px 0; color: #0f172a;">Tus Datos de Acceso al Portal:</h4>
            <p style="margin: 5px 0;"><strong>Usuario:</strong> ${client.email}</p>
            <p style="margin: 5px 0; font-size: 12px; color: #64748b;">(Usa tu contraseña o PIN temporal para ingresar)</p>
          </div>

          <p style="font-weight: bold; color: #0f172a; margin-top: 25px;">IMPORTANTE: Validación de tus Datos de Contacto</p>
          <p>Para asegurar que recibas tus estados de cuenta, recordatorios y comprobantes de pago sin inconvenientes, por favor verifica y valida tus datos haciendo clic en el siguiente botón:</p>
          
          <div style="text-align: center; margin: 25px 0;">
            <a href="${validationUrl}" style="background: #22c55e; color: white; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block; font-size: 14px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1);">
              VALIDAR MIS DATOS
            </a>
          </div>

          <p style="font-size: 13px; color: #64748b;">
            O copia y pega esta dirección en tu navegador:<br>
            <a href="${validationUrl}" style="color: #0284c7; word-break: break-all;">${validationUrl}</a>
          </p>

          <p style="font-size: 12px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 15px; margin-top: 25px;">
            Este mensaje fue enviado automáticamente. Por favor no respondas a esta dirección.<br>
            <strong>Operix Cobranza Inmobiliaria</strong>
          </p>
        </div>
      `;
      
      outcome.email = await sendEmail(client.email, subject, emailHtml);
      console.log(`[CLIENT_AUTH_HELPER] Resent welcome validation email to client: ${client._id}`);
    }

    // WhatsApp from the company's number
    if (client.phone) {
      outcome.whatsapp = await sendCompanyNotice({
        company,
        to: client.phone,
        clientId: client._id,
        notice: 'validar_datos',
        manual: true,
        values: { clientName: client.name, property: await buyerProperty(client, companyId, company), validationUrl },
      });
    }
    return outcome;
  } catch (error) {
    console.error('[CLIENT_AUTH_HELPER] Error in resendWelcomeNotification:', errorForLog(error));
    throw error;
  }
};

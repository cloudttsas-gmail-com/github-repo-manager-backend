import VerificationToken from '../models/VerificationToken.js';
import Client from '../models/Client.js';
import Company from '../models/Company.js';
import Contract from '../models/Contract.js';
import Quota from '../models/Quota.js';
import crypto from 'crypto';
import AppError from './AppError.js';
import { sendEmail } from './notifications.js';
import { sendCompanyNotice } from '../services/whatsappTemplates.service.js';

const OTP_WINDOW_MS = 10 * 60 * 1000;
const MAX_OTPS_PER_WINDOW = 3;
const MAX_OTP_ATTEMPTS = 5;

export const newOTPToken = () => crypto.randomBytes(32).toString('hex');

/** Codes sent with the same `token` are one request: any of them answers it (a sign-in with several phones) */
export const sendOTPCode = async (tenantId, companyId, clientId, type, destination, agency, purpose = 'payment', token = newOTPToken()) => {
  // Anyone who knows an id number can ask for a code, so cap how many reach the same client.
  // A code that could not be sent never reached them and does not count.
  const recent = await VerificationToken.countDocuments({
    clientId,
    sendFailed: { $ne: true },
    createdAt: { $gt: new Date(Date.now() - OTP_WINDOW_MS) },
  });
  if (recent >= MAX_OTPS_PER_WINDOW) {
    throw new AppError('Ya enviamos varios códigos. Espera unos minutos antes de pedir otro.', 429);
  }

  // Generate 6-digit code
  const code = crypto.randomInt(100000, 1000000).toString();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 mins validity

  const verification = await VerificationToken.create({
    tenantId,
    companyId,
    clientId,
    token,
    code,
    type,
    destination,
    purpose,
    expiresAt,
  });

  const EMAIL_ACTIONS = {
    login: 'entrar a tu portal de cliente',
    statement: 'consultar tu estado de cuenta',
    payment: 'reportar el pago de tu inmueble',
    password_reset: 'cambiar la contraseña de tu portal de cliente',
    contact_change: 'cambiar tu celular o tu correo',
  };
  const emailAction = EMAIL_ACTIONS[purpose] || EMAIL_ACTIONS.payment;

  let result;
  if (type === 'email') {
    const subject = `Código de verificación de seguridad - ${agency}`;
    const emailHtml = `
      <div style="font-family: Arial, sans-serif; color: #333; max-width: 500px; margin: 0 auto; border: 1px solid #eee; padding: 20px; border-radius: 8px;">
        <h3 style="color: #0284c7; text-align: center;">Código de Seguridad</h3>
        <p>Hola,</p>
        <p>Pediste un código para ${emailAction}. Usa este código de verificación:</p>
        <div style="text-align: center; margin: 25px 0;">
          <span style="font-family: monospace; font-size: 28px; font-weight: bold; background: #f1f5f9; padding: 10px 20px; border-radius: 6px; letter-spacing: 4px; border: 1px solid #cbd5e1;">${code}</span>
        </div>
        <p style="font-size: 13px; color: #64748b; text-align: center;">Este código es válido por 15 minutos. No compartas este código con nadie.</p>
      </div>
    `;
    result = await sendEmail(destination, subject, emailHtml);
  } else if (type === 'phone') {
    // From the company's own number, with its approved authentication template
    const company = await Company.findById(companyId);
    result = await sendCompanyNotice({ company, to: destination, notice: 'codigo', values: { code } });
  }

  // The providers log failures and return { success: false } instead of throwing
  if (result && result.success === false) {
    verification.isUsed = true;
    verification.sendFailed = true;
    await verification.save();
    // Say why when the project has no WhatsApp number, so the buyer picks the email instead
    if (type === 'phone' && result.provider === 'none') {
      throw new AppError('No pudimos enviar el código por WhatsApp porque el proyecto no tiene un número de WhatsApp conectado. Elige el correo electrónico.', 502);
    }
    throw new AppError('No pudimos enviar el código. Intenta de nuevo o elige otro medio de envío.', 502);
  }

  return token;
};

const codesMatch = (expected, received) => {
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(received));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * Whether the code typed is the one sent, spending one of its five attempts. The attempt is counted
 * before comparing, so many that arrive together never get more than five; the last wrong one burns it.
 */
export const tryOTPCode = async (verificationId, otpCode) => {
  const verification = await VerificationToken.findOneAndUpdate(
    { _id: verificationId, isUsed: false, attempts: { $lt: MAX_OTP_ATTEMPTS } },
    { $inc: { attempts: 1 } },
    { new: true },
  );
  if (!verification) return false;
  if (codesMatch(verification.code, otpCode)) {
    // The right one does not count: the same code may be checked again while it is not spent
    await VerificationToken.updateOne({ _id: verificationId }, { $inc: { attempts: -1 } });
    return true;
  }
  if (verification.attempts >= MAX_OTP_ATTEMPTS) await VerificationToken.updateOne({ _id: verificationId }, { isUsed: true });
  return false;
};

/**
 * Verify a buyer's code and spend it, with the others of the same request. `where` says what it must
 * have been asked for (purpose) and, when the caller already knows the buyer, by whom (clientId).
 */
export const consumeOTPCode = async (otpToken, otpCode, where) => {
  if (typeof otpToken !== 'string' || !otpToken || !otpCode) {
    throw new AppError('Escribe el código de verificación', 400);
  }
  const sent = await VerificationToken.find({ ...where, token: otpToken, isUsed: false, expiresAt: { $gt: new Date() } });
  let verified = null;
  for (const verification of sent) {
    if (await tryOTPCode(verification._id, otpCode)) verified = verification;
  }
  // For one use, also when the same code arrives twice at once
  const spent = verified && await VerificationToken.updateOne({ _id: verified._id, isUsed: false }, { isUsed: true });
  if (!spent?.modifiedCount) throw new AppError('Código de verificación incorrecto o expirado', 400);
  await VerificationToken.updateMany({ token: otpToken }, { isUsed: true });
  return verified;
};

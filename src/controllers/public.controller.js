import { agencyName, receiptParties } from '../utils/agency.js';
import { isValidPublicLink, allowsUnsignedLink } from '../utils/publicLinks.js';
import Client from '../models/Client.js';
import Company from '../models/Company.js';
import Contract from '../models/Contract.js';
import Quota from '../models/Quota.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import AppError from '../utils/AppError.js';
import { uploadToR2 } from '../utils/storage.js';
import { generateReceiptStream } from '../utils/receipt.js';
import { getNextSequence } from '../models/Counter.js';
import { generateStatementStream } from '../utils/statement.js';
import { loadStatement, toStatementPdfData, lotLabel } from '../services/statementSummary.service.js';
import { parseBusinessDate } from '../utils/dates.js';
import { resolveBankChoice } from '../utils/bankAccounts.js';
import { parsePositiveAmount } from '../utils/math.js';
import { errorForLog } from '../utils/logPrivacy.js';
import { isSamePhone } from '../utils/sharedAccount.js';
import { clientOfValidationLink, closeValidationLink } from '../utils/validationLink.js';
import { documentLabel, documentSpellings, documentTypeOf, exactFirst } from '../utils/identityDocument.js';

/**
 * Generate a dynamic PDF receipt for a paid quota (Public endpoint)
 */
export const getReceiptPDF = async (req, res, next) => {
  try {
    // Prevent browser caching so the most recent receipt is always generated fresh
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    let { quotaId, attemptId } = req.params;
    if (quotaId) quotaId = quotaId.replace(/[^a-fA-F0-9]/g, '');
    if (attemptId) attemptId = attemptId.replace(/[^a-fA-F0-9]/g, '');

    const { receiptNumber, attemptId: queryAttemptId, s: signature } = req.query;
    const effectiveAttemptId = attemptId || (queryAttemptId ? queryAttemptId.replace(/[^a-fA-F0-9]/g, '') : null);

    const signedOk = effectiveAttemptId
      ? isValidPublicLink('receipt-attempt', effectiveAttemptId, signature)
      : isValidPublicLink('receipt', quotaId, signature);
    if (!signedOk && !allowsUnsignedLink(signature)) {
      return next(new AppError('Enlace no válido. Pide a tu inmobiliaria que te reenvíe el recibo.', 403));
    }

    let attempt = null;
    let quota = null;

    // 1. Direct search by PaymentAttempt ID if specified
    if (effectiveAttemptId) {
      attempt = await PaymentAttempt.findOne({ _id: effectiveAttemptId, status: 'APROBADO' });
    }

    // 2. If quotaId is provided, retrieve quota
    if (quotaId) {
      quota = await Quota.findById(quotaId)
        .populate({
          path: 'contract',
          populate: [
            { path: 'client' },
            { path: 'lot' },
          ],
        });
    }

    // 3. Search attempt by specific receiptNumber if provided in query or on the quota
    const targetReceiptNumber = receiptNumber ? Number(receiptNumber) : (quota?.receiptNumber || null);

    // Receipt numbers restart at 1 in every company, so the search never leaves the
    // quota's own contract: the number in the link is not signed
    if (!attempt && targetReceiptNumber && quota) {
      attempt = await PaymentAttempt.findOne({
        'quotas.quotaId': quota._id,
        receiptNumber: targetReceiptNumber,
        status: 'APROBADO',
      });
      if (!attempt) {
        // A quota reached by the cascade of an older approval carries the payment's
        // number without being listed in it
        attempt = await PaymentAttempt.findOne({
          companyId: quota.companyId,
          contractId: quota.contract?._id || quota.contract,
          receiptNumber: targetReceiptNumber,
          status: 'APROBADO',
        });
      }
    }

    // 4. Fallback: Search attempt matching this quotaId (most recent approved attempt)
    if (!attempt && quota) {
      attempt = await PaymentAttempt.findOne({
        'quotas.quotaId': quota._id,
        status: 'APROBADO',
      }).sort({ createdAt: -1 });
    }

    if (attempt) {
      // If a matching payment attempt is found, generate the consolidated receipt for the entire transaction!
      const quotaIds = attempt.quotas.map(q => q.quotaId);
      const quotas = await Quota.find({ _id: { $in: quotaIds } })
        .populate({
          path: 'contract',
          populate: [
            { path: 'client' },
            { path: 'lot' },
          ],
        })
        .sort({ type: 1, number: 1 });

      if (quotas.length > 0) {
        const firstQuota = quotas[0];
        const company = await Company.findById(firstQuota.companyId);
        

        if (!attempt.receiptNumber) {
          attempt.receiptNumber = await getNextSequence(firstQuota.companyId, firstQuota.tenantId, 'RECEIPT');
          await attempt.save();
          await Quota.updateMany({ _id: { $in: quotaIds } }, { $set: { receiptNumber: attempt.receiptNumber } });
        }

        const quotaNumbers = quotas.map(q => {
          const isSeparation = q.number === 0 || q.number === '0';
          return isSeparation ? 'SEPARACIÓN' : `${q.number}`;
        }).join(', ');

        const breakdownLines = quotas.map(q => {
          const isSeparation = q.number === 0 || q.number === '0';
          const quotaName = isSeparation ? 'Separación' : `Cuota #${q.number}`;
          const quotaType = q.type === 'inicial' ? 'Inicial' : 'Ordinaria';
          const appliedAmount = attempt.quotas.find(entry => entry.quotaId.toString() === q._id.toString())?.amount || q.amountPaid || q.value;
          return `${quotaName} (${quotaType}): $${Number(appliedAmount).toLocaleString('es-CO')}`;
        }).join(' | ');

        const combinedObservations = `Distribución de pago: [ ${breakdownLines} ]. ${attempt.observations || ''}`;

        const receiptData = {
          receiptNumber: attempt.receiptNumber,
          quotaNumber: quotaNumbers,
          amount: attempt.amount,
          lateInterestPaid: attempt.lateInterestPaid || 0,
          date: attempt.fechaPago || attempt.createdAt,
          clientName: firstQuota.contract.client.name,
          clientId: documentLabel(firstQuota.contract.client),
          clientPhone: firstQuota.contract.client.phone || '',
          clientAddress: firstQuota.contract.client.address || '',
          clientCity: firstQuota.contract.client.expeditionPlace || '',
          ...(await receiptParties(company, firstQuota.contract.lot, lotLabel)),
          paymentBank: attempt.banco,
          observations: combinedObservations,
          paymentCapture: attempt.comprobante,
        };

        return await generateReceiptStream(receiptData, res);
      }
    }

    // Fallback to legacy single quota receipt if no PaymentAttempt is found
    if (!quota && quotaId) {
      quota = await Quota.findById(quotaId)
        .populate({
          path: 'contract',
          populate: [
            { path: 'client' },
            { path: 'lot' },
          ],
        });
    }

    if (!quota) {
      return next(new AppError('Cuota no encontrada', 404));
    }

    if (quota.status !== 'pagado' && (!quota.amountPaid || quota.amountPaid === 0)) {
      return next(new AppError('El recibo solo está disponible para cuotas con pagos o abonos registrados', 400));
    }

    if (!quota.receiptNumber) {
      quota.receiptNumber = await getNextSequence(quota.companyId, quota.tenantId, 'RECEIPT');
      await quota.save();
    }

    const company = await Company.findById(quota.companyId);
    

    const receiptData = {
      receiptNumber: quota.receiptNumber,
      quotaNumber: quota.number,
      amount: quota.amountPaid || quota.value,
      date: quota.paymentDate || quota.updatedAt,
      clientName: quota.contract.client.name,
      clientId: documentLabel(quota.contract.client),
      clientPhone: quota.contract.client.phone || '',
      clientAddress: quota.contract.client.address || '',
      clientCity: quota.contract.client.expeditionPlace || '',
      ...(await receiptParties(company, quota.contract.lot, lotLabel)),
      paymentBank: quota.paymentBank,
      observations: quota.paymentObservations,
      paymentCapture: quota.paymentCapture,
    };

    await generateReceiptStream(receiptData, res);
  } catch (error) {
    next(error);
  }
};

/**
 * Generate a dynamic PDF account statement for a contract (Public endpoint)
 */
export const getStatementPDF = async (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    if (!isValidPublicLink('statement', req.params.contractId, req.query.s) && !allowsUnsignedLink(req.query.s)) {
      return next(new AppError('Enlace no válido. Pide a tu inmobiliaria que te reenvíe el estado de cuenta.', 403));
    }

    const contractId = req.params.contractId.replace(/[^a-fA-F0-9]/g, '');
    const loaded = contractId.length === 24 ? await loadStatement({ _id: contractId }) : null;
    if (!loaded) {
      return next(new AppError('Contrato no encontrado', 404));
    }

    const statementData = await toStatementPdfData(loaded);

    await generateStatementStream(statementData, res);
  } catch (error) {
    next(error);
  }
};

/**
 * First step of the public payment flow: tells where the code can be sent.
 * Only masked contact data is returned; contracts and quotas need a verified code.
 */
export const getClientInfo = async (req, res, next) => {
  try {
    const { companySlug, idNumber } = req.params;

    const company = await Company.findOne({ slug: companySlug });
    if (!company) {
      return next(new AppError('Proyecto no encontrado', 404));
    }

    const client = exactFirst(await Client.find({
      idNumber: { $in: documentSpellings(idNumber) },
      companyId: company._id,
    }).select('idNumber email phone'), idNumber);

    if (!client) {
      return next(new AppError('Cliente no encontrado en este proyecto', 404));
    }

    const maskEmail = (email) => {
      if (!email || !email.includes('@')) return '';
      const [local, domain] = email.split('@');
      return local.length > 2
        ? `${local[0]}${'*'.repeat(local.length - 2)}${local[local.length - 1]}@${domain}`
        : `${local[0]}*@${domain}`;
    };

    const maskPhone = (phone) => {
      if (!phone) return '';
      const phStr = phone.toString();
      return phStr.length > 4
        ? '*'.repeat(phStr.length - 4) + phStr.slice(-4)
        : phStr;
    };

    res.json({
      success: true,
      data: {
        client: {
          email: maskEmail(client.email),
          phone: maskPhone(client.phone),
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Report a payment for a specific quota (Client Flow)
 */
export const reportPayment = async (req, res, next) => {
  try {
    const { quotaId, amount, bank, bankAccountId, observations, paymentDate, fechaPago, paymentMethod, phone, email, otpToken, paymentType } = req.body;
    
    if (bank === 'Cruce de cuentas' || paymentMethod === 'Cruce de cuentas') {
      return next(new AppError('No tienes permiso para reportar pagos con cruce de cuentas', 403));
    }
    const file = req.file;

    if (!file) {
      return next(new AppError('El comprobante de pago es obligatorio', 400));
    }

    console.log('[LOG][PUBLIC_REPORT_PAYMENT] Petición recibida:', {
      quotaId,
      paymentMethod,
      hasFile: !!file
    });

    if (!quotaId) {
      console.warn('[LOG][PUBLIC_REPORT_PAYMENT] Error: ID de cuota ausente');
      return next(new AppError('El ID de la cuota es requerido', 400));
    }

    // OTP Token verification
    if (!otpToken) {
      return next(new AppError('Verificación de identidad requerida (token no proporcionado)', 401));
    }

    const VerificationToken = (await import('../models/VerificationToken.js')).default;
    const verifiedSession = await VerificationToken.findOne({
      token: String(otpToken),
      isUsed: false,
      verifiedAt: { $ne: null },
      expiresAt: { $gt: new Date() }
    });

    if (!verifiedSession) {
      return next(new AppError('Sesión o token de verificación expirado, inválido o ya utilizado', 401));
    }

    const quota = await Quota.findById(quotaId);
    if (!quota) {
      console.warn('[LOG][PUBLIC_REPORT_PAYMENT] Error: Cuota no encontrada con ID:', quotaId);
      return next(new AppError('Cuota no encontrada', 404));
    }

    // Verify client matches this quota contract client
    const contract = await Contract.findById(quota.contract);
    if (!contract || contract.client.toString() !== verifiedSession.clientId.toString()) {
      return next(new AppError('La cuota a reportar no pertenece al cliente verificado', 403));
    }
    if (contract.status === 'TERMINADO' || quota.status === 'anulada') {
      return next(new AppError('Este contrato está terminado: ya no recibe pagos. Si tienes dudas, escríbele a la inmobiliaria.', 400));
    }

    let captureUrl = null;
    if (file) {
      captureUrl = await uploadToR2(file, 'payments');
    }

    const targetDate = parseBusinessDate(paymentDate || fechaPago);

    // A negative, zero or non-numeric amount used to be taken as the full quota value
    const paymentAmount = parsePositiveAmount(amount);
    if (paymentAmount === null) {
      return next(new AppError('Indica el monto que pagaste, mayor a 0', 400));
    }

    // Tipo de pago seleccionado por el cliente: TOTAL / MINIMO / OTRO (o PARCIAL si no llega)
    const VALID_PAYMENT_TYPES = ['TOTAL', 'MINIMO', 'OTRO'];
    const normalizedPaymentType = VALID_PAYMENT_TYPES.includes(String(paymentType || '').toUpperCase())
      ? String(paymentType).toUpperCase()
      : (paymentAmount >= (quota.value - (quota.amountPaid || 0)) ? 'TOTAL' : 'PARCIAL');

    const bankChoice = await resolveBankChoice(quota.companyId, { bankAccountId, bank });

    // The verified code is single use: claim it atomically, so two submissions
    // sent at the same time (a double click) cannot both create a payment
    const claimed = await VerificationToken.findOneAndUpdate(
      { _id: verifiedSession._id, isUsed: false },
      { $set: { isUsed: true } },
    );
    if (!claimed) {
      return next(new AppError('Este código ya se usó para reportar un pago. Pide uno nuevo si quieres reportar otro.', 409));
    }

    // The phone and email typed on the public link do not replace the buyer's data (anyone with
    // the code could change them): they go with the payment for the team to review
    const reportedContact = [];
    const contactClient = await Client.findById(contract.client).select('phone email');
    const cleanPhone = String(phone || '').trim();
    const cleanEmail = String(email || '').trim();
    if (cleanPhone && cleanPhone !== String(contactClient?.phone || '')) reportedContact.push(`celular ${cleanPhone}`);
    if (cleanEmail && cleanEmail.toLowerCase() !== String(contactClient?.email || '').toLowerCase()) reportedContact.push(`correo ${cleanEmail}`);
    const contactNote = reportedContact.length ? `Datos de contacto indicados en el pago: ${reportedContact.join(', ')}.` : '';
    const paymentObservations = [String(observations || '').trim(), contactNote].filter(Boolean).join('\n');

    const attempt = await PaymentAttempt.create({
      tenantId: quota.tenantId,
      companyId: quota.companyId,
      contractId: quota.contract,
      clientId: verifiedSession.clientId,
      quotas: [{
        quotaId: quota._id,
        amount: paymentAmount
      }],
      amount: paymentAmount,
      paymentType: normalizedPaymentType,
      quotaValue: quota.value,
      ...bankChoice,
      paymentMethod,
      fechaPago: targetDate,
      comprobante: captureUrl || undefined,
      observations: paymentObservations,
      status: 'PENDIENTE',
      appliedToQuotas: false,
    }).catch(async (createError) => {
      await VerificationToken.updateOne({ _id: verifiedSession._id }, { $set: { isUsed: false } });
      throw createError;
    });
    console.log('[LOG][PUBLIC_REPORT_PAYMENT] Intento de pago creado exitosamente con ID:', attempt._id);

    res.json({
      success: true,
      message: 'Pago reportado exitosamente. Pendiente de aprobación.',
    });
  } catch (error) {
    console.error('[LOG][PUBLIC_REPORT_PAYMENT] Error crítico:', errorForLog(error));
    next(error);
  }
};

/**
 * Get active company bank accounts with QR codes (Public endpoint)
 */
export const getCompanyAccountsPublic = async (req, res, next) => {
  try {
    const { companySlug } = req.params;

    const company = await Company.findOne({ slug: companySlug }).select('name logo projectLogo nit address phone bankAccounts');
    if (!company) {
      return next(new AppError('Proyecto no encontrado', 404));
    }

    res.json({
      success: true,
      data: {
        name: company.name,
        // It goes next to the project's name; the inmobiliaria's only while the project has none (as in the contracts)
        logo: company.projectLogo || company.logo || '',
        nit: company.nit || '',
        address: company.address || '',
        phone: company.phone || '',
        // What a buyer needs to pay; the Siigo accounting account stays internal
        bankAccounts: (company.bankAccounts || [])
          .filter((acc) => acc.isActive)
          .map(({ _id, banco, tipoCuenta, numeroCuenta, titular, qrCode, isActive }) => ({ _id, banco, tipoCuenta, numeroCuenta, titular, qrCode, isActive })),
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Send OTP Code to client for secure payments page
 */
export const sendOTPCodePublic = async (req, res, next) => {
  try {
    const { companySlug } = req.params;
    const { idNumber, type } = req.body; // type: 'email' | 'phone'
    // The statement page asks for its own code; anything else keeps the payment wording
    const purpose = req.body.purpose === 'statement' ? 'statement' : 'payment';

    if (!idNumber || !type) {
      return next(new AppError('El documento y el tipo de envío (email/phone) son requeridos', 400));
    }

    const company = await Company.findOne({ slug: companySlug });
    if (!company) {
      return next(new AppError('Proyecto no encontrado', 404));
    }

    const client = exactFirst(await Client.find({ idNumber: { $in: documentSpellings(idNumber) }, companyId: company._id }), idNumber);
    if (!client) {
      return next(new AppError('Cliente no encontrado en este proyecto', 404));
    }

    let destination = '';
    if (type === 'email') {
      if (!client.email) {
        return next(new AppError('El cliente no tiene un correo electrónico registrado', 400));
      }
      destination = client.email;
    } else if (type === 'phone') {
      if (!client.phone) {
        return next(new AppError('El cliente no tiene un teléfono registrado', 400));
      }
      destination = client.phone;
    } else {
      return next(new AppError('Tipo de envío no válido', 400));
    }

    const { sendOTPCode } = await import('../utils/otpHelper.js');
    const token = await sendOTPCode(client.tenantId, company._id, client._id, type, destination, await agencyName(company), purpose);

    res.json({
      success: true,
      message: `Código de verificación enviado exitosamente a tu ${type === 'email' ? 'correo' : 'celular'}.`,
      data: { token }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Verify OTP Code and return client's contracts and details securely
 */
export const verifyOTPCodePublic = async (req, res, next) => {
  try {
    const { companySlug } = req.params;
    const { token, code } = req.body;

    if (!token || !code) {
      return next(new AppError('Token de sesión y código OTP son requeridos', 400));
    }

    const company = await Company.findOne({ slug: companySlug });
    if (!company) {
      return next(new AppError('Proyecto no encontrado', 404));
    }

    const VerificationToken = (await import('../models/VerificationToken.js')).default;
    const verification = await VerificationToken.findOne({
      token: String(token),
      companyId: company._id,
      // What sendOTPCodePublic asks them for: a code for another thing does not open the contracts
      purpose: { $in: ['payment', 'statement'] },
      isUsed: false,
      expiresAt: { $gt: new Date() }
    });

    if (!verification) {
      return next(new AppError('Código incorrecto, expirado o ya utilizado', 400));
    }

    const { tryOTPCode } = await import('../utils/otpHelper.js');
    if (!(await tryOTPCode(verification._id, code))) {
      return next(new AppError('Código incorrecto, expirado o ya utilizado', 400));
    }

    if (!verification.verifiedAt) {
      verification.verifiedAt = new Date();
      await verification.save();
    }

    // Load client info since they verified their identity
    const client = await Client.findById(verification.clientId);
    if (!client) {
      return next(new AppError('Cliente no encontrado', 404));
    }

    // Only contracts in force take payments: a terminated one is left out
    const contracts = await Contract.find({
      client: client._id,
      companyId: company._id,
      status: { $ne: 'TERMINADO' },
    }).populate('lot').lean();

    const contractIds = contracts.map(c => c._id);
    const allQuotas = await Quota.find({ contract: { $in: contractIds } })
      .sort({ type: 1, number: 1 })
      .lean();

    const contractsWithQuotas = contracts.map((contract) => {
      const contractQuotas = allQuotas.filter(q => q.contract.toString() === contract._id.toString());
      
      return {
        ...contract,
        quotas: contractQuotas.map((q) => ({
          _id: q._id,
          number: q.number,
          type: q.type,
          value: q.value,
          // What is still owed: a quota with a partial payment owes less than its value
          pending: Math.max(0, (q.value || 0) - (q.amountPaid || 0)),
          dueDate: q.dueDate,
          status: q.status,
        })),
      };
    });

    res.json({
      success: true,
      message: 'Código verificado correctamente',
      data: {
        otpToken: token, // This will be sent back during reportPayment
        client: {
          name: client.name,
          documentType: documentTypeOf(client),
          idNumber: client.idNumber,
          phone: client.phone,
          email: client.email,
        },
        contracts: contractsWithQuotas
      }
    });
  } catch (error) {
    next(error);
  }
};

/** The buyer of a link to confirm the contact data, in the company of the page */
const openValidationLink = async (companySlug, token) => {
  const company = await Company.findOne({ slug: companySlug });
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  const client = await clientOfValidationLink(token, company._id);
  if (!client) throw new AppError('Este enlace ya no es válido o venció.', 404);
  return { company, client };
};

/**
 * Retrieve client details by verification token (Client Validation Flow)
 */
export const getClientByValidationToken = async (req, res, next) => {
  try {
    const { client } = await openValidationLink(req.params.companySlug, req.params.token);

    res.json({
      success: true,
      data: {
        name: client.name,
        documentType: documentTypeOf(client),
        idNumber: client.idNumber,
        email: client.email || '',
        phone: client.phone || '',
        isEmailVerified: client.isEmailVerified || false,
        isPhoneVerified: client.isPhoneVerified || false,
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/public/:companySlug/client-validation/code  { token, channel: 'phone' | 'email' }
 * The link may reach someone else, so changing the phone or the email also takes a code sent to the
 * data already registered (contactChangeChannels). A buyer who no longer has it asks the company to
 * correct it.
 */
export const sendContactChangeCode = async (req, res, next) => {
  try {
    const { token, channel } = req.body;
    const { company, client } = await openValidationLink(req.params.companySlug, token);
    if (!['phone', 'email'].includes(channel)) {
      return next(new AppError('Elige si quieres el código por WhatsApp o por correo', 400));
    }
    const destination = client[channel];
    if (!destination) {
      return next(new AppError(`No tienes un ${channel === 'email' ? 'correo' : 'celular'} registrado. Elige el otro medio.`, 400));
    }
    const { sendOTPCode } = await import('../utils/otpHelper.js');
    const otpToken = await sendOTPCode(client.tenantId, company._id, client._id, channel, destination, await agencyName(company), 'contact_change');
    res.json({
      success: true,
      message: `Te enviamos un código al ${channel === 'email' ? 'correo' : 'WhatsApp'} que tenías registrado.`,
      data: { otpToken }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Where the code for a change may go. The phone opens the portal, so it only changes with a code sent to
 * the one before: the registered email may be of someone else, who then received this link too.
 */
const contactChangeChannels = (client, phoneChanged) => (phoneChanged ? ['phone'] : ['phone', 'email'])
  .filter((channel) => client[channel]);

/**
 * Confirm the contact data of the buyer. As it is, the link is enough; changing it takes a code
 * (sendContactChangeCode), and what changed stays unverified.
 */
export const confirmClientValidation = async (req, res, next) => {
  try {
    const { token, otpToken, code } = req.body;
    const { client } = await openValidationLink(req.params.companySlug, token);

    const email = String(req.body.email || '').trim();
    const phone = String(req.body.phone || '').trim();
    const emailChanged = email !== '' && email.toLowerCase() !== (client.email || '').toLowerCase();
    const phoneChanged = phone !== '' && !isSamePhone(phone, client.phone);
    const previousEmail = client.email;

    // Before the code, which is for one use
    if (emailChanged && !/^\S+@\S+\.\S+$/.test(email)) {
      return next(new AppError('Escribe un correo electrónico válido', 400));
    }
    if (phoneChanged && !/^\d{10,15}$/.test(phone.replace(/\D/g, ''))) {
      return next(new AppError('Escribe un número de celular válido', 400));
    }

    if (emailChanged || phoneChanged) {
      const channels = contactChangeChannels(client, phoneChanged);
      if (!otpToken || !code) {
        return next(new AppError(
          phoneChanged
            ? 'Para cambiar tu celular necesitas un código, que enviamos por WhatsApp al que tienes registrado. Si ya no lo usas, pide a tu inmobiliaria que lo corrija.'
            : 'Para cambiar tu correo necesitas un código, que enviamos al celular o al correo que tienes registrado. Si ya no usas ninguno, pide a tu inmobiliaria que lo corrija.',
          403,
          { codeRequired: true, channels },
        ));
      }
      const { consumeOTPCode } = await import('../utils/otpHelper.js');
      await consumeOTPCode(otpToken, code, { purpose: 'contact_change', clientId: client._id, type: { $in: channels } });
    }

    if (emailChanged) client.email = email;
    if (phoneChanged) client.phone = phone;
    client.isEmailVerified = !emailChanged;
    client.isPhoneVerified = !phoneChanged;

    closeValidationLink(client);
    await client.save();

    // The buyer signs in with the confirmed email, unless another account has it or they enter another company
    let signInEmailKept = false;
    if (emailChanged) {
      try {
        const { syncPortalAccount } = await import('../utils/portalAccount.js');
        signInEmailKept = (await syncPortalAccount(client, { previousEmail })).skipped.includes('email');
      } catch (syncError) {
        signInEmailKept = true;
        console.error('[CLIENT_VALIDATION] Could not update the portal account:', errorForLog(syncError));
      }
    }

    res.json({
      success: true,
      message: signInEmailKept
        ? 'Guardamos tus datos. Para entrar a tu portal usa tu documento o el correo de antes: el nuevo es solo para los avisos.'
        : 'Tus datos de contacto han sido validados e ingresados exitosamente.',
      data: {
        signInEmailKept,
        email: client.email,
        phone: client.phone,
        isEmailVerified: client.isEmailVerified,
        isPhoneVerified: client.isPhoneVerified
      }
    });
  } catch (error) {
    next(error);
  }
};

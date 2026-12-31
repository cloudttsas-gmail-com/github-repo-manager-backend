import mongoose from 'mongoose';
import XLSX from 'xlsx';
import bcrypt from 'bcryptjs';
import Client from '../models/Client.js';
import Lot from '../models/Lot.js';
import Contract from '../models/Contract.js';
import Quota from '../models/Quota.js';
import Company from '../models/Company.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import User from '../models/User.js';
import UserAccount from '../models/UserAccount.js';
import UserCompany from '../models/UserCompany.js';
import { stageLabel } from '../services/legalFollowUp.service.js';
import { pauseForImport } from '../services/importReview.service.js';
import { recordImportIssues } from '../services/importIssues.service.js';
import { saveImportSnapshot } from '../services/importSnapshot.service.js';
import { rememberProjectData } from '../services/importAnonymize.service.js';
import { syncModeOf } from '../services/importSyncDiff.service.js';
import { ISSUE_KINDS } from '../models/ImportIssue.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { answerOnce, runAlone } from '../utils/idempotency.js';
import { actorOf } from '../utils/actor.js';
import { IMPORTED_ADVISOR_ROLE, noAccessEmail, normalizeDocumentNumber, randomPassword } from '../utils/teamProfile.js';
import { importedDueDate } from '../utils/importedDueDate.js';
import { getSequenceBlock } from '../models/Counter.js';
import { publicLinkUrl } from '../utils/publicLinks.js';
import { buildUnitKey, buildNomenclature, missingIdentityFields, normalizePropertyType, stripFieldPrefix, identityFieldLabel } from '../utils/propertyIdentifier.js';
import { parseNumStringWithLocalization } from '../utils/math.js';
import { parseExcelDate, excelDateSerial, EXCEL_DATE_FORMAT } from '../utils/date.js';
import {
  buyerDocumentOf, getVal, getValMulti, hasColumn, isBlank, normalizeHeader, paidInRow, parseBehavior, parseIdentity, parsePazYSalvo, plain, yesNo, buildLotIndex, findLot, portfolioSheetName,
} from '../utils/portfolioSheet.js';
import {
  applyColumnUpdate, columnCatalog, parseColumnUpdateOptions, planColumnUpdate, planResponse,
} from '../services/columnUpdate.service.js';
import { errorForLog, stackForLog } from '../utils/logPrivacy.js';
import { spreadOverpayments } from '../services/importOverpayment.service.js';
import { cleanDocumentNumber, documentTypeName } from '../utils/identityDocument.js';

const quotaSlot = (q) => `${q.contract}|${q.type}|${q.number}`;

/**
 * Gives every imported paid quota its receipt number. A quota that already had one (the same
 * contract, type and number, from an earlier import or payment) keeps it; the rest take a block of
 * new consecutive numbers. Runs before the old quotas are deleted.
 */
async function assignImportReceipts(importedPayments, contractIds, { tenantId, companyId }) {
  if (importedPayments.length === 0) return;
  const previous = await Quota.find({ contract: { $in: contractIds }, receiptNumber: { $gt: 0 } })
    .select('contract type number receiptNumber').lean();
  const previousReceipts = new Map(previous.map((q) => [quotaSlot(q), q.receiptNumber]));

  const missing = importedPayments.filter(({ quota }) => {
    const kept = previousReceipts.get(quotaSlot(quota));
    if (kept) quota.receiptNumber = kept;
    return !kept;
  });
  if (missing.length > 0) {
    const first = await getSequenceBlock(companyId, tenantId, 'RECEIPT', missing.length);
    missing.forEach(({ quota }, i) => { quota.receiptNumber = first + i; });
  }
  // A quota paid only by the excess of another carries the receipt of that payment, as in the app
  importedPayments.forEach(({ quota, credited = [] }) => credited.forEach((target) => { target.receiptNumber = quota.receiptNumber; }));
}

/**
 * Replaces the payments created by earlier imports of these contracts with one approved payment
 * per imported paid quota, so Pagos, receipts and Siigo see them like any registered payment.
 * @returns {Promise<number>} Payments created
 */
async function replaceImportedPayments(importedPayments, contractIds, { tenantId, companyId, userId }) {
  await PaymentAttempt.deleteMany({ companyId, contractId: { $in: contractIds }, source: 'import' });
  if (importedPayments.length === 0) return 0;
  const now = new Date();
  const attempts = importedPayments.map(({
    quota, clientId, paid = quota.amountPaid, moves = [], unapplied = 0,
  }) => ({
    tenantId,
    companyId,
    contractId: quota.contract,
    clientId,
    // What the cell says, on its quota and, for an excess, on the quotas it paid
    quotas: [
      { quotaId: quota._id, amount: paid - unapplied - moves.reduce((sum, m) => sum + m.amount, 0) },
      ...moves.map((m) => ({ quotaId: m.to._id, amount: m.amount })),
    ],
    amount: paid,
    ...(unapplied > 0 && { unappliedAmount: unapplied }),
    paymentType: paid < quota.value ? 'PARCIAL' : 'TOTAL',
    quotaValue: quota.value,
    banco: quota.paymentBank,
    paymentMethod: quota.paymentMethod,
    fechaPago: quota.paymentDate,
    observations: quota.paymentObservations,
    status: 'APROBADO',
    appliedToQuotas: true,
    receiptNumber: quota.receiptNumber,
    approvedBy: userId,
    approvedAt: now,
    source: 'import',
  }));
  const chunk = 1000;
  for (let i = 0; i < attempts.length; i += chunk) {
    await PaymentAttempt.insertMany(attempts.slice(i, i + chunk), { ordered: false });
  }
  return attempts.length;
}

// ---------------------------------------------------------------- reading the rows

/** The «METODO DE PAGO» column right after a quota column, when there is one. */
const paymentMethodAfter = (row, ...headers) => {
  const rowKeys = Object.keys(row);
  const targets = headers.map(normalizeHeader);
  const qIdx = rowKeys.findIndex((k) => targets.includes(normalizeHeader(k)));
  if (qIdx === -1 || qIdx + 1 >= rowKeys.length) return undefined;
  const nextKey = rowKeys[qIdx + 1];
  return nextKey.toUpperCase().includes('METODO') || nextKey.toUpperCase().includes('PAGO') ? row[nextKey] : undefined;
};

/** Numbers of the «CUOTA INICIAL n» columns the sheet has (1, 2, 3, … with no fixed limit); CONSOLIDADA is not one. */
const initialQuotaNumbers = (row) => [...new Set(Object.keys(row || {})
  .map((k) => normalizeHeader(k).match(/^cuota inicial (\d+)$/))
  .filter(Boolean)
  .map((m) => Number(m[1]))
  .filter((n) => n > 0))]
  .sort((a, b) => a - b);

/** Highest regular quota (CUOTA n / CUOTA #n, any n) with a paid amount in the row; 0 without payments. */
const highestPaidQuota = (row) => Object.keys(row || {}).reduce((max, k) => {
  const m = normalizeHeader(k).match(/^cuota\s*#?\s*(\d+)$/);
  if (!m || !(parseNumStringWithLocalization(row[k]) > 0)) return max;
  return Math.max(max, Number(m[1]));
}, 0);

// Pesos a plan may be off and still add up to its contract
const PLAN_ROUNDING = 1000;

/** Quotas that complete the contract after what was paid as initial; 0 when no whole number does. */
const quotaCountFromValue = (row, { totalValue, installmentValue }) => {
  if (!(totalValue > 0) || !(installmentValue > 0)) return 0;
  const initial = initialQuotaNumbers(row).reduce((sum, j) => sum + (parseNumStringWithLocalization(getVal(row, `CUOTA INICIAL ${j}`)) || 0), 0);
  const count = Math.round((totalValue - initial) / installmentValue);
  return count > 0 && Math.abs(totalValue - initial - count * installmentValue) <= PLAN_ROUNDING ? count : 0;
};

/**
 * Makes NUMERO DE CUOTAS cover every paid quota of the row, so no payment is dropped. Without a count
 * it is the one that completes the value of the contract (every sale has its plan defined) or, when
 * none does, the highest paid quota. Returns the warning to show ('' when nothing changes).
 */
const fitQuotaCount = (row, contractInfo, where) => {
  const highest = highestPaidQuota(row);
  const count = contractInfo.installmentsCount || 0;
  if (!count) {
    const complete = quotaCountFromValue(row, contractInfo);
    if (complete && complete >= highest) {
      contractInfo.installmentsCount = complete;
      return `${where}: no decía el número de cuotas; se calcularon ${complete} con el valor del contrato, la inicial y la cuota`;
    }
  }
  if (!highest || highest <= count) return '';
  if (!count) {
    contractInfo.installmentsCount = highest;
    return `${where}: no decía el número de cuotas; quedó con ${highest}, hasta la última que tiene pago`;
  }
  return `${where}: decía ${count} cuotas, pero hay pagos hasta la cuota ${highest}; se registraron todos los pagos`;
};

/** Values of ESTADO DEL LOTE. Vendido is a signed sale (as FIRMADO in CONTRATOS). */
const LOT_STATES = ['disponible', 'apartado', 'vendido'];
const SIGNED_STATUSES = ['FIRMADO', 'FIRMADO SOLO RL'];
const NO_CONTRACT_STATUSES = ['DISPONIBLE', 'SIN REGISTRO'];

/**
 * The lot and contract state of a row. ESTADO DEL LOTE (Disponible, Apartado, Vendido) wins over
 * the older CONTRATOS / ESTADO CONTRATO / ESTADO columns; without any of them the row is a signed
 * sale (FIRMADO), as before. CONTRATO (singular) is not a state: it is often a Si/No column.
 * @returns {{ lotStatus, contractStatus: string|null, error?: string }}
 */
export const parseSaleState = (row) => {
  const legacy = getValMulti(row, 'CONTRATOS', 'ESTADO CONTRATO', 'ESTADO')?.toString().trim();
  const lotState = getVal(row, 'ESTADO DEL LOTE');
  if (!isBlank(lotState)) {
    const state = plain(lotState);
    if (!LOT_STATES.includes(state)) {
      return { error: `ESTADO DEL LOTE «${String(lotState).trim()}» no es válido: usa Disponible, Apartado o Vendido` };
    }
    if (state === 'vendido') return { lotStatus: 'vendido', contractStatus: 'FIRMADO' };
    if (state === 'disponible') return { lotStatus: 'disponible', contractStatus: null };
    // Apartado: keeps a reservation status the older column names (SEPARADO, …), else APARTADO
    const upper = legacy?.toUpperCase();
    const keep = upper && !SIGNED_STATUSES.includes(upper) && !NO_CONTRACT_STATUSES.includes(upper);
    return { lotStatus: 'apartado', contractStatus: keep ? legacy : 'APARTADO' };
  }
  const contratoStatus = legacy || 'FIRMADO'; // Default to FIRMADO if column is omitted
  const upper = contratoStatus.toUpperCase();
  let lotStatus = 'disponible';
  if (SIGNED_STATUSES.includes(upper)) lotStatus = 'vendido';
  else if (!NO_CONTRACT_STATUSES.includes(upper)) lotStatus = 'apartado';
  return { lotStatus, contractStatus: NO_CONTRACT_STATUSES.includes(upper) ? null : contratoStatus };
};

/** The buyer's data of a row (phones N1, N2 or the general one). */
export const clientDataOf = (row) => {
  const phoneN1 = getValMulti(row, 'TELEFONO N1', 'Teléfono N1', 'Telefono N1')?.toString().trim();
  const phoneN2 = getValMulti(row, 'TELEFONO N2', 'Teléfono N2', 'Telefono N2')?.toString().trim();
  const phoneGeneral = getValMulti(row, 'TELEFONO', 'Teléfono', 'Telefono')?.toString().trim();
  const phones = [];
  if (phoneN1) phones.push(phoneN1);
  if (phoneN2) phones.push(phoneN2);
  if (phones.length === 0 && phoneGeneral) phones.push(phoneGeneral);
  return {
    phone: phones[0] || undefined, // Keep primary phone for compatibility
    phones,
    address: getValMulti(row, 'DIRECCION', 'Dirección')?.toString(),
    expeditionPlace: getValMulti(row, 'Lugar de expedición', 'LUGAR DE EXPEDICIÓN')?.toString(),
    email: getValMulti(row, 'CORREO ELECTRONICO', 'Correo electrónico')?.toString(),
    behavior: parseBehavior(getValMulti(row, 'COMPORTAMIENTO CLIENTE', 'Comportamiento Cliente')),
  };
};

/**
 * The contract's data of a row. Values are exact (never rounded). Columns that older templates do not
 * have are only written when present, so they don't overwrite what the contract already has.
 */
export const contractDataOf = (row) => {
  const siigo2024Raw = getValMulti(row, 'RECAUDO REPORTADO EN SIIGO 2024', 'RECAUDADO SIIGO 2024');
  const siigo2025Raw = getValMulti(row, 'RECAUDO REPORTADO EN SIIGO 2025', 'RECAUDADO SIIGO 2025');
  const revisadoPorRaw = getValMulti(row, 'REVISADO POR');
  const initialCountRaw = getValMulti(row, '# CUOTA INICIAL', 'NO. CUOTAS INICIAL', 'NUMERO DE CUOTAS INICIALES');
  const signed = hasColumn(row, 'CONTRATO FIRMADO') ? yesNo(getVal(row, 'CONTRATO FIRMADO')) : undefined;
  return {
    // New format: 'FECHA CONTRATO (SELECCIONAR)', old: 'FECHA CONTRATO'
    contractDate: parseExcelDate(getValMulti(row, 'FECHA CONTRATO', 'FECHA CONTRATO (SELECCIONAR)')),
    // New format: 'NEGOCIACIÓN' (with accent), old: 'NEGOCIACION'
    negotiation: getValMulti(row, 'NEGOCIACION', 'NEGOCIACIÓN'),
    appendix: getVal(row, 'OTRO SI'),
    // New format: 'VALOR TOTAL', old: 'VALOR DEL CONTRATO'
    totalValue: parseNumStringWithLocalization(getValMulti(row, 'VALOR DEL CONTRATO', 'VALOR TOTAL')),
    // New format: 'NUMERO DE CUOTAS', old: 'NO. CUOTAS'
    installmentsCount: parseInt(getValMulti(row, 'NO. CUOTAS', 'NUMERO DE CUOTAS', 'NUMERO CUOTAS', 'PLAZO CUOTAS')) || 0,
    installmentValue: parseNumStringWithLocalization(getVal(row, 'VALOR CUOTA')),
    paymentDay: parseInt(getVal(row, 'DIA DE PAGO')) || 0,
    startDate: parseExcelDate(getVal(row, 'FECHA INICIO CUOTAS')),
    bonus: getVal(row, 'BONO'),
    bonusValue: parseNumStringWithLocalization(getVal(row, 'VALOR BONO')),
    // New format: 'ASESOR', old: 'COMERCIAL'. The advisor's name stays as text; CEDULA ASESOR links the profile
    commercial: getValMulti(row, 'COMERCIAL', 'ASESOR'),
    ...(parseInt(initialCountRaw) > 0 && { initialQuotasCount: parseInt(initialCountRaw) }),
    ...(signed !== undefined && { legalStatus: signed ? 'firmado' : 'sin_firmar' }),
    ...(siigo2024Raw !== undefined && { recaudadoSiigo2024: parseNumStringWithLocalization(siigo2024Raw) || 0 }),
    ...(siigo2025Raw !== undefined && { recaudadoSiigo2025: parseNumStringWithLocalization(siigo2025Raw) || 0 }),
    ...(revisadoPorRaw !== undefined && { revisadoPor: revisadoPorRaw }),
    // New format: 'Proceso Juridico', old: 'REQUERIMIENTO JURIDICO'
    juridicalRequirement: getValMulti(row, 'REQUERIMIENTO JURIDICO', 'Proceso Juridico'),
    observations: getVal(row, 'OBSERVACIONES'),
  };
};

/**
 * The quotas of a signed sale: every CUOTA INICIAL n with a value (paid as written), and the regular
 * quotas up to its number of quotas (CUOTA #n or CUOTA n: paid or partly paid as written, else
 * pending). Each paid amount is marked as an imported payment with `mark`.
 */
const quotasOf = (row, { contractId, contractInfo, initialNumbers, base, mark }) => {
  const quotas = [];
  const counts = { initial: 0, normal: 0, paid: 0 };
  // The imported payment of each paid quota (what `mark` returns)
  const payments = new Map();
  const initialQuotasCount = contractInfo.initialQuotasCount || 1;
  const initialQuotaTotalVal = (contractInfo.totalValue && contractInfo.initialQuotaPercentage)
    ? (contractInfo.totalValue * (contractInfo.initialQuotaPercentage / 100))
    : 0;
  const singleInitialQuotaValue = initialQuotasCount > 0 ? (initialQuotaTotalVal / initialQuotasCount) : 0;

  for (const j of initialNumbers) {
    const headerKey = `CUOTA INICIAL ${j}`;
    const val = parseNumStringWithLocalization(getVal(row, headerKey));
    if (!(val > 0)) continue;
    const targetInitialVal = singleInitialQuotaValue > 0 ? singleInitialQuotaValue : val;
    const isInitialPaid = val >= targetInitialVal;
    const initialQuota = {
      ...base,
      contract: contractId,
      number: j,
      type: 'inicial',
      value: targetInitialVal,
      amountPaid: val,
      status: isInitialPaid ? 'pagado' : 'pendiente',
    };
    payments.set(initialQuota, mark(initialQuota, { method: paymentMethodAfter(row, headerKey), date: contractInfo.contractDate || contractInfo.startDate }));
    quotas.push(initialQuota);
    counts.initial++;
    if (isInitialPaid) counts.paid++;
  }

  // Regular Quotas (Process all up to installmentsCount)
  const installmentsCount = contractInfo.installmentsCount || 0;
  const installmentValue = contractInfo.installmentValue || 0;
  const startDate = contractInfo.startDate || new Date();
  const { paymentDay } = contractInfo;
  // Never fewer than the paid quotas in the file (a short or missing NUMERO DE CUOTAS drops no payment)
  const lastQuota = Math.max(installmentsCount, highestPaidQuota(row));
  for (let j = 1; j <= lastQuota; j++) {
    const valFromExcel = parseNumStringWithLocalization(getValMulti(row, `CUOTA ${j}`, `CUOTA #${j}`));
    const dueDate = importedDueDate(startDate, paymentDay, j);

    if (valFromExcel > 0) {
      const targetValue = installmentValue > 0 ? installmentValue : valFromExcel;
      const isFullyPaid = valFromExcel >= targetValue;
      const paidQuota = {
        ...base,
        contract: contractId,
        number: j,
        type: 'normal',
        value: targetValue,
        amountPaid: valFromExcel,
        dueDate,
        status: isFullyPaid ? 'pagado' : 'pendiente',
      };
      payments.set(paidQuota, mark(paidQuota, { method: paymentMethodAfter(row, `CUOTA #${j}`, `CUOTA ${j}`), date: dueDate }));
      quotas.push(paidQuota);
      counts.normal++;
      if (isFullyPaid) counts.paid++;
    } else {
      // Generate as PENDING if not in Excel but within installmentsCount
      quotas.push({ ...base, contract: contractId, number: j, type: 'normal', value: installmentValue, amountPaid: 0, dueDate, status: 'pendiente' });
      counts.normal++;
    }
  }
  // First the special quota (what the plan lacks, paid on one quota), then the rest is a credit
  markSpecialQuota(quotas, contractInfo);
  spreadExcess(quotas, payments);
  counts.paid = quotas.filter((q) => q.status === 'pagado').length;
  return { quotas, counts };
};

/**
 * What a quota received above its value is a credit to the next quotas that owe something, as a
 * payment in the app: no quota changes its value. The payment of the cell keeps the whole amount,
 * split among the quotas it paid (`moves`), and what is left once the contract is paid (`unapplied`).
 */
const spreadExcess = (quotas, payments) => {
  const { moves, leftover } = spreadOverpayments(quotas);
  moves.forEach(({ from, to, amount }) => {
    const payment = payments.get(from);
    if (payment) (payment.moves ||= []).push({ to, amount });
    to.status = to.amountPaid >= to.value ? 'pagado' : 'pendiente';
    to._id ||= new mongoose.Types.ObjectId();
    // A quota with a payment of its own keeps its own details
    if (payments.has(to)) return;
    Object.assign(to, {
      paymentMethod: from.paymentMethod,
      paymentBank: from.paymentBank,
      paymentDate: from.paymentDate,
      paymentObservations: `${from.paymentObservations || ''} (Abono por excedente de la cuota #${from.number})`.trim(),
    });
    if (payment) (payment.credited ||= []).push(to);
  });
  leftover.forEach((amount, from) => {
    const payment = payments.get(from);
    if (payment) payment.unapplied = amount;
  });
};

/**
 * The contract fixes the value of its quotas and may fix one at another value (e.g. a last quota of
 * 812,932 among quotas of 773,000). When the plan lacks exactly what one paid quota received above
 * its value, that quota is the special one and takes what was paid as its value. Otherwise no value
 * changes: a difference is never spread among the quotas (the review shows it to be fixed).
 */
const markSpecialQuota = (quotas, { totalValue }) => {
  if (!(totalValue > 0)) return;
  const missing = totalValue - quotas.reduce((sum, q) => sum + (q.value || 0), 0);
  if (Math.abs(missing) < 1) return;
  const matches = quotas.filter((q) => q.type === 'normal' && q.amountPaid > 0 && q.value > 0
    && Math.abs(q.amountPaid - (q.value + missing)) <= 1);
  if (matches.length !== 1) return;
  const [special] = matches;
  special.value += missing;
  special.special = true;
  special.specialNote = 'Cuota especial: el contrato fija otro valor para esta cuota (importación)';
  special.status = special.amountPaid >= special.value ? 'pagado' : 'pendiente';
};

/**
 * Parses an Excel file and imports clients, lots, contracts and quotas.
 *
 * The first sheet is the portfolio (plantilla de cobranza) and the only one read. Contracts already
 * terminated (a sheet DESISTIMIENTOS) are not part of Operix: that sheet is ignored.
 *
 * Advisors: ASESOR stays as the contract's text; with CEDULA ASESOR the contract (and the lot) is
 * linked to the team member of the inmobiliaria with that cédula, or to a new advisor profile without
 * access (name and cédula) created for this project.
 *
 * `?dryRun=true` («Validar sin importar») reads and checks everything and answers the same summary,
 * errors and warnings, writing nothing: every row is turned into planned operations first, and only a
 * real import runs them.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 */
export const importExcel = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No se subió ningún archivo' });
    }
    const dryRun = req.query.dryRun === 'true';
    const fileName = req.file.originalname;
    const run = () => importWorkbook(req, {
      workbook: XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true }),
      fileName,
      dryRun,
      createClientsWithoutName: req.query.createClientsWithoutName !== 'false', // Default true
      // The project's automatic messages wait for a review of the imported data (default true)
      pauseNotices: req.query.pauseNotices !== 'false',
    });
    const importFile = async () => {
      // Importing everything again would rewrite what was corrected and paid in Operix: a project with sales is
      // synchronized by the wizard, which only applies what changed. Checked here, so the same request sent
      // twice still gets the answer of its import
      const { sales } = await syncModeOf(req.user);
      if (sales > 0) throw new AppError('Este proyecto ya tiene ventas en Operix. Sube la matriz en «Emparejar columnas»: solo se aplica lo que cambió.', 409);
      const answer = await run();
      const { clientsCreated, lotsCreated, contractsCreated, rowsProcessed } = answer.body.summary || {};
      if (answer.body.success) {
        await logAudit(req, {
          action: 'IMPORT_PORTFOLIO', module: 'IMPORT', targetId: req.user.companyId, details: { file: fileName, rowsProcessed, clientsCreated, lotsCreated, contractsCreated },
        });
        // A file imported as it comes is real data: the wizard no longer takes this project for one of tests
        await rememberProjectData(req.user, { data: 'real' });
      }
      return answer;
    };
    // Importing twice rewrites the contracts and quotas of the first: a repeated request gets the first
    // answer, and two imports never run at once in a project
    const { companyId } = req.user;
    const { status, body } = dryRun ? await run() : await answerOnce(`import:${companyId}`, req.query.requestId, () => (
      runAlone(`import-running:${companyId}`, importFile, { message: 'Ya se está importando un archivo en este proyecto. Espera a que termine.' })
    ));
    res.status(status).json(body);
  } catch (error) {
    if (error instanceof AppError) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error('Import controller error:', stackForLog(error));
    res.status(500).json({
      success: false,
      message: 'Error al procesar el archivo Excel',
      error: error.message,
    });
  }
};

/**
 * Imports again one row of a file, corrected in «Revisión de datos». `rowData` is the row as
 * [header, value] pairs. Returns { status, body } like importWorkbook.
 */
export const importCorrectedRow = (req, { rowData, rowNumber, fileName }) => {
  const sheet = XLSX.utils.aoa_to_sheet([rowData.map(([header]) => header), rowData.map(([, value]) => value)], { cellDates: true });
  return importWorkbook(req, {
    workbook: { SheetNames: ['FILA'], Sheets: { FILA: sheet } }, fileName, pauseNotices: false, firstRow: rowNumber,
  });
};

/**
 * Imports the workbook the import wizard built from a client's own file (importNormalize.service.js).
 * `rowNumbers` says which row of that file each row of the workbook comes from, so every message
 * names the row the person sees in their spreadsheet.
 */
export const importPreparedWorkbook = (req, { workbook, rowNumbers, fileName, dryRun = false, pauseNotices = true }) => (
  importWorkbook(req, { workbook, rowNumbers, fileName, dryRun, pauseNotices }));

/**
 * Imports a workbook into the active project (see importExcel). `firstRow` is the number of the first
 * data row in the original file; `rowNumbers`, when the rows are not consecutive there, the number of
 * each one. Returns { status, body }: the answer of the request.
 */
async function importWorkbook(req, { workbook, fileName, dryRun = false, createClientsWithoutName = true, pauseNotices = true, firstRow = 2, rowNumbers }) {
  const { tenantId, companyId } = req.user;
  const company = await Company.findById(companyId).select('name propertyType');
  if (!company) {
    return { status: 404, body: { success: false, message: 'Empresa no encontrada' } };
  }
  const companyPropertyType = normalizePropertyType(company.propertyType);

  const sheetName = portfolioSheetName(workbook);

  // Convert to JSON for processing rows (numbers stay numbers: raw cells, never rounded)
  const data = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: null });

  const summary = {
    totalRows: data.length,
    clientsCreated: 0,
    clientsUpdated: 0,
    lotsCreated: 0,
    contractsCreated: 0,
    initialQuotasCreated: 0,
    normalQuotasCreated: 0,
    quotasMarkedPaid: 0,
    paymentsRegistered: 0,
    rowsProcessed: 0,
    rowsSkipped: 0,
    firmadoRows: 0,
    advisorsCreated: 0,
    advisorsLinked: 0,
    contractsWithAdvisor: 0,
  };

  const errors = [];
  const warnings = [];
  const importedAt = new Date();

  // 1. PRE-LOAD CATALOGS for O(1) lookup and batch optimization
  const [existingLots, existingClients, existingContracts, documentedMembers] = await Promise.all([
    Lot.find({ tenantId, companyId }),
    Client.find({ tenantId, companyId }),
    Contract.find({ tenantId, companyId }),
    User.find({ tenantId, documentNumber: { $type: 'string' } }).select('_id documentNumber status accountId').populate('accountId', 'fullName').lean(),
  ]);

  // Index maps: key reference|nomenclature and unit key
  const lotMap = buildLotIndex(existingLots, companyPropertyType);

  const clientByCedula = new Map();
  const clientByExcelId = new Map();
  existingClients.forEach((c) => {
    // Two buyers that only differ in how the number is written keep their own record
    const cedula = cleanDocumentNumber(c.idNumber);
    if (cedula && (!clientByCedula.has(cedula) || c.idNumber === cedula)) clientByCedula.set(cedula, c);
    if (c.excelRowId) clientByExcelId.set(c.excelRowId.toString(), c);
  });

  const contractMap = new Map(); // key: clientId|lotId
  // A terminated contract is history: a row for the same buyer and lot creates a new contract
  existingContracts.filter((c) => c.status !== 'TERMINADO').forEach((c) => contractMap.set(`${c.client}|${c.lot}`, c));
  // Two records can have one number written in two ways: the row of a sold lot belongs to the one that bought it
  const clientById = new Map(existingClients.map((c) => [String(c._id), c]));
  const buyerOnLot = new Map();
  existingContracts.filter((c) => c.status !== 'TERMINADO').forEach((c) => {
    const cedula = cleanDocumentNumber(clientById.get(String(c.client))?.idNumber);
    if (cedula) buyerOnLot.set(`${c.lot}|${cedula}`, clientById.get(String(c.client)));
  });

  // Advisors by cédula: the inmobiliaria's team, plus the profiles this import will create
  const memberByDocument = new Map(documentedMembers.map((m) => [m.documentNumber, m]));
  const plannedAdvisors = new Map(); // cédula → { membershipId, accountId, fullName, documentNumber }
  const linkedAdvisors = new Set();
  const advisorOf = (row, where) => {
    const raw = getVal(row, 'CEDULA ASESOR');
    if (isBlank(raw)) return undefined;
    const documentNumber = normalizeDocumentNumber(raw);
    if (!documentNumber) {
      warnings.push(`${where}: la cédula del asesor «${String(raw).trim()}» no es válida; queda solo el nombre del asesor`);
      return undefined;
    }
    const member = memberByDocument.get(documentNumber);
    if (member) {
      if (member.status !== 'active') warnings.push(`${where}: el asesor con cédula ${documentNumber} está inactivo en el equipo`);
      linkedAdvisors.add(String(member._id));
      return member._id;
    }
    let planned = plannedAdvisors.get(documentNumber);
    if (!planned) {
      const name = getValMulti(row, 'ASESOR', 'COMERCIAL')?.toString().trim();
      if (!name) warnings.push(`${where}: el asesor con cédula ${documentNumber} no tiene nombre; se crea como «Asesor ${documentNumber}»`);
      planned = {
        membershipId: new mongoose.Types.ObjectId(),
        accountId: new mongoose.Types.ObjectId(),
        fullName: name && name.length >= 2 ? name.slice(0, 150) : `Asesor ${documentNumber}`,
        documentNumber,
      };
      plannedAdvisors.set(documentNumber, planned);
    }
    return planned.membershipId;
  };

  // Operations collectors for bulkWrite
  const lotOps = [];
  const clientOps = [];
  const contractOps = [];
  const quotasToInsert = [];
  const contractIdsToClearQuotas = new Set();
  // Quotas the file says were (partly) paid: each one becomes an approved payment with a receipt
  const importedPayments = [];
  const apiUrl = process.env.API_URL || `${req.protocol}://${req.get('host')}`;
  const paymentMarker = (list, clientId) => (quota, { method, date }) => {
    const paymentMethod = method !== undefined && method !== null && String(method).trim()
      ? String(method).trim()
      : 'Importado';
    const _id = new mongoose.Types.ObjectId();
    Object.assign(quota, {
      _id,
      receiptUrl: publicLinkUrl('receipt', _id, apiUrl),
      paymentMethod,
      paymentBank: paymentMethod,
      paymentDate: date || new Date(),
      paymentObservations: 'Pago importado desde Excel',
    });
    const entry = { quota, clientId, paid: quota.amountPaid };
    list.push(entry);
    return entry;
  };

  const initialNumbers = initialQuotaNumbers(data[0]);

  // For the review of the import: the lot of each row, who the file says bought it, and the rows left out
  const readRows = new Map();
  // The row as [header, value] pairs, to finish it in «Revisión de datos» without going back to the file
  const rowNumberOf = (i) => rowNumbers?.[i] ?? firstRow + i;
  const rowIndex = new Map(data.map((_, i) => [rowNumberOf(i), i]));
  const rowDataOf = (rowNum) => Object.entries(data[rowIndex.get(rowNum)] || {}).filter(([, value]) => !isBlank(value));
  // The rows that get in, by unit: the photo the next file of the project is compared with
  const importedRows = [];
  const fileBuyers = [];
  const specialIssues = [];
  const leaveOut = (kind, rowNum, message, extra = {}) => {
    const text = `Fila ${rowNum}: ${message}`;
    const { lot, lotId } = readRows.get(rowNum);
    warnings.push(text);
    specialIssues.push({ text, key: `${kind}:${lot}:${extra.amount || ''}`, kind, message, row: rowNum, lot, lotId, rowData: rowDataOf(rowNum), ...extra });
  };

  // Process each row of the Excel file
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const rowNum = rowNumberOf(i);
    const excelRowId = getValMulti(row, 'No.', '#') || rowNum;

    try {
      const { idNumber: realCedula, documentType, written: writtenType } = buyerDocumentOf(row);
      // New format uses 'NOMBRE', old format uses 'CLIENTE'
      const clienteNombre = getValMulti(row, 'CLIENTE', 'NOMBRE')?.toString().trim();

      const unit = parseIdentity(row, companyPropertyType, rowNum);
      if (!unit) {
        summary.rowsSkipped++;
        summary.rowsProcessed++;
        continue;
      }
      const { stage, manzana, tower, floor, lotNumber, unitKey, nomenclature, reference, lotKey } = unit;

      let lot = findLot(lotMap, unit);
      const lotName = [manzana && `Mz ${manzana}`, `Lote ${lotNumber}`].filter(Boolean).join(' - ');
      readRows.set(rowNum, { lot: lotName, lotId: lot?._id });

      const state = parseSaleState(row);
      if (state.error) {
        errors.push(`Fila ${rowNum}: ${state.error}`);
        continue;
      }
      const { lotStatus, contractStatus } = state;
      const contratoStatusUpper = (contractStatus || '').toUpperCase();
      const isFirmado = contratoStatusUpper === 'FIRMADO';
      const hasContractStatus = Boolean(contractStatus);

      // New format: 'AREA TOTAL', old format: 'METROS 2'
      const areaValue = parseNumStringWithLocalization(getValMulti(row, 'METROS 2', 'AREA TOTAL'));
      // List price: PRECIO LOTE when the file has it, else the value of the sale (VALOR TOTAL). Exact, never rounded
      const listPrice = parseNumStringWithLocalization(getVal(row, 'PRECIO LOTE'));
      const priceValue = listPrice > 0 ? listPrice : parseNumStringWithLocalization(getValMulti(row, 'VALOR TOTAL', 'VALOR DEL CONTRATO'));
      const lotData = {
        stage,
        manzana,
        nomenclature,
        lotNumber,
        reference,
        propertyType: companyPropertyType,
        unitKey,
        ...(tower && { tower }),
        ...(floor && { floor }),
        ...(areaValue > 0 && { area: areaValue }),
        ...(priceValue > 0 && { price: priceValue }),
        status: lotStatus,
        isDeleted: false,
        deletedAt: undefined,
        deletedBy: undefined,
        deletedReason: undefined,
        excelRowId,
        tenantId,
        companyId,
      };

      // Check if there are any initial or normal quotas in this row
      const hasInitialQuotas = initialNumbers.some((j) => parseNumStringWithLocalization(getVal(row, `CUOTA INICIAL ${j}`)) > 0);
      // CUOTA #n (new format) or CUOTA n (old format), any n
      const hasNormalQuotas = highestPaidQuota(row) > 0;
      const hasAnyPayments = hasInitialQuotas || hasNormalQuotas;

      // Skip client/contract creation if:
      // 1. There is no real ID and no payments recorded (User requirement)
      // 2. There is no name and no real ID, and the option to create nameless clients is disabled
      const skipBuyer = (!realCedula && !hasAnyPayments) || (!clienteNombre && !realCedula && !createClientsWithoutName);
      const sellerId = !skipBuyer && hasContractStatus ? advisorOf(row, `Fila ${rowNum}`) : undefined;
      if (sellerId && lotStatus !== 'disponible') lotData.sellerId = sellerId;

      if (!lot) {
        const newId = new mongoose.Types.ObjectId();
        lot = { ...lotData, _id: newId };
        lotMap.set(lotKey, lot);
        lotMap.set(unitKey, lot);
        lotOps.push({ insertOne: { document: lot } });
        summary.lotsCreated++;
      } else {
        lotOps.push({ updateOne: { filter: { _id: lot._id }, update: { $set: lotData } } });
      }
      readRows.set(rowNum, { lot: lotName, lotId: lot._id });

      // Payments need a contract, and an available lot has none: kept aside, to register the sale or explain it
      if (lotStatus === 'disponible' && hasAnyPayments) {
        const amount = paidInRow(row);
        leaveOut(ISSUE_KINDS.AVAILABLE_WITH_PAYMENTS, rowNum,
          `el lote está Disponible, pero tiene $${Math.round(amount).toLocaleString('es-CO')} en pagos que no se registraron`, { amount });
      }

      if (skipBuyer) {
        if (lotStatus === 'vendido' && !realCedula && !hasAnyPayments) {
          leaveOut(ISSUE_KINDS.SOLD_WITHOUT_BUYER, rowNum,
            'el lote quedó Vendido, pero sin comprador ni contrato: no traía cédula ni pagos');
        }
        summary.rowsProcessed++;
        importedRows.push({ row: rowNum, unitKey: unitKey || lotKey });
        continue;
      }

      const cedula = realCedula || `SIN_CEDULA_${reference || nomenclature || rowNum}`;
      // Determine an effective name if missing
      const effectiveName = clienteNombre || (realCedula ? `CLIENTE_CEDULA_${realCedula}` : `CLIENTE_REF_${reference || nomenclature}`);

      // 2. Client Management (Logic: cedula or excelRowId)
      const sameNumber = clientByCedula.get(cedula);
      let client = cedula ? buyerOnLot.get(`${lot._id}|${cedula}`) || sameNumber : clientByExcelId.get(excelRowId.toString());
      const clientData = {
        name: effectiveName,
        // The second record of a number keeps it as it was: they are not made equal here
        idNumber: client && sameNumber && client !== sameNumber ? client.idNumber : cedula,
        // A file that does not say the type never changes the one the buyer has
        ...(writtenType && { documentType: writtenType }),
        ...clientDataOf(row),
        excelRowId,
        tenantId,
        companyId,
      };

      if (!client) {
        const newId = new mongoose.Types.ObjectId();
        client = { ...clientData, ...(documentType && { documentType }), _id: newId };
        if (cedula) clientByCedula.set(cedula, client);
        clientByExcelId.set(excelRowId.toString(), client);
        clientOps.push({ insertOne: { document: client } });
        summary.clientsCreated++;
      } else {
        clientOps.push({ updateOne: { filter: { _id: client._id }, update: { $set: clientData } } });
        summary.clientsUpdated++;
      }

      // 3. Contract Management (Logic: client|lot)
      if (hasContractStatus) {
        summary.firmadoRows++; // Incrementing this as 'processed contract rows'
        const contractKey = `${client._id}|${lot._id}`;
        let contract = contractMap.get(contractKey);

        const paz = parsePazYSalvo(row);
        if (paz.warning) warnings.push(`Fila ${rowNum}: ${paz.warning}`);
        const contractInfo = {
          client: client._id,
          lot: lot._id,
          status: contractStatus,
          ...contractDataOf(row),
          ...(sellerId && { sellerId }),
          ...(paz.pazYSalvo && { pazYSalvo: paz.pazYSalvo }),
          excelRowId,
          importedAt,
          tenantId,
          companyId,
        };
        if (sellerId) summary.contractsWithAdvisor++;
        if (isFirmado) {
          const quotaWarning = fitQuotaCount(row, contractInfo, `Fila ${rowNum}`);
          if (quotaWarning) warnings.push(quotaWarning);
        } else if (hasAnyPayments) {
          const amount = paidInRow(row);
          leaveOut(ISSUE_KINDS.RESERVED_WITH_PAYMENTS, rowNum,
            `el lote está Apartado, sin contrato firmado: sus $${Math.round(amount).toLocaleString('es-CO')} en pagos no se registraron`, { amount });
        }

        if (!contract) {
          contract = { ...contractInfo, _id: new mongoose.Types.ObjectId() };
          contractMap.set(contractKey, contract);
          contractOps.push({ insertOne: { document: contract } });
          summary.contractsCreated++;
        } else {
          contractOps.push({ updateOne: { filter: { _id: contract._id }, update: { $set: contractInfo } } });
        }
        fileBuyers.push({ idNumber: realCedula, name: clienteNombre, row: rowNum, ...readRows.get(rowNum), contractId: contract._id });

        // 4. Quotas Preparation (Logic: Only for FIRMADO)
        if (isFirmado) {
          contractIdsToClearQuotas.add(contract._id);
          const { quotas, counts } = quotasOf(row, {
            contractId: contract._id,
            contractInfo,
            initialNumbers,
            base: { tenantId, companyId, excelRowId },
            mark: paymentMarker(importedPayments, client._id),
          });
          quotasToInsert.push(...quotas);
          summary.initialQuotasCreated += counts.initial;
          summary.normalQuotasCreated += counts.normal;
          summary.quotasMarkedPaid += counts.paid;
        }
      }

      summary.rowsProcessed++;
      importedRows.push({ row: rowNum, unitKey: unitKey || lotKey });
    } catch (err) {
      console.error(`Error processing row ${rowNum}:`, stackForLog(err));
      errors.push(`Fila ${rowNum}: ${err.message}`);
    }
  }

  summary.advisorsCreated = plannedAdvisors.size;
  summary.advisorsLinked = linkedAdvisors.size;
  const advisors = [
    ...[...plannedAdvisors.values()].map((a) => ({ fullName: a.fullName, documentNumber: a.documentNumber, action: 'created' })),
    ...documentedMembers.filter((m) => linkedAdvisors.has(String(m._id))).map((m) => ({ id: String(m._id), fullName: m.accountId?.fullName || '', documentNumber: m.documentNumber, action: 'linked' })),
  ];

  // «Validar sin importar»: same answer, nothing written
  if (dryRun) {
    summary.paymentsRegistered = importedPayments.length;
    return {
      status: 200,
      body: {
        success: true,
        dryRun: true,
        message: 'Validación terminada: no se guardó nada',
        importReview: false,
        summary,
        advisors,
        errors,
        warnings,
        // Row of the file → its lot: the answer is read by lot, as everything else in Operix
        lots: Object.fromEntries([...readRows].map(([row, { lot }]) => [row, lot])),
      },
    };
  }

  // Pause before writing anything: a failure halfway may leave data that still needs a look
  let importReview = false;
  if (pauseNotices) {
    const pause = await pauseForImport(companyId, { actor: actorOf(req), file: fileName });
    importReview = pause.paused;
    if (pause.paused && !pause.already) {
      await logAudit(req, {
        action: 'IMPORT_REVIEW_PAUSE', module: 'IMPORT', targetId: companyId, details: { file: fileName },
      });
    }
  }

  // 5. EXECUTE BULK OPERATIONS
  // Advisors without access first: contracts and lots point at them
  if (plannedAdvisors.size > 0) {
    // One random password for all of them, hashed once: nobody knows it and noAccess blocks the sign-in anyway
    const passwordHash = await bcrypt.hash(randomPassword(), 12);
    const planned = [...plannedAdvisors.values()];
    await UserAccount.insertMany(planned.map((a) => ({
      _id: a.accountId, email: noAccessEmail(), passwordHash, fullName: a.fullName, noAccess: true,
    })));
    await User.insertMany(planned.map((a) => ({
      _id: a.membershipId, accountId: a.accountId, tenantId, role: IMPORTED_ADVISOR_ROLE, documentNumber: a.documentNumber,
    })));
    await UserCompany.insertMany(planned.map((a) => ({ userId: a.membershipId, companyId, tenantId, role: IMPORTED_ADVISOR_ROLE })));
  }
  if (lotOps.length > 0) await Lot.bulkWrite(lotOps);
  if (clientOps.length > 0) await Client.bulkWrite(clientOps);
  if (contractOps.length > 0) await Contract.bulkWrite(contractOps);

  // Replace Quotas in bulk for touched contracts
  if (contractIdsToClearQuotas.size > 0) {
    const touchedContracts = Array.from(contractIdsToClearQuotas);
    await assignImportReceipts(importedPayments, touchedContracts, { tenantId, companyId });
    await Quota.deleteMany({ contract: { $in: touchedContracts } });
    if (quotasToInsert.length > 0) {
      // Use chunks for very large files to avoid memory/packet limits
      const chunk = 1000;
      for (let i = 0; i < quotasToInsert.length; i += chunk) {
        await Quota.insertMany(quotasToInsert.slice(i, i + chunk), { ordered: false });
      }
    }
    summary.paymentsRegistered = await replaceImportedPayments(importedPayments, touchedContracts, {
      tenantId,
      companyId,
      userId: req.user.userId,
    });
  }

  // What did not get in stays in «Revisión de datos». The import is already saved: a failure here only loses the list
  try {
    await recordImportIssues({ tenantId, companyId, file: fileName, errors, warnings, rows: readRows, rowDataOf, buyers: fileBuyers, special: specialIssues });
  } catch (issuesError) {
    console.error('[IMPORT] The issues of the file were not saved:', errorForLog(issuesError));
  }

  // The photo of what got in, for the next file of the project. The import is already saved: a failure here only loses the photo
  try {
    await saveImportSnapshot({
      tenantId, companyId, file: fileName, importedAt, actor: actorOf(req), rows: importedRows.map((r) => ({ ...r, cells: rowDataOf(r.row) })),
    });
  } catch (snapshotError) {
    console.error('[IMPORT] The photo of the imported rows was not saved:', errorForLog(snapshotError));
  }

  return {
    status: 200,
    body: {
      success: true,
      message: 'Importación procesada con éxito',
      importReview,
      summary,
      advisors,
      errors,
      warnings,
    },
  };
}

/** What was collected before Operix and reported in Siigo, per year: read by the import, written by the export and the template */
const SIIGO_HEADERS = ['RECAUDADO SIIGO 2024', 'RECAUDADO SIIGO 2025'];

/** CONTRATOS of a unit that has no contract, in the words the import reads: a held or sold unit is not an available one */
const STATE_WITHOUT_CONTRACT = { apartado: 'APARTADO', separado: 'APARTADO', vendido: 'FIRMADO' };

/**
 * The portfolio of a project as the rows of the Operix template: one per unit, with the sale in force,
 * its buyer and what was paid on each quota. It has a CUOTA # column for every quota of the longest plan (at least 30).
 * Used by the export and by the export in the client's own format (importClientExport.service.js).
 */
export const portfolioExportTable = async ({ tenantId, companyId }) => {
  const company = await Company.findById(companyId).select('propertyType');
  const companyPropertyType = normalizePropertyType(company?.propertyType);
  const identityColumns = {
    lotes: ['', 'ETAPA', 'MANZANA', 'LOTE'],
    casas: ['', 'ETAPA', 'MANZANA', 'CASA'],
    apartamentos: ['', 'ETAPA', 'TORRE', 'PISO', 'APARTAMENTO'],
    locales: ['', 'ETAPA', 'LOCAL'],
  }[companyPropertyType] || ['', 'ETAPA', 'MANZANA', 'LOTE'];
  const identityValuesOf = (lot) => {
    if (companyPropertyType === 'apartamentos') return ['', emptyIfEmpty(lot.stage), emptyIfEmpty(lot.tower), emptyIfEmpty(lot.floor), emptyIfEmpty(lot.lotNumber)];
    if (companyPropertyType === 'locales') return ['', emptyIfEmpty(lot.stage), emptyIfEmpty(lot.lotNumber)];
    return ['', emptyIfEmpty(lot.stage), emptyIfEmpty(lot.manzana), emptyIfEmpty(lot.lotNumber)];
  };

  // 1. Fetch all Lots
  const lots = await Lot.find({ tenantId, companyId, isDeleted: { $ne: true } })
    .populate({
      path: 'reservationBy',
      select: 'name documentType idNumber phone phones email address expeditionPlace behavior excelRowId'
    })
    .lean();
  

  // 2. Fetch all Contracts to map to lots
  // The sale in force of each lot; terminated contracts are not exported as its buyer
  const contracts = await Contract.find({ tenantId, companyId, status: { $ne: 'TERMINADO' } })
    .populate('client')
    .lean();
  
  const contractMap = {};
  contracts.forEach(c => {
    if (c.lot) contractMap[c.lot.toString()] = c;
  });
  // CEDULA ASESOR: the cédula of the team member the contract is linked to (never stored on the contract)
  const sellerIds = [...new Set(contracts.map((c) => c.sellerId && String(c.sellerId)).filter(Boolean))];
  const sellerDocuments = new Map((await User.find({ _id: { $in: sellerIds }, tenantId }).select('documentNumber').lean())
    .map((u) => [String(u._id), u.documentNumber || '']));

  // 3. Fetch all Quotas to map to contracts
  const contractIds = contracts.map(c => c._id);
  const allQuotas = await Quota.find({ contract: { $in: contractIds } })
    .sort({ type: 1, number: 1 })
    .lean();
  
  const quotaMap = {};
  allQuotas.forEach(q => {
    const cid = q.contract.toString();
    if (!quotaMap[cid]) quotaMap[cid] = [];
    quotaMap[cid].push(q);
  });
  // As many CUOTA INICIAL columns as the contract with the most (at least 3, as before)
  const initialColumns = Math.max(3, ...allQuotas.filter((q) => q.type === 'inicial').map((q) => q.number || 0));
  // As many CUOTA # columns as the contract with the most quotas: importing the file back keeps every payment
  const regularCount = allQuotas.reduce((most, q) => (q.type === 'normal' ? Math.max(most, q.number || 0) : most), 30);
  // What a payment left over once its contract was paid stays on the quota it was made for: the file
  // keeps the whole amount, and importing it back leaves the same leftover
  const leftovers = await PaymentAttempt.find({ contractId: { $in: contractIds }, status: 'APROBADO', unappliedAmount: { $gt: 0 } })
    .select('quotas.quotaId unappliedAmount').lean();
  const leftoverOf = new Map();
  leftovers.forEach((a) => {
    const id = a.quotas?.[0] && String(a.quotas[0].quotaId);
    if (id) leftoverOf.set(id, (leftoverOf.get(id) || 0) + a.unappliedAmount);
  });
  // What was paid on a quota, exact: the import reads these columns as paid amounts
  const paidOf = (q) => (q
    ? (q.amountPaid > 0 ? q.amountPaid : (q.status === 'pagado' ? q.value || 0 : 0)) + (leftoverOf.get(String(q._id)) || 0)
    : 0);

  // 4. Prepare data for Excel
  const exportData = [];
  const lotOfRow = new Map();
  
  // Helpers
  const emptyIfZero = (val) => (val === 0 || val === null || val === undefined ? '' : val);
  const emptyIfEmpty = (val) => (val === null || val === undefined ? '' : val);
  // Real date cells (day first in Excel), so the file imports back to the same days
  const formatDate = (date) => excelDateSerial(date) ?? '';

  for (const lot of lots) {
    const contract = contractMap[lot._id.toString()];
    const quotas = contract ? (quotaMap[contract._id.toString()] || []) : [];
    const client = contract?.client || lot.reservationBy;
    
    const initialQuotas = quotas.filter((q) => q.type === 'inicial');
    const regularQuotas = quotas.filter((q) => q.type === 'normal');
    
    const totalRecaudado = quotas.reduce((sum, q) => sum + paidOf(q), 0);
      
    const totalPorRecaudar = contract 
      ? Math.max(0, (contract.totalValue || 0) - totalRecaudado)
      : 0;
      
    const percentageRecaudo = (contract && contract.totalValue > 0)
      ? ((totalRecaudado / contract.totalValue) * 100).toFixed(2)
      : 0;
      
    const valorM2 = (lot.area && lot.area > 0)
      ? Math.round(((contract?.totalValue || lot.price || 0) / lot.area) * 100) / 100
      : '';

    // Create row as an array for AOA (Array of Arrays)
    const rowArr = [
      ...identityValuesOf(lot),
      contract ? formatDate(contract.contractDate) : '',
      emptyIfZero(lot.area),
      contract ? (contract.status || 'FIRMADO') : (STATE_WITHOUT_CONTRACT[lot.status] || 'DISPONIBLE'), // CONTRATOS
      contract ? ({ firmado: 'Si', sin_firmar: 'No' }[contract.legalStatus] || '') : '', // CONTRATO FIRMADO
      contract ? emptyIfEmpty(contract.appendix) : '',
      contract ? emptyIfEmpty(contract.negotiation) : '',
      emptyIfZero(lot.price), // PRECIO LOTE
      contract ? emptyIfZero(contract.totalValue) : emptyIfZero(lot.price),
      valorM2,
      contract ? emptyIfEmpty(contract.commercial) : '',
      contract?.sellerId ? sellerDocuments.get(String(contract.sellerId)) || '' : '', // CEDULA ASESOR
      documentTypeName(client), // TIPO DE DOCUMENTO
      emptyIfEmpty(client?.idNumber),
      emptyIfEmpty(client?.expeditionPlace),
      emptyIfEmpty(client?.name),
      emptyIfEmpty(client?.address),
      emptyIfEmpty(client?.email),
      client?.phones?.[0] || emptyIfEmpty(client?.phone),
      client?.phones?.[1] || '',
      contract ? emptyIfZero(contract.installmentsCount) : '', // NUMERO DE CUOTAS 
      contract ? formatDate(contract.startDate) : '',
      contract ? emptyIfZero(contract.installmentValue) : '',
      contract ? emptyIfZero(contract.paymentDay) : '',
      contract ? emptyIfEmpty(contract.bonus) : '',
      contract ? emptyIfZero(contract.bonusValue) : '',
      contract ? emptyIfZero(contract.initialQuotasCount || initialQuotas.length) : '', // # CUOTA INICIAL
    ];

    // Add Initial Quotas (1 to N) with METODO DE PAGO: what was paid on each
    for (let j = 1; j <= initialColumns; j++) {
      const q = initialQuotas.find((iq) => iq.number === j);
      rowArr.push(emptyIfZero(paidOf(q)));
      rowArr.push(paidOf(q) ? q?.paymentMethod || '' : '');
    }

    const totalInitialPaid = initialQuotas.reduce((sum, q) => sum + paidOf(q), 0);
    rowArr.push(emptyIfZero(totalInitialPaid)); // CUOTA INICIAL CONSOLIDADA
    rowArr.push(''); // METODO DE PAGO (Consolidado)

    // Add Regular Quotas (1 to N) with METODO DE PAGO
    for (let j = 1; j <= regularCount; j++) {
      const q = regularQuotas.find((rq) => rq.number === j);
      rowArr.push(emptyIfZero(paidOf(q)));
      rowArr.push(paidOf(q) ? q?.paymentMethod || '' : '');
    }

    // Add trailing fields
    rowArr.push(
      contract ? emptyIfZero(totalRecaudado) : '', // RECAUDADO
      contract ? emptyIfZero(totalPorRecaudar) : '', // POR RECAUDAR
      contract ? `${percentageRecaudo}%` : '', // % RECAUDO
      contract ? emptyIfZero(contract.recaudadoSiigo2024) : '', // RECAUDADO SIIGO 2024
      contract ? emptyIfZero(contract.recaudadoSiigo2025) : '', // RECAUDADO SIIGO 2025
      emptyIfEmpty(client?.behavior),
      contract ? emptyIfEmpty(contract.juridicalRequirement) : '',
      contract ? stageLabel(contract.legalFollowUp?.stage) : '', // ETAPA JURIDICA
      contract?.pazYSalvo ? (contract.pazYSalvo.issued ? 'PAZ Y SALVO' : 'No') : '', // PAZ Y SALVO
      contract?.pazYSalvo?.issued && contract.pazYSalvo.date ? formatDate(contract.pazYSalvo.date) : '', // FECHA PAZ Y SALVO
      contract ? emptyIfEmpty(contract.observations) : (lot.status !== 'disponible' ? emptyIfEmpty(lot.reservationDetails) : ''),
    );

    exportData.push(rowArr);
    lotOfRow.set(rowArr, lot);
  }
  
  // Sort by Etapa, Manzana, Torre/Piso y Unidad
  const sortKeyOf = (row) => row.slice(1, identityColumns.length).map((x) => String(x === undefined || x === null ? '' : x)).join('|');
  exportData.sort((a, b) => sortKeyOf(a).localeCompare(sortKeyOf(b), undefined, { numeric: true }));

  // Define the headers exactly as requested
  const headers = [
    ...identityColumns, 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'CONTRATOS', 'CONTRATO FIRMADO', 'OTRO SI', 'NEGOCIACIÓN', 'PRECIO LOTE', 'VALOR TOTAL', 'VALOR M2', 'ASESOR', 'CEDULA ASESOR', 'TIPO DE DOCUMENTO', 'CEDULA', 'LUGAR DE EXPEDICIÓN', 'NOMBRE', 'DIRECCIÓN', 'CORREO ELECTRONICO', 'TELEFONO N1', 'TELEFONO N2', 'NUMERO DE CUOTAS ', 'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO', 'BONO', 'VALOR BONO', '# CUOTA INICIAL',
  ];
  for (let j = 1; j <= initialColumns; j++) {
    headers.push(`CUOTA INICIAL ${j}`, 'METODO DE PAGO');
  }
  headers.push('CUOTA INICIAL CONSOLIDADA', 'METODO DE PAGO');
  for (let j = 1; j <= regularCount; j++) {
    headers.push(`CUOTA #${j}`, 'METODO DE PAGO');
  }
  headers.push(
    'RECAUDADO', 'POR RECAUDAR', '% RECAUDO', ...SIIGO_HEADERS, 'Comportamiento Cliente', 'Proceso Juridico', 'ETAPA JURIDICA', 'PAZ Y SALVO', 'FECHA PAZ Y SALVO', 'OBSERVACIONES',
  );

  // `lots`: the unit of each row, in the order of the rows (the state of a reserved unit is not in its row)
  return { headers, rows: exportData, lots: exportData.map((row) => lotOfRow.get(row)) };
};

/**
 * Exports all data from the database to an Excel file
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 */
export const exportExcel = async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    console.log(`--- Iniciando Exportación Excel (Todos los lotes): Tenant ${tenantId}, Company ${companyId} ---`);
    const { headers, rows: exportData } = await portfolioExportTable({ tenantId, companyId });

    // 3. Create workbook and sheet
    console.log('Generando archivo XLSX con todos los lotes...');
    const worksheet = XLSX.utils.aoa_to_sheet([headers, ...exportData]);
    // The date columns hold Excel serial numbers: show them as dates, day first
    const dateColumns = ['FECHA CONTRATO (SELECCIONAR)', 'FECHA INICIO CUOTAS', 'FECHA PAZ Y SALVO'].map((h) => headers.indexOf(h));
    for (let r = 1; r <= exportData.length; r++) {
      dateColumns.forEach((c) => {
        const cell = worksheet[XLSX.utils.encode_cell({ r, c })];
        if (cell && cell.t === 'n') cell.z = EXCEL_DATE_FORMAT;
      });
    }
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Datos Exportados');
    
    // 4. Generate buffer. Compressed: a big project with long plans would pass the 10 MB the import accepts
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true });
    
    // 5. Send file with proper headers
    console.log('Enviando respuesta...');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=export-cobranza.xlsx');
    res.send(buffer);
    console.log('--- Exportación completada con éxito ---');
    
  } catch (error) {
    console.error('Export error:', stackForLog(error));
    res.status(500).json({ 
      success: false, 
      message: 'Error al exportar datos del sistema', 
      error: error.message, 
    });
  }
};



/** Initial quotas the template offers (the import reads as many CUOTA INICIAL columns as the file has). */
const TEMPLATE_INITIAL_QUOTAS = 5;

/** Columns of the plantilla de cobranza. ESTADO DEL LOTE replaces CONTRATOS (still read by the import). */
const portfolioTemplateHeaders = (identityColumns) => {
  const headers = [
    ...identityColumns, 'FECHA CONTRATO (SELECCIONAR)', 'AREA TOTAL', 'ESTADO DEL LOTE', 'CONTRATO FIRMADO', 'OTRO SI', 'NEGOCIACIÓN', 'PRECIO LOTE', 'VALOR TOTAL', 'VALOR M2',
    'ASESOR', 'CEDULA ASESOR', 'TIPO DE DOCUMENTO', 'CEDULA', 'LUGAR DE EXPEDICIÓN', 'NOMBRE', 'DIRECCIÓN', 'CORREO ELECTRONICO', 'TELEFONO N1', 'TELEFONO N2', 'NUMERO DE CUOTAS ',
    'FECHA INICIO CUOTAS', 'VALOR CUOTA', 'DIA DE PAGO', 'BONO', 'VALOR BONO', '# CUOTA INICIAL',
  ];
  for (let j = 1; j <= TEMPLATE_INITIAL_QUOTAS; j++) headers.push(`CUOTA INICIAL ${j}`, 'METODO DE PAGO');
  headers.push('CUOTA INICIAL CONSOLIDADA', 'METODO DE PAGO');
  for (let j = 1; j <= 30; j++) headers.push(`CUOTA #${j}`, 'METODO DE PAGO');
  const trailing = ['RECAUDADO', 'POR RECAUDAR', '% RECAUDO', ...SIIGO_HEADERS, 'Comportamiento Cliente', 'Proceso Juridico', 'PAZ Y SALVO', 'FECHA PAZ Y SALVO', 'OBSERVACIONES'];
  return [...headers, ...trailing];
};

/**
 * Generates an Excel template with headers for data import
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 */
export const downloadTemplate = async (req, res) => {
  try {
    // Define the headers exactly as in exportExcel
    const propertyType = normalizePropertyType(req.query.propertyType);
    const identityColumns = {
      lotes: ['', 'ETAPA', 'MANZANA', 'LOTE'],
      casas: ['', 'ETAPA', 'MANZANA', 'CASA'],
      apartamentos: ['', 'ETAPA', 'TORRE', 'PISO', 'APARTAMENTO'],
      locales: ['', 'ETAPA', 'LOCAL'],
    }[propertyType] || ['', 'ETAPA', 'MANZANA', 'LOTE'];
    const identitySample = {
      lotes: ['', 'Etapa 1', 'A', '5'],
      casas: ['', 'Etapa 1', 'A', '5'],
      apartamentos: ['', 'Etapa 1', 'A', '3', '301'],
      locales: ['', 'Centro Comercial Plaza', '102-1'],
    }[propertyType] || ['', 'Etapa 1', 'A', '5'];

    const headers = portfolioTemplateHeaders(identityColumns);

    // Sample data row: a signed sale (Vendido) with its advisor, two initial quotas and six quotas paid
    const sample = {
      'FECHA CONTRATO (SELECCIONAR)': '15-01-24', 'AREA TOTAL': 100, 'ESTADO DEL LOTE': 'Vendido', 'CONTRATO FIRMADO': 'Si', 'NEGOCIACIÓN': 'Crédito Directo',
      'PRECIO LOTE': 26000000, 'VALOR TOTAL': 25000000, 'VALOR M2': 250000, ASESOR: 'Asesor 1', 'CEDULA ASESOR': '1020304050', 'TIPO DE DOCUMENTO': 'Cédula de ciudadanía', CEDULA: '12345678',
      'LUGAR DE EXPEDICIÓN': 'Bogotá', NOMBRE: 'Juan Pérez', 'DIRECCIÓN': 'Calle 123', 'CORREO ELECTRONICO': 'juan@email.com', 'TELEFONO N1': '3101234567',
      'NUMERO DE CUOTAS ': 24, 'FECHA INICIO CUOTAS': '01-02-24', 'VALOR CUOTA': 791666.67, 'DIA DE PAGO': 5, BONO: 'Bono 1', 'VALOR BONO': 500000,
      '# CUOTA INICIAL': 2, 'RECAUDADO': 10750000, 'POR RECAUDAR': 14250000, '% RECAUDO': '43%', 'Comportamiento Cliente': 'Excelente',
      'PAZ Y SALVO': 'No', OBSERVACIONES: 'Cliente puntual',
    };
    const row = headers.map((h) => (sample[h] === undefined ? '' : sample[h]));
    identitySample.forEach((value, i) => { row[i] = value; });
    const putQuota = (header, value, method) => {
      const idx = headers.indexOf(header);
      row[idx] = value;
      row[idx + 1] = method;
    };
    putQuota('CUOTA INICIAL 1', 3000000, 'Transferencia');
    putQuota('CUOTA INICIAL 2', 3000000, 'Efectivo');
    for (let j = 1; j <= 6; j++) putQuota(`CUOTA #${j}`, 791666.67, 'Efectivo');

    // Create workbook and sheets
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([headers, row]), 'Plantilla Importación');

    // Generate buffer
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    
    // Send file
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=plantilla-cobranza.xlsx');
    res.send(buffer);
    
  } catch (error) {
    console.error('Template error:', stackForLog(error));
    res.status(500).json({ 
      success: false, 
      message: 'Error al generar la plantilla', 
      error: error.message, 
    });
  }
};

/**
 * Generates an Excel template with headers for lot-only data import
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 */
export const downloadLotsOnlyTemplate = async (req, res) => {
  try {
    const propertyType = req.query.propertyType || 'lotes';
    
    let headers, row;
    switch (propertyType) {
      case 'apartamentos':
        headers = ['Etapa', 'Torre', 'Piso', 'Apartamento', 'Area', 'Valor Metro Cuadrado'];
        row = ['Etapa 1', 'A', '3', '301', 65, 4500000];
        break;
      case 'casas':
        headers = ['Etapa', 'Manzana', 'Casa', 'Area', 'Valor Metro Cuadrado'];
        row = ['Etapa 1', 'A', '5', 120, 3750000];
        break;
      case 'locales':
        headers = ['Etapa', 'Local', 'Area', 'Valor Metro Cuadrado'];
        row = ['Centro Comercial Plaza', '102-1', 45, 6000000];
        break;
      default: // lotes
        headers = ['Etapa', 'Manzana', 'Lote', 'Area', 'Valor Metro Cuadrado'];
        row = ['Etapa 1', 'A', '5', 120, 375000];
        break;
    }
    
    const templateData = [headers, row];

    const worksheet = XLSX.utils.aoa_to_sheet(templateData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Plantilla Inventario');
    
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    
    const labelMap = { lotes: 'lotes', casas: 'casas', apartamentos: 'apartamentos', locales: 'locales' };
    const fileName = `plantilla-${labelMap[propertyType] || 'inventario'}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=${fileName}`);
    res.send(buffer);
  } catch (error) {
    console.error('Template error:', stackForLog(error));
    res.status(500).json({ 
      success: false, 
      message: 'Error al generar la plantilla de lotes', 
      error: error.message, 
    });
  }
};

/**
 * Parses an Excel file containing only lot details for new projects
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 */
export const importLotsOnly = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No se subió ningún archivo' });
    }

    const { tenantId, companyId } = req.user;

    const company = await Company.findById(companyId).select('name propertyType');
    if (!company) {
      return res.status(404).json({ success: false, message: 'Empresa no encontrada' });
    }
    const companyPropertyType = normalizePropertyType(company.propertyType);

    // Read workbook from buffer
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    
    // Convert to JSON for processing rows
    const data = XLSX.utils.sheet_to_json(sheet, { defval: null });

    let summary = {
      totalRows: data.length,
      lotsCreated: 0,
      lotsUpdated: 0,
      rowsProcessed: 0,
      rowsSkipped: 0,
      duplicatesInFile: 0,
      archivedSkipped: 0,
    };

    let errors = [];
    let warnings = [];

    const getVal = (row, keyName) => {
      const keys = Object.keys(row);
      const targetClean = keyName.toLowerCase().replace(/\s+/g, ' ').trim();
      
      const exactKey = keys.find((k) => {
        const kClean = k.toLowerCase().replace(/\s+/g, ' ').trim();
        return kClean === targetClean;
      });
      
      if (exactKey) return row[exactKey];

      const prefixKey = keys.find((k) => {
        const kClean = k.toLowerCase().replace(/\s+/g, ' ').trim();
        return kClean.startsWith(targetClean + '.');
      });
      
      return prefixKey ? row[prefixKey] : undefined;
    };

    const getValMulti = (row, ...keys) => {
      for (const key of keys) {
        const val = getVal(row, key);
        if (val !== undefined && val !== null && val !== '') return val;
      }
      return undefined;
    };

    // Load existing lots for duplicate prevention
    const existingLots = await Lot.find({ tenantId, companyId });
    const lotMap = new Map();
    existingLots.forEach((l) => {
      const ref = (l.reference || '').toString().trim().toLowerCase();
      const nom = (l.nomenclature || '').toString().trim().toLowerCase();
      const key = `${ref}|${nom}`;
      lotMap.set(key, l);

      const s = (l.stage || '').toString().trim().toLowerCase();
      const m = (l.manzana || '').toString().trim().toLowerCase();
      const num = (l.lotNumber || '').toString().trim().toLowerCase();
      const tw = (l.tower || '').toString().trim().toLowerCase();
      const fl = (l.floor || '').toString().trim().toLowerCase();
      lotMap.set(`${s}|${m}|${tw}|${fl}|${num}`, l);

      lotMap.set(buildUnitKey(l.propertyType || companyPropertyType, {
        stage: l.stage,
        manzana: l.manzana,
        tower: l.tower,
        floor: l.floor,
        lotNumber: l.lotNumber,
      }), l);
    });

    const lotOps = [];
    const seenUnitKeys = new Map();

    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      const rowNum = i + 2;

      try {
        const rowTypeRaw = getValMulti(row, 'TIPO', 'Tipo', 'TIPO PROPIEDAD', 'TIPO DE INMUEBLE', 'TIPO_INMUEBLE', 'tipo');
        const rowType = rowTypeRaw ? normalizePropertyType(rowTypeRaw, companyPropertyType) : companyPropertyType;
        if (rowTypeRaw && rowType !== companyPropertyType) {
          errors.push(`Fila ${rowNum}: el tipo "${rowTypeRaw}" no coincide con el tipo del proyecto (${companyPropertyType}).`);
          summary.rowsSkipped++;
          summary.rowsProcessed++;
          continue;
        }

        const stage = getValMulti(row, 'Etapa', 'stage', 'etapa', 'Etapa (Stage)')?.toString().trim() || 'Desconocida';
        // «Mz A» or «Lote 5» in the cell keep only «A» and «5»: the label is added when shown
        const manzana = stripFieldPrefix(getValMulti(row, 'Manzana', 'block', 'manzana', 'Manzana (Block)'), 'manzana');
        const lotNumber = stripFieldPrefix(getValMulti(row, 'Lote', 'lote', 'lot', 'lotNumber', 'Número de lote', 'Número', 'Apartamento', 'Local', 'Casa'), 'unit') || undefined;
        const tower = stripFieldPrefix(getValMulti(row, 'Torre', 'tower'), 'tower');
        const floor = stripFieldPrefix(getValMulti(row, 'Piso', 'floor'), 'floor');

        const identity = { stage, manzana, tower, floor, lotNumber };
        const missing = missingIdentityFields(companyPropertyType, identity);
        if (!lotNumber || missing.length > 0) {
          const missingLabels = (missing.length > 0 ? missing : ['lotNumber']).map((f) => identityFieldLabel(companyPropertyType, f));
          errors.push(`Fila ${rowNum}: faltan columnas obligatorias (${missingLabels.join(', ')}).`);
          summary.rowsSkipped++;
          summary.rowsProcessed++;
          continue;
        }

        let price = parseNumStringWithLocalization(getValMulti(row, 'Valor', 'precio', 'price', 'Valor del lote', 'Valor predio', 'Valor del lote o predio'));
        const area = parseNumStringWithLocalization(getValMulti(row, 'Area', 'área', 'area', 'Área (m²)'));
        const pricePerM2 = parseNumStringWithLocalization(getValMulti(row, 'Valor Metro Cuadrado', 'Valor por metro cuadrado', 'Valor M2', 'pricePerM2', 'Valor metro cuadrado'));

        if (area > 0 && pricePerM2 > 0) {
          price = area * pricePerM2;
        }

        if (!(area > 0)) {
          errors.push(`Fila ${rowNum}: el área debe ser mayor a 0.`);
          summary.rowsSkipped++;
          summary.rowsProcessed++;
          continue;
        }

        const unitKey = buildUnitKey(companyPropertyType, identity);
        if (seenUnitKeys.has(unitKey)) {
          errors.push(`Fila ${rowNum}: duplicado en el archivo, ya aparece en la fila ${seenUnitKeys.get(unitKey)} (${buildNomenclature(companyPropertyType, identity)}).`);
          summary.duplicatesInFile++;
          summary.rowsProcessed++;
          continue;
        }
        seenUnitKeys.set(unitKey, rowNum);

        const nomenclature = buildNomenclature(companyPropertyType, identity);
        const reference = `${stage}-${manzana || tower || '0'}-${lotNumber}`;

        const refClean = reference.toLowerCase();
        const nomClean = nomenclature.toLowerCase();
        const lotKey = `${refClean}|${nomClean}`;
        const naturalKey = `${stage.toLowerCase()}|${manzana.toLowerCase()}|${tower.toLowerCase()}|${floor.toLowerCase()}|${lotNumber.toLowerCase()}`;

        let lot = lotMap.get(unitKey) || lotMap.get(lotKey) || lotMap.get(naturalKey);

        if (lot && lot.isDeleted) {
          warnings.push(`Fila ${rowNum}: el inmueble "${lot.nomenclature || lotNumber}" está archivado; se omite (restáurelo o elimínelo primero).`);
          summary.archivedSkipped++;
          summary.rowsProcessed++;
          continue;
        }

        const lotData = {
          stage,
          manzana,
          nomenclature,
          lotNumber,
          reference,
          propertyType: companyPropertyType,
          unitKey,
          area,
          ...(price > 0 && { price }),
          status: lot?.status || 'disponible',
          ...(tower && { tower }),
          ...(floor && { floor }),
          tenantId,
          companyId,
          excelRowId: rowNum,
        };

        if (!lot) {
          const newId = new mongoose.Types.ObjectId();
          lot = { ...lotData, _id: newId, isDeleted: false };
          lotMap.set(unitKey, lot);
          lotMap.set(lotKey, lot);
          lotOps.push({
            insertOne: { document: lot },
          });
          summary.lotsCreated++;
        } else {
          lotOps.push({
            updateOne: {
              filter: { _id: lot._id },
              update: { $set: lotData },
            },
          });
          summary.lotsUpdated++;
        }

        summary.rowsProcessed++;
      } catch (err) {
        console.error(`Error processing lot row ${rowNum}:`, stackForLog(err));
        errors.push(`Fila ${rowNum}: ${err.message}`);
      }
    }

    if (lotOps.length > 0) {
      await Lot.bulkWrite(lotOps);
    }

    res.status(200).json({
      success: true,
      message: 'Carga masiva de lotes completada con éxito',
      summary,
      errors,
      warnings,
    });
  } catch (error) {
    console.error('Import lots error:', stackForLog(error));
    res.status(500).json({
      success: false,
      message: 'Error al procesar el archivo de lotes',
      error: error.message,
    });
  }
};


/**
 * The columns «Actualizar columnas» can change.
 * GET /import/update-columns
 */
export const getUpdatableColumns = (req, res) => {
  res.status(200).json({ success: true, data: { columns: columnCatalog() } });
};

/**
 * «Actualizar columnas desde un archivo ya importado»: matches each row of the portfolio file to its
 * lot and contract in force and changes only the chosen columns (columnUpdate.service.js).
 * `?dryRun=true` answers the preview (changes per column, samples by lot, unmatched rows and the
 * advisors of the file with the project's advisors) and writes nothing.
 * POST /import/update-columns  multipart: file, columns, clearEmpty?, advisorMapping?
 */
export const updateColumnsFromFile = async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No se subió ningún archivo' });
    const { tenantId, companyId } = req.user;
    const dryRun = req.query.dryRun === 'true';
    const options = parseColumnUpdateOptions(req.body);
    const plan = await planColumnUpdate({ buffer: req.file.buffer, tenantId, companyId, ...options, req });
    if (dryRun) {
      return res.status(200).json({ success: true, dryRun: true, message: 'Vista previa: no se guardó nada', data: planResponse(plan) });
    }
    const result = await applyColumnUpdate({
      plan, tenantId, companyId, columns: options.columns, clearEmpty: options.clearEmpty, fileName: req.file.originalname, req,
    });
    if (result.contractsChanged) await rememberProjectData(req.user, { data: 'real' });
    return res.status(200).json({
      success: true,
      message: result.contractsChanged ? `Se actualizaron ${result.contractsChanged} contratos` : 'No había cambios para guardar',
      data: { ...planResponse(plan), ...result },
    });
  } catch (error) {
    return next(error);
  }
};

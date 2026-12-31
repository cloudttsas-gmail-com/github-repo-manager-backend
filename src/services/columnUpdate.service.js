import mongoose from 'mongoose';
import XLSX from 'xlsx';
import Client from '../models/Client.js';
import Company from '../models/Company.js';
import Contract, { NOT_TERMINATED } from '../models/Contract.js';
import Lot from '../models/Lot.js';
import User from '../models/User.js';
import UserCompany from '../models/UserCompany.js';
import AppError from '../utils/AppError.js';
import { logAudit } from '../utils/auditLogger.js';
import { normalizePropertyType } from '../utils/propertyIdentifier.js';
import { normalizeDocumentNumber } from '../utils/teamProfile.js';
import {
  buyerDocumentOf, buildLotIndex, findLot, getVal, getValMulti, isBlank, parseBehavior, parseIdentity, parsePazYSalvo, plain, portfolioSheetName, yesNo,
} from '../utils/portfolioSheet.js';
import { bogotaDay } from './statementSummary.service.js';
import { SELLER_COMMISSION_FAILED, syncCommissionSeller } from './commission.service.js';
import { stackForLog } from '../utils/logPrivacy.js';
import { cleanDocumentNumber } from '../utils/identityDocument.js';

/**
 * «Actualizar columnas»: upload again a portfolio file that was already imported (plantilla de
 * cobranza v2) and change only the chosen columns of the contracts it matches
 * (planes/2026-12-11-importacion-marbella-terminaciones-asesores.md, part 5).
 *
 * Each row finds its lot like the import does (unit key or reference|nomenclature) and the lot's
 * contract in force (never a terminated one). Rows without a match are reported, never created.
 * An empty cell leaves the value as it is, unless the column is in `clearEmpty`.
 */

const SAMPLE_SIZE = 20;
const SELLER_ROLES = ['vendedor', 'ejecutivo_comercial'];

const text = (value) => (isBlank(value) ? undefined : String(value).trim());
const day = (date) => (date ? bogotaDay(date) : null);
const LEGAL_LABELS = { firmado: 'Firmado', sin_firmar: 'Sin firmar', con_otrosi: 'Firmado con otrosí' };

/** A column that copies the text of a cell (as `parse` reads it) into a field of the contract or of the buyer. */
const textColumn = ({ key, label, headers, target, field, parse = text }) => ({
  key,
  label,
  headers,
  target,
  clearable: true,
  read: (row) => {
    const value = parse(getValMulti(row, ...headers));
    return value === undefined ? undefined : { value };
  },
  current: (ctx) => ctx[target]?.[field] || null,
  same: (a, b) => (a || null) === (b || null),
  show: (value) => value || '',
  write: (value) => (value ? { $set: { [field]: value } } : { $unset: { [field]: '' } }),
});

/**
 * The columns «Actualizar columnas» can change. To support another one, add it here: `read` turns a
 * row into `{ value }` (undefined when the cell is empty, `{ warning }` when it can't be read),
 * `current` gives the stored value, `same` compares them, `show` writes one for people and `write`
 * gives the update of the contract (or of the buyer, `target: 'client'`; null clears it).
 */
export const UPDATABLE_COLUMNS = [
  {
    key: 'advisor',
    label: 'Asesor',
    headers: ['ASESOR', 'CEDULA ASESOR'],
    target: 'contract',
    // Never cleared from here: an advisor is changed with a mapping, as in «Vincular asesor»
    clearable: false,
    read: (row) => {
      const name = text(getValMulti(row, 'ASESOR', 'COMERCIAL'));
      const rawDocument = getVal(row, 'CEDULA ASESOR');
      const documentNumber = isBlank(rawDocument) ? '' : normalizeDocumentNumber(rawDocument);
      if (!name && !documentNumber) {
        return isBlank(rawDocument) ? undefined : { warning: `la cédula del asesor «${String(rawDocument).trim()}» no es válida` };
      }
      const key = documentNumber ? `doc:${documentNumber}` : `name:${plain(name)}`;
      return { value: { key, name: name || '', documentNumber: documentNumber || '' } };
    },
  },
  {
    key: 'pazYSalvo',
    label: 'Paz y salvo',
    headers: ['PAZ Y SALVO', 'FECHA PAZ Y SALVO'],
    target: 'contract',
    clearable: true,
    read: (row) => {
      const paz = parsePazYSalvo(row);
      if (paz.warning) return { warning: paz.warning };
      if (!paz.pazYSalvo) return undefined;
      return { value: { issued: paz.pazYSalvo.issued, date: day(paz.pazYSalvo.date) } };
    },
    current: ({ contract }) => (contract.pazYSalvo ? { issued: Boolean(contract.pazYSalvo.issued), date: day(contract.pazYSalvo.date) } : null),
    // «PAZ Y SALVO» without a date keeps the date already registered
    same: (a, b) => (!a && !b) || Boolean(a && b && a.issued === b.issued && (!a.issued || !a.date || a.date === b.date)),
    show: (value) => {
      if (!value) return '';
      if (!value.issued) return 'No';
      return value.date ? `Paz y salvo (${value.date.split('-').reverse().join('/')})` : 'Paz y salvo';
    },
    write: (value, { req }) => {
      if (!value) return { $unset: { pazYSalvo: '' } };
      return {
        $set: {
          pazYSalvo: {
            issued: value.issued,
            ...(value.issued && value.date ? { date: new Date(`${value.date}T12:00:00-05:00`) } : {}),
            updatedBy: req?.user?.userId,
            updatedByName: req?.user?.fullName,
            updatedAt: new Date(),
          },
        },
      };
    },
  },
  {
    key: 'legalStatus',
    label: 'Contrato firmado',
    headers: ['CONTRATO FIRMADO'],
    target: 'contract',
    clearable: true,
    read: (row) => {
      const raw = getVal(row, 'CONTRATO FIRMADO');
      if (isBlank(raw)) return undefined;
      const signed = yesNo(raw);
      if (signed === undefined) return { warning: `CONTRATO FIRMADO «${String(raw).trim()}» no se entiende (usa Si o No)` };
      return { value: signed ? 'firmado' : 'sin_firmar' };
    },
    current: ({ contract }) => contract.legalStatus || null,
    // A contract signed with an otrosí is signed: «Si» does not take the otrosí away
    same: (a, b) => (a || null) === (b || null) || (a === 'firmado' && b === 'con_otrosi'),
    show: (value) => LEGAL_LABELS[value] || '',
    write: (value) => (value ? { $set: { legalStatus: value } } : { $unset: { legalStatus: '' } }),
  },
  textColumn({
    key: 'juridicalRequirement', label: 'Proceso jurídico', headers: ['Proceso Juridico', 'REQUERIMIENTO JURIDICO'], target: 'contract', field: 'juridicalRequirement',
  }),
  textColumn({ key: 'observations', label: 'Observaciones', headers: ['OBSERVACIONES'], target: 'contract', field: 'observations' }),
  textColumn({
    key: 'behavior', label: 'Comportamiento del cliente', headers: ['COMPORTAMIENTO CLIENTE'], target: 'client', field: 'behavior', parse: parseBehavior,
  }),
];

const COLUMN_BY_KEY = new Map(UPDATABLE_COLUMNS.map((c) => [c.key, c]));

/** The supported columns as the panel lists them. */
export const columnCatalog = () => UPDATABLE_COLUMNS.map(({ key, label, headers, clearable }) => ({ key, label, headers, clearable }));

/** A list parameter: a JSON array or comma-separated keys. */
const parseList = (value) => {
  if (Array.isArray(value)) return value.map(String);
  if (isBlank(value)) return [];
  const raw = String(value).trim();
  if (raw.startsWith('[')) {
    try {
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list.map(String) : [];
    } catch {
      throw new AppError('La lista de columnas no es válida', 400);
    }
  }
  return raw.split(',').map((k) => k.trim()).filter(Boolean);
};

/** The advisor mapping: { valueKey: sellerId | null («No cambiar») }. */
const parseMapping = (value) => {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    const mapping = JSON.parse(String(value));
    return mapping && typeof mapping === 'object' && !Array.isArray(mapping) ? mapping : null;
  } catch {
    throw new AppError('La correspondencia de asesores no es válida', 400);
  }
};

/** Reads the request's options: columns (required), clearEmpty and advisorMapping. */
export const parseColumnUpdateOptions = (body = {}) => {
  const columns = [...new Set(parseList(body.columns))];
  if (columns.length === 0) throw new AppError('Elige al menos una columna para actualizar', 400);
  const unknown = columns.filter((k) => !COLUMN_BY_KEY.has(k));
  if (unknown.length) throw new AppError(`Columna no soportada: ${unknown.join(', ')}`, 400);
  const clearEmpty = parseList(body.clearEmpty).filter((k) => columns.includes(k) && COLUMN_BY_KEY.get(k)?.clearable);
  return { columns, clearEmpty, advisorMapping: parseMapping(body.advisorMapping) };
};

/** The rows of the portfolio sheet. */
const readPortfolioRows = (buffer) => {
  let workbook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  } catch {
    throw new AppError('No se pudo leer el archivo: sube el Excel de la cartera', 400);
  }
  const sheetName = portfolioSheetName(workbook);
  return XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: null });
};

/** The members the advisors of the file can be matched to: the project's sellers, plus the team members with a cédula in the file. */
const advisorOptions = async ({ tenantId, companyId, documents }) => {
  const memberships = await UserCompany.find({ tenantId, companyId, role: { $in: SELLER_ROLES } }).select('userId').lean();
  const members = await User.find({
    tenantId,
    status: 'active',
    role: { $ne: 'cliente' },
    $or: [
      { _id: { $in: memberships.map((m) => m.userId) }, role: { $in: SELLER_ROLES } },
      ...(documents.length ? [{ documentNumber: { $in: documents } }] : []),
    ],
  }).select('_id role documentNumber accountId').populate('accountId', 'fullName noAccess').lean();
  return members
    .filter((m) => m.accountId)
    .map((m) => ({
      id: String(m._id),
      fullName: m.accountId.fullName || '',
      documentNumber: m.documentNumber || '',
      role: m.role,
      noAccess: Boolean(m.accountId.noAccess),
    }))
    .sort((a, b) => a.fullName.localeCompare(b.fullName, 'es'));
};

/**
 * Reads the file and works out every change, writing nothing (the preview, and the plan the apply
 * runs). `advisorMapping` says which member each advisor value of the file becomes; a value it does
 * not name takes the suggestion (same cédula, else the same name), and null means «No cambiar».
 */
export const planColumnUpdate = async ({ buffer, tenantId, companyId, columns, clearEmpty = [], advisorMapping = null, req }) => {
  const company = await Company.findById(companyId).select('propertyType');
  if (!company) throw new AppError('Proyecto no encontrado', 404);
  const propertyType = normalizePropertyType(company.propertyType);
  const rows = readPortfolioRows(buffer);

  const selected = columns.map((k) => COLUMN_BY_KEY.get(k));
  const header = rows[0] || {};
  const [lots, contracts] = await Promise.all([
    Lot.find({ tenantId, companyId, isDeleted: { $ne: true } }).select('_id stage manzana tower floor lotNumber reference nomenclature propertyType status sellerId').lean(),
    Contract.find({ tenantId, companyId, status: NOT_TERMINATED })
      .select('_id lot client sellerId commercial pazYSalvo legalStatus juridicalRequirement observations totalValue initialQuotaPercentage')
      .populate('client', 'idNumber behavior')
      .lean(),
  ]);
  const lotIndex = buildLotIndex(lots, propertyType);
  const contractsByLot = new Map();
  contracts.forEach((c) => {
    const list = contractsByLot.get(String(c.lot)) || [];
    list.push(c);
    contractsByLot.set(String(c.lot), list);
  });

  const summary = { totalRows: rows.length, matchedRows: 0, unmatchedRows: 0, rowsWithoutSale: 0, rowsSkipped: 0, duplicateRows: 0 };
  const unmatched = [];
  const warnings = [];
  const matches = []; // { rowNum, row, lot, contract }
  const rowOfContract = new Map();

  rows.forEach((row, i) => {
    const rowNum = i + 2;
    const unit = parseIdentity(row, propertyType, rowNum);
    if (!unit) {
      summary.rowsSkipped++;
      return;
    }
    const lot = findLot(lotIndex, unit);
    const cedula = buyerDocumentOf(row).idNumber;
    const hasBuyer = Boolean(cedula || text(getValMulti(row, 'CLIENTE', 'NOMBRE')));
    const miss = (reason) => {
      summary.unmatchedRows++;
      unmatched.push({ row: rowNum, lot: lot?.nomenclature || unit.nomenclature, reason });
    };
    if (!lot) return miss('El lote no existe en el proyecto');
    const inForce = contractsByLot.get(String(lot._id)) || [];
    if (inForce.length === 0) {
      if (hasBuyer) return miss('El lote no tiene un contrato vigente');
      summary.rowsWithoutSale++;
      return undefined;
    }
    const contract = inForce.length === 1 ? inForce[0] : inForce.find((c) => cedula && cleanDocumentNumber(c.client?.idNumber) === cedula);
    if (!contract) return miss('El lote tiene varios contratos vigentes y la cédula del comprador no coincide con ninguno');
    // A row of another buyer (the lot was sold again) never changes the contract in force
    if (cedula && contract.client?.idNumber && cleanDocumentNumber(contract.client.idNumber) !== cedula && !contract.client.idNumber.startsWith('SIN_CEDULA')) {
      return miss('La cédula del comprador no coincide con la del contrato vigente');
    }
    const seen = rowOfContract.get(String(contract._id));
    if (seen) {
      summary.duplicateRows++;
      warnings.push(`Fila ${rowNum}: el lote ${lot.nomenclature} ya está en la fila ${seen}; se usa esa fila`);
      return undefined;
    }
    rowOfContract.set(String(contract._id), rowNum);
    summary.matchedRows++;
    matches.push({ rowNum, row, lot, contract, client: contract.client });
    return undefined;
  });

  // Advisors: the distinct values of the file, side by side with the members they can become
  const advisorColumn = columns.includes('advisor') ? COLUMN_BY_KEY.get('advisor') : null;
  const advisorValues = new Map();
  if (advisorColumn) {
    matches.forEach((m) => {
      const read = advisorColumn.read(m.row);
      m.advisor = read;
      if (!read?.value) return;
      const entry = advisorValues.get(read.value.key) || { ...read.value, contracts: 0 };
      if (!entry.name && read.value.name) entry.name = read.value.name;
      entry.contracts++;
      advisorValues.set(read.value.key, entry);
    });
  }
  const documents = [...advisorValues.values()].map((v) => v.documentNumber).filter(Boolean);
  const options = advisorColumn ? await advisorOptions({ tenantId, companyId, documents }) : [];
  const optionById = new Map(options.map((o) => [o.id, o]));
  const sellerNames = new Map(options.map((o) => [o.id, o.fullName]));
  if (advisorColumn) {
    // Names of the advisors the contracts have today, for the preview
    const currentIds = [...new Set(matches.map((m) => m.contract.sellerId && String(m.contract.sellerId)).filter((id) => id && !sellerNames.has(id)))];
    if (currentIds.length) {
      (await User.find({ _id: { $in: currentIds }, tenantId }).select('accountId').populate('accountId', 'fullName').lean())
        .forEach((u) => sellerNames.set(String(u._id), u.accountId?.fullName || 'Asesor'));
    }
  }
  const advisors = [...advisorValues.values()].map((v) => {
    let suggested = v.documentNumber ? options.find((o) => o.documentNumber === v.documentNumber) : null;
    let matchedBy = suggested ? 'documentNumber' : null;
    if (!suggested && v.name) {
      const byName = options.filter((o) => plain(o.fullName) === plain(v.name));
      if (byName.length === 1) [suggested, matchedBy] = [byName[0], 'name'];
    }
    const mapped = advisorMapping && Object.prototype.hasOwnProperty.call(advisorMapping, v.key);
    let sellerId = mapped ? (advisorMapping[v.key] ? String(advisorMapping[v.key]) : null) : (suggested?.id || null);
    if (sellerId && !optionById.has(sellerId)) {
      warnings.push(`El asesor elegido para «${v.name || v.documentNumber}» no es un asesor activo del proyecto; no se cambia`);
      sellerId = null;
    }
    return { ...v, suggestedSellerId: suggested?.id || null, matchedBy, sellerId };
  }).sort((a, b) => b.contracts - a.contracts || a.name.localeCompare(b.name, 'es'));
  const sellerOfValue = new Map(advisors.map((a) => [a.key, a.sellerId]));
  const advisorNameOfValue = new Map(advisors.map((a) => [a.key, a.name]));

  // Changes, column by column
  const stats = new Map(selected.map((c) => [c.key, {
    key: c.key, label: c.label, present: c.headers.some((h) => getVal(header, h) !== undefined), clearEmpty: clearEmpty.includes(c.key),
    changes: 0, cleared: 0, unchanged: 0, empty: 0, notMapped: 0, unreadable: 0, samples: [],
  }]));
  const changes = []; // { contract, lot, client, rowNum, set: { contract, client, lot }, columns: [] }
  const clientValues = new Map(); // clientId → { value, rowNum } of a buyer column
  matches.forEach((m) => {
    const change = { contractId: m.contract._id, lotId: m.lot._id, clientId: m.client?._id, rowNum: m.rowNum, lot: m.lot, contract: m.contract, contractUpdate: {}, clientUpdate: {}, sellerId: null, columns: [] };
    const ctx = { contract: m.contract, client: m.client || {}, lot: m.lot };
    const merge = (target, update) => {
      Object.entries(update).forEach(([op, fields]) => { target[op] = { ...(target[op] || {}), ...fields }; });
    };
    selected.forEach((column) => {
      const stat = stats.get(column.key);
      const sample = (from, to) => {
        if (stat.samples.length < SAMPLE_SIZE) stat.samples.push({ row: m.rowNum, lot: m.lot.nomenclature, from, to });
      };
      if (column.key === 'advisor') {
        const read = m.advisor;
        if (read?.warning) {
          stat.unreadable++;
          warnings.push(`Fila ${m.rowNum}: ${read.warning}`);
          return;
        }
        if (!read?.value) {
          stat.empty++;
          return;
        }
        const sellerId = sellerOfValue.get(read.value.key);
        if (!sellerId) {
          stat.notMapped++;
          return;
        }
        const current = m.contract.sellerId ? String(m.contract.sellerId) : null;
        if (current === sellerId) {
          stat.unchanged++;
          return;
        }
        stat.changes++;
        sample(current ? sellerNames.get(current) || 'Asesor' : '', sellerNames.get(sellerId) || '');
        change.sellerId = sellerId;
        const name = advisorNameOfValue.get(read.value.key);
        merge(change.contractUpdate, { $set: { sellerId: new mongoose.Types.ObjectId(sellerId), ...(name ? { commercial: name } : {}) } });
        change.columns.push('advisor');
        return;
      }
      const read = column.read(m.row);
      if (read?.warning) {
        stat.unreadable++;
        warnings.push(`Fila ${m.rowNum}: ${read.warning}`);
        return;
      }
      if (column.target === 'client' && !m.client) return;
      let next;
      if (!read) {
        stat.empty++;
        if (!stat.clearEmpty) return;
        next = null;
      } else {
        next = read.value;
      }
      if (column.target === 'client') {
        // A buyer with several contracts in the file: the first row decides
        const key = `${column.key}|${m.client._id}`;
        const previous = clientValues.get(key);
        if (previous) {
          if (!column.same(previous.value, next)) warnings.push(`Fila ${m.rowNum}: el comprador ya tiene otro ${column.label.toLowerCase()} en la fila ${previous.rowNum}; se usa esa fila`);
          return;
        }
        clientValues.set(key, { value: next, rowNum: m.rowNum });
      }
      const current = column.current(ctx);
      if (column.same(next, current)) {
        stat.unchanged++;
        return;
      }
      if (next === null) stat.cleared++;
      else stat.changes++;
      sample(column.show(current), column.show(next));
      merge(column.target === 'client' ? change.clientUpdate : change.contractUpdate, column.write(next, { req }));
      change.columns.push(column.key);
    });
    if (change.columns.length) changes.push(change);
  });

  return {
    summary: { ...summary, contractsToChange: changes.length },
    columns: [...stats.values()],
    unmatched,
    warnings,
    advisors: advisorColumn ? { values: advisors, options } : null,
    changes,
  };
};

/** What the panel gets from a plan: everything but the internal list of updates. */
export const planResponse = ({ changes: _changes, ...plan }) => plan;

/**
 * Writes a plan in one transaction (contracts, their lots' advisor and the buyers) with its audit
 * entry. A new advisor then goes through the commission like «Vincular asesor» (syncCommissionSeller),
 * after the transaction: a commission that cannot be updated is reported, never undoes the change.
 */
export const applyColumnUpdate = async ({ plan, tenantId, companyId, columns, clearEmpty, fileName, req }) => {
  const contractOps = [];
  const clientOps = [];
  const lotOps = [];
  plan.changes.forEach((c) => {
    if (Object.keys(c.contractUpdate).length) {
      contractOps.push({ updateOne: { filter: { _id: c.contractId, tenantId, companyId, status: NOT_TERMINATED }, update: c.contractUpdate } });
    }
    if (Object.keys(c.clientUpdate).length) {
      clientOps.push({ updateOne: { filter: { _id: c.clientId, tenantId, companyId }, update: c.clientUpdate } });
    }
    // As «Vincular asesor»: the lot carries the advisor when it is sold
    if (c.sellerId && c.lot.status === 'vendido') {
      lotOps.push({ updateOne: { filter: { _id: c.lotId, tenantId, companyId }, update: { $set: { sellerId: new mongoose.Types.ObjectId(c.sellerId) } } } });
    }
  });

  const counts = Object.fromEntries(plan.columns.map((c) => [c.key, { changes: c.changes, cleared: c.cleared }]));
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      if (contractOps.length) await Contract.bulkWrite(contractOps, { session });
      if (clientOps.length) await Client.bulkWrite(clientOps, { session });
      if (lotOps.length) await Lot.bulkWrite(lotOps, { session });
      await logAudit(req, {
        action: 'UPDATE_COLUMNS_FROM_FILE',
        module: 'IMPORT',
        targetId: companyId,
        details: {
          fileName,
          columns,
          clearEmpty,
          matchedRows: plan.summary.matchedRows,
          unmatchedRows: plan.summary.unmatchedRows,
          contractsChanged: plan.changes.length,
          counts,
          ...(plan.advisors ? { advisorMapping: plan.advisors.values.map((a) => ({ name: a.name, documentNumber: a.documentNumber, sellerId: a.sellerId, contracts: a.contracts })) } : {}),
        },
        session,
      });
    });
  } finally {
    await session.endSession();
  }

  const commissionWarnings = [];
  for (const c of plan.changes.filter((x) => x.sellerId)) {
    try {
      const warning = await syncCommissionSeller({ contract: { ...c.contract, sellerId: c.sellerId }, sellerId: c.sellerId, tenantId, companyId });
      if (warning) commissionWarnings.push({ lot: c.lot.nomenclature, warning });
    } catch (error) {
      console.error('[UPDATE_COLUMNS][COMMISSION]', stackForLog(error));
      commissionWarnings.push({ lot: c.lot.nomenclature, warning: SELLER_COMMISSION_FAILED });
    }
  }
  return { contractsChanged: plan.changes.length, commissionWarnings };
};

import express from 'express';
import mongoose from 'mongoose';
import Client from '../models/Client.js';
import Contract, { CONTRACT_TERMINATED, NOT_TERMINATED } from '../models/Contract.js';
import { protect, checkPermission } from '../middleware/auth.js';
import { PERMISSIONS, hasPermission } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { logAudit } from '../utils/auditLogger.js';

import Quota from '../models/Quota.js';
import UserAccount from '../models/UserAccount.js';
import User from '../models/User.js';
import { publicLinkUrl } from '../utils/publicLinks.js';
import { buildStatementSummary, withLateInterest } from '../services/statementSummary.service.js';
import { refundView } from '../services/contractRefund.service.js';
import { overdueCutoff, graceShiftTable } from '../utils/businessDays.js';
import { bogotaYmd } from '../utils/dates.js';
import { sendClientStatement, shareClientStatementLink, getClientStatementDeliveries } from '../controllers/statement.controller.js';
import { escapeRegex } from '../utils/regex.js';
import { contractsWithoutPlan } from '../services/pending.service.js';
import { projectBalances, incompletePlans } from '../services/collections.service.js';
import { ARREARS_RANGES, LEGACY_ARREARS_RANGES } from '../services/arrears.service.js';
import { LEGAL_STAGES } from '../models/Contract.js';
import { graceRules } from '../services/businessCalendar.service.js';
import { errorForLog, stackForLog } from '../utils/logPrivacy.js';
import { ownerIdOf } from '../utils/actor.js';
import { cleanDocumentNumber, documentProblem, documentSpellings, documentTypeAfter } from '../utils/identityDocument.js';

const router = express.Router();

// All client routes require auth + tenant
router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));

const DAY_MS = 24 * 60 * 60 * 1000;

// Days in arrears ranges of Cartera, by the oldest overdue quota (same rule as the statement)
const MORA_RANGES = ARREARS_RANGES;
const LEGACY_FILTER_RANGES = { MORA_1_15: LEGACY_ARREARS_RANGES.MORA_1_15, MORA_16_30: LEGACY_ARREARS_RANGES.MORA_16_30 };
const inMoraRange = ([min, max]) => ({ $and: [{ $gte: ['$diasMora', min] }, ...(max === Infinity ? [] : [{ $lte: ['$diasMora', max] }])] });

/**
 * One row per client of the active project (sellers only see their own), with its contracts,
 * totals, arrears and days in arrears. The list and the counters use the same rows.
 */
const buildClientRowsPipeline = async (req, { search = '', behaviorFilter } = {}) => {
  const { tenantId, companyId, role, userId } = req.user;
  // Quotas due on a Sunday or holiday (or Saturday, if the project says so) are still in time until the next business day
  const rules = graceRules(companyId);
  const cutoff = overdueCutoff(new Date(), rules);
  // Days in arrears as the statement counts them (daysLate): from the end of the grace day. The
  // non-business days of the last years carry how far their grace runs; older ones don't matter (+90)
  const todayYmd = bogotaYmd();
  const todayUtc = new Date(`${todayYmd}T00:00:00Z`);
  const graceTable = graceShiftTable(`${Number(todayYmd.slice(0, 4)) - 5}${todayYmd.slice(4)}`, todayYmd, rules);
  let matchQuery = { 
    tenantId: new mongoose.Types.ObjectId(tenantId), 
    companyId: new mongoose.Types.ObjectId(companyId), 
  };

  if (role === 'vendedor' || role === 'ejecutivo_comercial' || role === 'agent') {
    const sellerClients = await Contract.find({ tenantId, companyId, sellerId: userId }).distinct('client');
    matchQuery.$or = [
      { _id: { $in: sellerClients } },
      { createdBy: new mongoose.Types.ObjectId(userId) },
    ];
  }
  
  if (search) {
    const pattern = escapeRegex(search);
    const searchFilter = {
      $or: [
        { name: { $regex: pattern, $options: 'i' } },
        { idNumber: { $regex: pattern, $options: 'i' } },
        // «52.345.678» or «a 1234567» find the number as it is kept
        ...(/\d/.test(search) ? [{ idNumber: { $regex: escapeRegex(cleanDocumentNumber(search)), $options: 'i' } }] : []),
        { phone: { $regex: pattern, $options: 'i' } },
      ],
    };

    if (matchQuery.$or) {
      // If we already have a role filter, wrap in $and
      const roleFilter = { $or: matchQuery.$or };
      delete matchQuery.$or;
      matchQuery.$and = [roleFilter, searchFilter];
    } else {
      matchQuery.$or = searchFilter.$or;
    }
  }

  if (behaviorFilter && behaviorFilter !== 'ALL') {
    matchQuery.behavior = behaviorFilter;
  }

  const aggregatePipeline = [
    { $match: matchQuery },
    // The data-validation token is a secret link of the buyer: never in list responses
    { $unset: ['validationToken', 'validationTokenExpiresAt'] },
    // Join with Contracts (a terminated one owes nothing and does not count in the totals)
    {
      $lookup: {
        from: 'contracts',
        localField: '_id',
        foreignField: 'client',
        pipeline: [{ $match: { status: NOT_TERMINATED } }],
        as: 'contracts',
      },
    },
    // Join with Quotas (unwind contracts first to join, then group back)
    { $unwind: { path: '$contracts', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'quotas',
        let: { contractId: '$contracts._id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$contract', '$$contractId'] } } },
        ],
        as: 'allQuotas',
      },
    },
    {
      $addFields: {
        // Overdue and paid follow the statement summary (statementSummary.service.js):
        // an unpaid balance with a due day before today is overdue, whatever the stored status says
        'contracts.moraQuotas': {
          $filter: {
            input: '$allQuotas',
            as: 'q',
            cond: {
              $and: [
                { $ne: ['$$q.status', 'pagado'] },
                { $lt: ['$$q.dueDate', cutoff] },
                { $gt: [{ $subtract: [{ $ifNull: ['$$q.value', 0] }, { $ifNull: ['$$q.amountPaid', 0] }] }, 0] },
              ],
            },
          },
        },
        'contracts.paidAmounts': {
          $map: {
            input: '$allQuotas',
            as: 'q',
            in: {
              $cond: [
                { $eq: ['$$q.status', 'pagado'] },
                { $cond: [{ $gt: [{ $ifNull: ['$$q.amountPaid', 0] }, 0] }, '$$q.amountPaid', { $ifNull: ['$$q.value', 0] }] },
                { $ifNull: ['$$q.amountPaid', 0] },
              ],
            },
          },
        },
      },
    },
    {
      $addFields: {
        'contracts.totalPagadoQuotas': { $sum: '$contracts.paidAmounts' },
        'contracts.hasMora': { $gt: [{ $size: '$contracts.moraQuotas' }, 0] },
        'contracts.oldestMoraDue': { $min: '$contracts.moraQuotas.dueDate' },
      },
    },
    {
      $addFields: {
        'contracts.realPaid': {
          $max: [
            '$contracts.totalPagadoQuotas',
            {
              $add: [
                { $ifNull: ['$contracts.recaudadoSiigo2024', 0] },
                { $ifNull: ['$contracts.recaudadoSiigo2025', 0] },
              ],
            },
          ],
        },
      },
    },
    {
      $group: {
        _id: '$_id',
        name: { $first: '$name' },
        documentType: { $first: '$documentType' },
        idNumber: { $first: '$idNumber' },
        phone: { $first: '$phone' },
        email: { $first: '$email' },
        address: { $first: '$address' },
        behavior: { $first: '$behavior' },
        // «Avisos limitados»: the team excluded the buyer from some WhatsApp notices
        noticeExclusions: { $first: '$noticeExclusions' },
        createdAt: { $first: '$createdAt' },
        totalValue: { $sum: '$contracts.totalValue' },
        totalPaid: { $sum: '$contracts.realPaid' },
        hasMora: { $max: '$contracts.hasMora' },
        oldestMoraDue: { $min: '$contracts.oldestMoraDue' },
        // «Alarma: para requerimiento»: the legal stages of the client's contracts in force
        legalStages: { $addToSet: '$contracts.legalFollowUp.stage' },
        contracts: { $push: '$contracts' },
      },
    },
    {
      $addFields: {
        totalContracts: {
          $cond: [
            { $eq: [{ $arrayElemAt: ['$contracts', 0] }, {}] },
            0,
            { $size: '$contracts' },
          ],
        },
        totalPending: { $subtract: ['$totalValue', '$totalPaid'] },
        porcentajeRecaudo: {
          $cond: [
            { $gt: ['$totalValue', 0] },
            { $multiply: [{ $divide: ['$totalPaid', '$totalValue'] }, 100] },
            0,
          ],
        },
        diasMora: {
          $cond: [
            { $ifNull: ['$oldestMoraDue', false] },
            {
              $let: {
                vars: {
                  dueDay: { $dateToString: { format: '%Y-%m-%d', date: '$oldestMoraDue', timezone: 'America/Bogota' } },
                },
                in: {
                  $let: {
                    vars: { at: { $indexOfArray: [graceTable.days, '$$dueDay'] } },
                    in: {
                      $max: [1, {
                        $round: [{
                          $divide: [{
                            $subtract: [todayUtc, {
                              $add: [
                                { $dateFromString: { dateString: { $concat: ['$$dueDay', 'T00:00:00Z'] } } },
                                { $multiply: [{ $cond: [{ $gte: ['$$at', 0] }, { $arrayElemAt: [graceTable.shifts, '$$at'] }, 0] }, DAY_MS] },
                              ],
                            }],
                          }, DAY_MS],
                        }, 0],
                      }],
                    },
                  },
                },
              },
            },
            0,
          ],
        },
      },
    },
  ];
  return aggregatePipeline;
};

// Company-scoped: GET /clients?companyId=xxx
router.get('/', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_VIEW), async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;
    const search = req.query.search || '';
    const sortBy = req.query.sortBy;
    const order = req.query.order;
    const behaviorFilter = req.query.behavior;
    const moraOnly = req.query.moraOnly === 'true';
    const alDiaOnly = req.query.alDiaOnly === 'true';
    // The previous app (app-dev, while Meta reviews it) still filters by 1-15 and 16-30
    const moraRange = MORA_RANGES[req.query.moraRange] || LEGACY_FILTER_RANGES[req.query.moraRange];
    // Pendientes › «Contratos sin plan de pagos»: the clients who own one
    const withoutPlan = req.query.withoutPlan === 'true';
    // Pendientes › «Planes de pago incompletos»: the clients with a plan that doesn't reach the balance
    const incompletePlan = req.query.incompletePlan === 'true';
    // «Para requerimiento» and the later legal stages (any: every stage)
    const legalStage = req.query.legalStage === 'any' ? 'any' : (LEGAL_STAGES.includes(req.query.legalStage) ? req.query.legalStage : null);

    // Dynamic sort
    let sortObj = { createdAt: -1 };
    if (sortBy) {
      sortObj = { [sortBy]: order === 'asc' ? 1 : -1 };
    }

    const aggregatePipeline = await buildClientRowsPipeline(req, { search, behaviorFilter });
    if (withoutPlan) {
      const rows = await contractsWithoutPlan({ tenantId: req.user.tenantId, companyId: req.user.companyId });
      aggregatePipeline.push({ $match: { _id: { $in: [...new Set(rows.map((row) => String(row.client)))].map((id) => new mongoose.Types.ObjectId(id)) } } });
    }
    if (incompletePlan) {
      const rows = incompletePlans(await projectBalances({ tenantId: req.user.tenantId, companyId: req.user.companyId }));
      aggregatePipeline.push({ $match: { _id: { $in: [...new Set(rows.map((row) => String(row.client)))].map((id) => new mongoose.Types.ObjectId(id)) } } });
    }

    if (legalStage) {
      aggregatePipeline.push({ $match: { legalStages: legalStage === 'any' ? { $in: LEGAL_STAGES } : legalStage } });
    }

    if (moraRange) {
      aggregatePipeline.push({ $match: { $expr: inMoraRange(moraRange) } });
    } else if (moraOnly) {
      aggregatePipeline.push({ $match: { hasMora: true } });
    } else if (alDiaOnly) {
      aggregatePipeline.push({ $match: { totalContracts: { $gt: 0 }, hasMora: false } });
    }

    // Capture total for pagination before skip/limit
    const countPipeline = [...aggregatePipeline, { $count: 'total' }];
    const countResults = await Client.aggregate(countPipeline);
    const total = countResults[0]?.total || 0;

    // Apply sort, skip, limit
    aggregatePipeline.push({ $sort: sortObj });
    aggregatePipeline.push({ $skip: skip });
    aggregatePipeline.push({ $limit: limit });

    const clients = await Client.aggregate(aggregatePipeline);

    // Enrich each client with its advisors (derived from Contract.sellerId)
    const sellerIds = [...new Set(
      clients.flatMap((c) => (c.contracts || []).map((ct) => ct.sellerId?.toString()).filter(Boolean))
    )];
    if (sellerIds.length > 0) {
      const sellerUsers = await User.find({ _id: { $in: sellerIds } }).populate({
        path: 'accountId',
        select: 'fullName',
      });
      const sellerMap = new Map(sellerUsers.map((u) => [u._id.toString(), u.accountId?.fullName || 'N/A']));
      clients.forEach((c) => {
        c.sellerNames = [...new Set(
          (c.contracts || [])
            .map((ct) => sellerMap.get(ct.sellerId?.toString()))
            .filter(Boolean)
        )];
      });
    } else {
      clients.forEach((c) => { c.sellerNames = []; });
    }

    res.json({
      success: true,
      data: {
        clients,
        pagination: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit),
        },
      },
    });
  } catch (error) {
    console.error('Error fetching clients:', stackForLog(error));
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /clients/stats?companyId=xxx - Counters of Clientes and Cartera over all the project's clients
router.get('/stats', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_VIEW), async (req, res) => {
  try {
    const pipeline = await buildClientRowsPipeline(req);
    const rangeCounts = Object.fromEntries(Object.entries(MORA_RANGES).map(([key, range]) => [
      key, { $sum: { $cond: [inMoraRange(range), 1, 0] } },
    ]));
    pipeline.push({
      $group: {
        _id: null,
        total: { $sum: 1 },
        alDia: { $sum: { $cond: [{ $and: [{ $gt: ['$totalContracts', 0] }, { $ne: ['$hasMora', true] }] }, 1, 0] } },
        enMora: { $sum: { $cond: [{ $eq: ['$hasMora', true] }, 1, 0] } },
        DISPUESTO: { $sum: { $cond: [{ $eq: ['$behavior', 'DISPUESTO'] }, 1, 0] } },
        EVASIVO: { $sum: { $cond: [{ $eq: ['$behavior', 'EVASIVO'] }, 1, 0] } },
        INDECISO: { $sum: { $cond: [{ $eq: ['$behavior', 'INDECISO'] }, 1, 0] } },
        ...rangeCounts,
        ...Object.fromEntries(LEGAL_STAGES.map((stage) => [`legal_${stage}`, { $sum: { $cond: [{ $in: [stage, { $ifNull: ['$legalStages', []] }] }, 1, 0] } }])),
      },
    });
    const [row = {}] = await Client.aggregate(pipeline);
    res.json({
      success: true,
      data: {
        total: row.total || 0,
        alDia: row.alDia || 0,
        enMora: row.enMora || 0,
        behavior: { DISPUESTO: row.DISPUESTO || 0, EVASIVO: row.EVASIVO || 0, INDECISO: row.INDECISO || 0 },
        moraRanges: Object.fromEntries(Object.keys(MORA_RANGES).map((key) => [key, row[key] || 0])),
        // Clients with a contract in each legal stage
        legalStages: Object.fromEntries(LEGAL_STAGES.map((stage) => [stage, row[`legal_${stage}`] || 0])),
      },
    });
  } catch (error) {
    console.error('Error fetching client stats:', stackForLog(error));
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /clients/:id - Detail with contracts
router.get('/:id', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_DETAILS), async (req, res) => {
  try {
    const { tenantId, companyId, role, userId } = req.user;
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    }
    const query = { _id: id, tenantId, companyId };
    // Sellers see the clients of their sales and the ones they created, as in the list, and only
    // their own contracts (the statement routes already limit them the same way)
    const isSeller = role === 'vendedor' || role === 'ejecutivo_comercial' || role === 'agent';
    if (isSeller) {
      const hasContract = await Contract.exists({ client: id, sellerId: userId, tenantId, companyId });
      const created = await Client.exists({ _id: id, tenantId, companyId, createdBy: userId });
      if (!hasContract && !created) {
        return res.status(403).json({ success: false, message: 'No tienes permiso para ver este cliente' });
      }
    }

    // The data-validation token is a secret link of the buyer: never in the panel's responses
    const client = await Client.findOne(query);
    if (!client) {
      return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    }

    // Get contracts for this client
    const contracts = await Contract.find({ client: id, tenantId, companyId, ...(isSeller && { sellerId: userId }) })
      .populate('lot')
      .populate({
        path: 'sellerId',
        select: 'accountId',
        populate: { path: 'accountId', select: 'fullName email' },
      });
    
    const apiUrl = process.env.API_URL || `${req.protocol}://${req.get('host')}`;

    // For each contract, get stats
    const contractsWithStats = await Promise.all(contracts.map(async (contract) => {
      const contractId = new mongoose.Types.ObjectId(contract._id);
      
      // Find all quotas for this contract
      const allQuotas = await Quota.find({
        contract: contractId,
        tenantId,
        companyId,
      }).sort({ type: 1, number: 1 });
      
      // Same numbers as the PDF, the portal and the messages
      // The summary's quotas carry the real state (mora by due date, abonada) and label (Separación)
      const statement = await withLateInterest(buildStatementSummary(contract, allQuotas, { apiUrl }), contract, allQuotas);
      const { initial, normal } = statement.breakdown;

      return {
        ...contract.toObject(),
        initialQuotaPercentage: contract.initialQuotaPercentage || (contract.totalValue > 0 ? (initial.total / contract.totalValue) * 100 : 0),
        totalPagado: statement.totalPaid,
        valorTotalInicial: initial.total,
        valorPagadoInicial: initial.paid,
        valorTotalCuotas: normal.total,
        valorPagadoCuotas: normal.paid,
        // Detailed counts
        cuotasInicialesPagadas: initial.paidCount,
        totalCuotasIniciales: initial.count,
        cuotasNormalesPagadas: normal.paidCount,
        totalCuotasNormales: contract.installmentsCount || normal.count,
        // Legacy compatibility
        cuotasPagadas: normal.paidCount,
        totalCuotas: contract.installmentsCount || normal.count || 0,
        valorCuota: contract.installmentValue || 0,
        diasMora: statement.daysOverdue,
        status: contract.status === CONTRACT_TERMINATED ? CONTRACT_TERMINATED : 'ACTIVO',
        statement,
        statementUrl: statement.statementUrl,
        // The refund owed after a termination: balance, deadline and state (contract clauses)
        refund: refundView(contract.termination?.refund),
        quotas: allQuotas.map((q) => ({ ...q.toObject(), receiptUrl: publicLinkUrl('receipt', q._id, apiUrl) })),
      };
    }));

    // The buyer's portal access, so the record can set a new password with the same API as
    // «Clave» in Usuarios › Clientes (null when the buyer has no active access)
    const portalMembership = await User.findOne({ clientId: client._id, tenantId, role: 'cliente', status: 'active' })
      .select('_id').lean();

    res.json({
      success: true,
      data: {
        ...client.toObject(),
        contracts: contractsWithStats,
        portalAccess: portalMembership ? { userId: portalMembership._id.toString() } : null,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /clients - Manual creation
router.post('/', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_CREATE), async (req, res) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    const { name, documentType, idNumber, phone, email, address, behavior, password } = req.body;

    if (!name || !idNumber) {
      return res.status(400).json({ success: false, message: 'El nombre y el documento son obligatorios' });
    }
    const problem = documentProblem(idNumber, documentType);
    if (problem) return res.status(400).json({ success: false, message: problem });

    // Check if client already exists in this company
    const existing = await Client.findOne({ idNumber: { $in: documentSpellings(idNumber) }, tenantId, companyId });
    if (existing) {
      return res.status(400).json({ success: false, message: 'Ya existe un cliente con este documento' });
    }

    const client = await Client.create({
      name,
      documentType: documentType || undefined,
      idNumber,
      phone,
      email,
      address,
      behavior: behavior || 'INDECISO',
      tenantId,
      companyId,
      createdBy: ownerIdOf(req.user),
    });

    // Automatically register client to the portal and send validation token
    try {
      const { registerPortalUserForClient } = await import('../utils/clientAuthHelper.js');
      await registerPortalUserForClient(client, tenantId, companyId, password);
    } catch (authHelperError) {
      console.error('Error executing registerPortalUserForClient:', stackForLog(authHelperError));
    }

    await logAudit(req, {
      action: 'CREATE_CLIENT',
      module: 'CLIENTS',
      targetId: client._id,
      details: { name, documentType: client.documentType, idNumber: client.idNumber, portalAccess: !!(email && password) }
    });

    // The data-validation token only travels in the message to the buyer
    const created = client.toObject();
    delete created.validationToken;
    delete created.validationTokenExpiresAt;
    res.status(201).json({ success: true, data: created });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// PUT /clients/:id - Update client
router.put('/:id', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_EDIT), async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const { id } = req.params;
    const { name, phone, email, address, behavior } = req.body;

    const previous = await Client.findOne({ _id: id, tenantId, companyId }).select('email documentType idNumber');
    if (!previous) {
      return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    }
    // Only a new document is checked: an old one that is not right never blocks a change of phone
    const chosen = req.body.documentType || undefined;
    const sent = req.body.idNumber === undefined ? undefined : String(req.body.idNumber ?? '').trim();
    const idNumber = sent === undefined || sent === previous.idNumber ? undefined : cleanDocumentNumber(sent);
    const documentChanged = (idNumber !== undefined && idNumber !== previous.idNumber) || (chosen && chosen !== previous.documentType);
    if (documentChanged) {
      const problem = documentProblem(idNumber ?? previous.idNumber, chosen);
      if (problem) return res.status(400).json({ success: false, message: problem });
    }
    if (idNumber && idNumber !== previous.idNumber && await Client.exists({ idNumber, tenantId, companyId, _id: { $ne: id } })) {
      return res.status(400).json({ success: false, message: 'Ya existe un cliente con este documento' });
    }
    const documentType = documentChanged ? documentTypeAfter(previous, idNumber ?? previous.idNumber, chosen) : previous.documentType;
    const client = await Client.findOneAndUpdate(
      { _id: id, tenantId, companyId },
      { name, documentType, idNumber, phone, email, address, behavior },
      { new: true, runValidators: true }
    );

    if (!client) {
      return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    }

    // The buyer signs in with the new document or email
    let portalAccess = { skipped: [] };
    try {
      const { syncPortalAccount } = await import('../utils/portalAccount.js');
      portalAccess = await syncPortalAccount(client, { previousEmail: previous?.email });
    } catch (syncError) {
      console.error('[CLIENT_UPDATE] Could not update the portal account:', errorForLog(syncError));
    }

    await logAudit(req, {
      action: 'UPDATE_CLIENT',
      module: 'CLIENTS',
      targetId: client._id,
      details: { name, documentType: client.documentType, idNumber: client.idNumber }
    });

    res.json({ success: true, data: client, portalAccess });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

const CONSENT_STATUSES = ['autorizado', 'sin_registro', 'baja'];

/**
 * PUT /clients/:id/contact-consent { status }
 * Whether the buyer accepts WhatsApp sends: autorizado, sin_registro or baja. A buyer who opted out by
 * WhatsApp shows here too; the team records it when the buyer asks by another channel.
 */
router.put('/:id/contact-consent', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_EDIT), async (req, res) => {
  try {
    const { tenantId, companyId, userId } = req.user;
    const status = req.body?.status;
    if (!CONSENT_STATUSES.includes(status)) return res.status(400).json({ success: false, message: 'Estado de autorización no válido' });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    const client = await Client.findOne({ _id: req.params.id, tenantId, companyId });
    if (!client) return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    const before = client.contactConsent?.status || 'sin_registro';
    // Undoing an opt-out (Ley 2300) is for whoever configures the project, with the buyer's request as reason
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
    if (before === 'baja' && status !== 'baja') {
      if (!hasPermission(req.user.role, PERMISSIONS.CONFIG_TENANT, req.user.businessType)) {
        return res.status(403).json({ success: false, message: 'Solo quien administra la configuración puede quitar una baja.' });
      }
      if (reason.length < 5) return res.status(400).json({ success: false, message: 'Escribe por qué se quita la baja (por ejemplo, el comprador lo pidió por escrito).' });
    }
    client.contactConsent = { status, updatedAt: new Date(), source: 'panel', updatedBy: userId };
    await client.save();
    await logAudit(req, { action: 'UPDATE_CONTACT_CONSENT', module: 'CLIENTS', targetId: client._id, details: { before, after: status, ...(reason ? { reason } : {}) } });
    res.json({ success: true, data: { contactConsent: client.contactConsent } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// DELETE /clients/:id
router.delete('/:id', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_DELETE), async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const { id } = req.params;

    const result = await Client.findOneAndDelete({ _id: id, tenantId, companyId });
    if (!result) {
      return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    }

    await logAudit(req, {
      action: 'DELETE_CLIENT',
      module: 'CLIENTS',
      targetId: result._id,
      details: { name: result.name }
    });

    res.json({ success: true, message: 'Cliente eliminado correctamente' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Account statement: send it to the registered phone or email, copy its signed link, and its history
router.post('/statement/:contractId/send', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_CONTACT), sendClientStatement);
router.post('/statement/:contractId/link', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_DETAILS), shareClientStatementLink);
router.get('/:id/statement-deliveries', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_DETAILS), getClientStatementDeliveries);

// POST /clients/resend-plan/:contractId
router.post('/resend-plan/:contractId', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_DETAILS), async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const { contractId } = req.params;

    const contract = await Contract.findOne({ _id: contractId, tenantId, companyId });
    if (!contract) {
      return res.status(404).json({ success: false, message: 'Contrato no encontrado' });
    }
    if (contract.status === CONTRACT_TERMINATED) {
      return res.status(400).json({ success: false, message: 'Este contrato está terminado: ya no tiene plan de pagos que enviar' });
    }

    const client = await Client.findOne({ _id: contract.client, tenantId, companyId });
    if (!client) {
      return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    }

    const quotas = await Quota.find({ contract: contractId, tenantId, companyId }).sort({ type: 1, number: 1 });

    // The plan goes by email and, when the project has WhatsApp connected, by WhatsApp: say what left instead of answering «enviado» when nothing did
    if (quotas.length === 0) {
      return res.status(400).json({ success: false, message: 'Este contrato todavía no tiene cuotas: estructura el plan antes de enviarlo' });
    }
    if (!client.email && !client.phone) {
      return res.status(400).json({ success: false, message: 'El cliente no tiene correo ni celular registrado: agrega uno para enviarle el plan de pagos' });
    }

    const { sendPaymentPlanEmail } = await import('../utils/clientAuthHelper.js');
    const delivery = await sendPaymentPlanEmail(client, quotas, contract, companyId);
    if (!delivery?.sent && !delivery?.whatsapp) {
      if (delivery?.reason === 'no_email') {
        return res.status(400).json({ success: false, message: 'El cliente no tiene correo registrado y el proyecto no tiene WhatsApp conectado: agrega su correo para enviarle el plan de pagos' });
      }
      return res.status(502).json({ success: false, message: 'No se pudo enviar el correo con el plan de pagos. Inténtalo de nuevo en unos minutos' });
    }

    await logAudit(req, {
      action: 'RESEND_PAYMENT_PLAN',
      module: 'CLIENTS',
      targetId: contract._id,
      details: { clientId: client._id }
    });

    const channels = [
      delivery.sent ? `al correo ${client.email}` : '',
      delivery.whatsapp ? 'por WhatsApp (sale en el horario de contacto)' : '',
    ].filter(Boolean).join(' y ');
    const emailFailed = client.email && !delivery.sent ? '. El correo no salió: inténtalo de nuevo en unos minutos' : '';
    res.json({ success: true, message: `Plan de pagos enviado ${channels}${emailFailed}` });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

/** What the panel says after resending the welcome: which channels went out and why the others did not. */
const resendWelcomeMessage = ({ email, whatsapp }) => {
  if ([email, whatsapp].some((r) => r?.provider === 'disabled')) {
    return { sent: [], held: false, message: 'Los avisos están apagados en este servidor: no se envió nada.' };
  }
  const sent = [email?.success && 'correo', whatsapp?.success && 'WhatsApp'].filter(Boolean);
  const held = Boolean(whatsapp?.held);
  const notes = [];
  if (held) {
    notes.push(`El WhatsApp no salió: ${whatsapp.clientExcluded ? 'este comprador está excluido del envío automático de este aviso' : 'este proyecto tiene apagado el aviso'}. Quedó en Plantillas WA › «Enviar manualmente».`);
  } else if (whatsapp && !whatsapp.success) notes.push(`El WhatsApp no salió: ${whatsapp.error || 'Meta no aceptó el mensaje'}.`);
  if (email && !email.success) notes.push('El correo no salió.');
  if (!email && !whatsapp) notes.push('El comprador no tiene celular ni correo.');
  return { sent, held, message: [sent.length ? `Bienvenida reenviada por ${sent.join(' y ')}.` : '', ...notes].filter(Boolean).join(' ') };
};

// POST /clients/resend-welcome/:clientId
router.post('/resend-welcome/:clientId', companyMiddleware, checkPermission(PERMISSIONS.CLIENTES_DETAILS), async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const { clientId } = req.params;

    const client = await Client.findOne({ _id: clientId, tenantId, companyId });
    if (!client) {
      return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    }

    const { resendWelcomeNotification } = await import('../utils/clientAuthHelper.js');
    const outcome = resendWelcomeMessage(await resendWelcomeNotification(client, tenantId, companyId));

    await logAudit(req, {
      action: 'RESEND_WELCOME_VALIDATION',
      module: 'CLIENTS',
      targetId: client._id,
      details: { name: client.name, sent: outcome.sent, held: outcome.held }
    });

    if (!outcome.sent.length && !outcome.held) return res.status(502).json({ success: false, message: outcome.message });
    res.json({ success: true, message: outcome.message, data: { sent: outcome.sent, held: outcome.held } });
  } catch (error) {
    console.error('Error in resend-welcome:', stackForLog(error));
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;

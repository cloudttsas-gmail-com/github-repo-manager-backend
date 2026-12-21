import express from 'express';
import Contract, { NOT_TERMINATED } from '../models/Contract.js';
import User from '../models/User.js';
import Lot from '../models/Lot.js';
import PaymentAttempt from '../models/PaymentAttempt.js';
import Escalation from '../models/Escalation.js';
import Message from '../models/Message.js';
import CallLog from '../models/CallLog.js';
import { overdueByContract } from '../services/arrears.service.js';
import { protect, checkPermission } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import mongoose from 'mongoose';
import { bogotaMonth, lastBogotaMonths } from '../utils/dates.js';
import { projectBalances, contractIdsOf, periodEntries, dueByPeriod, collectedBetween, portfolioFigures, pesos } from '../services/collections.service.js';
import { buildPendingItems } from '../services/pending.service.js';

const router = express.Router();

/** The money scope of a dashboard: the project, or the seller's own contracts. */
const ledgerScope = ({ tenantId, companyId, role, userId }) => ({
  tenantId,
  companyId,
  ...(['vendedor', 'ejecutivo_comercial', 'agent'].includes(role) ? { sellerId: userId } : {}),
});

router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));

// Dashboard summary — company-scoped
router.get('/summary', companyMiddleware, checkPermission(PERMISSIONS.CARTERA_DASHBOARD), async (req, res) => {
  try {
    const { tenantId, companyId, role, userId } = req.user;

    const baseMatch = { tenantId, companyId };
    if (role === 'vendedor' || role === 'ejecutivo_comercial' || role === 'agent') {
      baseMatch.sellerId = userId;
    }

    const now = new Date();
    const currentMonth = bogotaMonth(now);
    const startOfMonth = currentMonth.start;
    const endOfMonth = new Date(currentMonth.end.getTime() - 1);

    // 1. Top Advisor of the month
    const topAdvisorAggregate = await Contract.aggregate([
      { 
        $match: { 
          tenantId: new mongoose.Types.ObjectId(tenantId), 
          companyId: new mongoose.Types.ObjectId(companyId),
          contractDate: { $gte: startOfMonth, $lte: endOfMonth },
          status: NOT_TERMINATED,
        } 
      },
      { $group: { _id: '$sellerId', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 }
    ]);

    let topAdvisor = null;
    if (topAdvisorAggregate.length > 0 && topAdvisorAggregate[0]._id) {
      const advisorUser = await User.findById(topAdvisorAggregate[0]._id)
        .populate({
          path: 'accountId',
          select: 'fullName'
        });
      
      if (advisorUser) {
        topAdvisor = {
          id: advisorUser._id,
          name: advisorUser.accountId?.fullName || 'N/A',
          count: topAdvisorAggregate[0].count
        };
      }
    }

    // The portfolio counts the contracts in force: a terminated one owes nothing and its lot is free
    const portfolioMatch = { ...baseMatch, status: NOT_TERMINATED };
    const totalClientsCount = await Contract.distinct('client', portfolioMatch).then((clients) => clients.length);

    // Portfolio figures with the single rule (collections.service.js): paid includes partial payments
    // and Siigo's previous years; the balance splits into overdue, not yet due and unscheduled
    const balances = await projectBalances(ledgerScope(req.user), now);
    const portfolio = portfolioFigures(balances, now);
    const result = { valorTotalCartera: portfolio.totalValue, totalRecaudado: portfolio.paid };
    const totalPendiente = portfolio.balance;
    const porcentajeRecaudo = result.valorTotalCartera > 0
      ? Math.round((result.totalRecaudado / result.valorTotalCartera) * 100)
      : 0;

    const totalSalesCount = await Contract.countDocuments(portfolioMatch);
    const teamMembersCount = await User.countDocuments({ tenantId, status: 'active' });

    // Sales this month (scoped to the seller's own contracts for seller roles)
    const isSellerRole = role === 'vendedor' || role === 'ejecutivo_comercial' || role === 'agent';
    const salesThisMonthAgg = await Contract.aggregate([
      {
        $match: {
          tenantId: new mongoose.Types.ObjectId(tenantId),
          companyId: new mongoose.Types.ObjectId(companyId),
          contractDate: { $gte: startOfMonth, $lte: endOfMonth },
          status: NOT_TERMINATED,
          ...(isSellerRole ? { sellerId: new mongoose.Types.ObjectId(userId) } : {}),
        },
      },
      {
        $group: {
          _id: null,
          ventas: { $sum: 1 },
          valorVendido: { $sum: { $ifNull: ['$totalValue', 0] } },
        },
      },
    ]);
    const salesThisMonth = salesThisMonthAgg[0] || { ventas: 0, valorVendido: 0 };

    // Overdue, collected this month and operation figures
    // The contracts the dashboard reads (the project's, or the seller's own), terminated ones included
    const contractIds = balances.contracts.map((c) => c._id);
    const overdue = await overdueByContract({ contract: { $in: contractIds } }, now, { companyId });
    const previousMonth = bogotaMonth(now, -1);
    const entries = await periodEntries(contractIds, previousMonth.start, currentMonth.end);
    const mesActual = collectedBetween(entries, currentMonth.start, currentMonth.end);
    const mesAnterior = collectedBetween(entries, previousMonth.start, previousMonth.end);
    const companyScope = { tenantId, companyId };
    const [comprobantesPendientes, clientesEscalados, whatsappEnviadosMes, llamadasAIMes] = await Promise.all([
      PaymentAttempt.countDocuments({ contractId: { $in: contractIds }, status: 'PENDIENTE' }),
      Escalation.countDocuments({ ...companyScope, estado: { $ne: 'resuelto' } }),
      // WhatsApp is still one number per tenant (Message has no company)
      Message.countDocuments({ tenantId, direction: 'outbound', createdAt: { $gte: startOfMonth } }),
      CallLog.countDocuments({ ...companyScope, createdAt: { $gte: startOfMonth } }),
    ]);

    // 2. Lot Statistics: the project's inventory for everyone (a seller sells from all of it),
    // so the figures and the table by stage count the same lots
    const lotMatch = { tenantId, companyId, isDeleted: { $ne: true } };
    const reservedLots = await Lot.countDocuments({ ...lotMatch, status: 'apartado' });
    const separatedLots = await Lot.countDocuments({ ...lotMatch, status: 'separado' });
    const soldLots = await Lot.countDocuments({ ...lotMatch, status: 'vendido' });
    const availableLots = await Lot.countDocuments({ ...lotMatch, status: 'disponible' });

    const lotStatsByStage = await Lot.aggregate([
      { 
        $match: { 
          tenantId: new mongoose.Types.ObjectId(tenantId), 
          companyId: new mongoose.Types.ObjectId(companyId),
          isDeleted: { $ne: true }
        } 
      },
      {
        $group: {
          _id: '$stage',
          total: { $sum: 1 },
          vendidos: { $sum: { $cond: [{ $eq: ['$status', 'vendido'] }, 1, 0] } },
          disponibles: { $sum: { $cond: [{ $eq: ['$status', 'disponible'] }, 1, 0] } },
          separados: { $sum: { $cond: [{ $eq: ['$status', 'separado'] }, 1, 0] } },
          apartados: { $sum: { $cond: [{ $eq: ['$status', 'apartado'] }, 1, 0] } },
        }
      },
      {
        $project: {
          stage: '$_id',
          total: 1,
          vendidos: 1,
          disponibles: 1,
          separados: 1,
          apartados: 1,
          porcentajeVendido: {
            $round: [{
              $cond: [
                { $gt: ['$total', 0] },
                { $multiply: [{ $divide: ['$vendidos', '$total'] }, 100] },
                0
              ]
            }, 0]
          }
        }
      },
      { $sort: { stage: 1 } }
    ]);

    res.json({
      success: true,
      data: {
        totalClients: totalClientsCount,
        totalSales: totalSalesCount,
        teamMembers: teamMembersCount,
        isSeller: isSellerRole,
        salesThisMonth: {
          count: salesThisMonth.ventas,
          valorVendido: Math.round(salesThisMonth.valorVendido),
        },
        cartera: {
          valorTotalCartera: Math.round(result.valorTotalCartera),
          totalRecaudado: Math.round(result.totalRecaudado),
          totalPendiente: Math.round(totalPendiente),
          porcentajeRecaudo,
          // The balance split: overdue, not yet due and with no quota behind it (plan to complete)
          saldoVencido: pesos(portfolio.overdue),
          saldoPorVencer: pesos(portfolio.upcoming),
          saldoSinPlan: pesos(portfolio.unscheduled),
          contratosPlanIncompleto: portfolio.incompletePlans,
        },
        mora: {
          totalContratosActivos: totalSalesCount,
          contratosAlDia: Math.max(0, totalSalesCount - overdue.contracts),
          contratosMora1a30: overdue.ranges.MORA_1_30.contracts,
          contratosMora31a60: overdue.ranges.MORA_31_60.contracts,
          contratosMora61a90: overdue.ranges.MORA_61_90.contracts,
          contratosMora90plus: overdue.ranges.MORA_90_PLUS.contracts,
          // The previous app's ranges (app-dev keeps it while Meta reviews it); 31-60 is shared
          contratosMora1a15: overdue.legacyRanges.MORA_1_15,
          contratosMora16a30: overdue.legacyRanges.MORA_16_30,
          contratosMora60plus: overdue.legacyRanges.MORA_60_PLUS,
          porcentajeMora: totalSalesCount > 0 ? Math.round((overdue.contracts / totalSalesCount) * 1000) / 10 : 0,
          dineroEnMora: Math.round(overdue.amount),
        },
        recaudoMensual: {
          mesActual: Math.round(mesActual),
          mesAnterior: Math.round(mesAnterior),
          // null when nothing came in last month: there is nothing to compare with
          variacion: mesAnterior > 0 ? Math.round(((mesActual - mesAnterior) / mesAnterior) * 1000) / 10 : null,
        },
        operacion: {
          comprobantesPendientes,
          clientesEscalados,
          whatsappEnviadosMes,
          llamadasAIMes,
        },
        topAdvisor,
        lotStats: {
          reserved: reservedLots,
          separated: separatedLots,
          sold: soldLots,
          available: availableLots,
          byStage: lotStatsByStage
        }
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * GET /api/dashboard/pending?companyId=
 * What waits for the person looking, by role (Inicio › Pendientes and the menu counters).
 */
router.get('/pending', companyMiddleware, async (req, res, next) => {
  try {
    const items = await buildPendingItems(req.user);
    res.json({ success: true, data: { items, generatedAt: new Date() } });
  } catch (error) {
    next(error);
  }
});

// Collected per month (approved payments) against what fell due that month, last 6 months
router.get('/recaudo-mensual', companyMiddleware, checkPermission(PERMISSIONS.CARTERA_DASHBOARD), async (req, res) => {
  try {
    // Collected (the ledger, by payment date) and the goal (what fell due, cancelled quotas aside)
    // per Bogotá month: the same rule as the financial report
    const months = lastBogotaMonths(6);
    const contractIds = await contractIdsOf(ledgerScope(req.user));
    const [entries, due] = await Promise.all([
      periodEntries(contractIds, months[0].start, months.at(-1).end),
      dueByPeriod(contractIds, months),
    ]);
    const data = months.map((month, i) => ({
      mes: month.name,
      recaudado: pesos(collectedBetween(entries, month.start, month.end)),
      meta: pesos(due[i]),
    }));
    res.json({ success: true, data: { data } });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

export default router;

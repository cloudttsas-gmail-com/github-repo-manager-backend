import mongoose from 'mongoose';
import Contract, { NOT_TERMINATED, CONTRACT_TERMINATED } from '../models/Contract.js';
import Lot from '../models/Lot.js';
import User from '../models/User.js';
import Company from '../models/Company.js';
import Quota, { UNPAID_QUOTA_STATUSES } from '../models/Quota.js';
import Client from '../models/Client.js';
import Commission from '../models/Commission.js';
import { overdueByContract } from '../services/arrears.service.js';
import { graceEndDay } from '../utils/businessDays.js';
import { graceRules } from '../services/businessCalendar.service.js';
import { bogotaRange, bogotaYmd, lastBogotaMonths, nextBogotaMonths } from '../utils/dates.js';
import { quotaPaidAmount, quotaPendingAmount } from '../services/statementSummary.service.js';
import {
  collectionLedger, collectedBetween, collectedByBank, portfolioFigures, dueBetween, unpaidOfDueBetween, pesos,
} from '../services/collections.service.js';
import { documentTypeOf } from '../utils/identityDocument.js';

/**
 * The period of a report in Bogotá days (both ends included), as the inclusive bounds the queries
 * use. Sales, advisor and financial reports share it, so a day or a month is the same everywhere.
 */
const getDateRange = (period, customStart, customEnd) => {
  const { start, lastInstant } = bogotaRange({
    period,
    from: period === 'custom' || !period ? customStart : undefined,
    to: period === 'custom' || !period ? customEnd : undefined,
  });
  return { startPeriod: start, endPeriod: lastInstant };
};

/**
 * Generates a sales report including monthly sales, top 3 advisors,
 * reserved lots, and detailed status per stage.
 */
export const getSalesReport = async (req, res, next) => {
  try {
    const { tenantId, companyId, role, userId } = req.user;
    const { period, startDate, endDate } = req.query;

    const { startPeriod, endPeriod } = getDateRange(period, startDate, endDate);

    // Terminated sales (desistimientos) do not count: their lot went back to the inventory
    const matchQuery = {
      tenantId: new mongoose.Types.ObjectId(tenantId),
      companyId: new mongoose.Types.ObjectId(companyId),
      contractDate: { $gte: startPeriod, $lte: endPeriod },
      status: NOT_TERMINATED,
    };

    // If commercial role, only show personal sales
    if (role === 'vendedor' || role === 'ejecutivo_comercial' || role === 'agent') {
      matchQuery.sellerId = new mongoose.Types.ObjectId(userId);
    }

    // 1. Sales count & total value in the period
    const salesAggregate = await Contract.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalValue: { $sum: { $ifNull: ['$totalValue', 0] } },
        },
      },
    ]);

    const salesInPeriod = salesAggregate.length > 0 ? salesAggregate[0].count : 0;
    const totalValueInPeriod = salesAggregate.length > 0 ? salesAggregate[0].totalValue : 0;

    // 2. Top 3 Advisors with most sold stage and separated/apartados count
    // Seller roles only see themselves (personal report)
    const advisorMatch = {
      tenantId: new mongoose.Types.ObjectId(tenantId),
      companyId: new mongoose.Types.ObjectId(companyId),
      contractDate: { $gte: startPeriod, $lte: endPeriod },
      status: NOT_TERMINATED,
    };
    if (matchQuery.sellerId) advisorMatch.sellerId = matchQuery.sellerId;

    const advisorSalesAgg = await Contract.aggregate([
      { $match: advisorMatch },
      {
        $lookup: {
          from: 'lots',
          localField: 'lot',
          foreignField: '_id',
          as: 'lotData',
        },
      },
      { $unwind: { path: '$lotData', preserveNullAndEmptyArrays: true } },
      {
        $group: {
          _id: {
            sellerId: '$sellerId',
            stage: '$lotData.stage',
          },
          salesCount: { $sum: 1 },
          totalSold: { $sum: { $ifNull: ['$totalValue', 0] } },
        },
      },
    ]);

    // Aggregate overall advisor sales
    const advisorMap = new Map();
    advisorSalesAgg.forEach((entry) => {
      const sellerIdStr = entry._id.sellerId ? entry._id.sellerId.toString() : 'sin_asesor';
      if (!advisorMap.has(sellerIdStr)) {
        advisorMap.set(sellerIdStr, {
          sellerId: entry._id.sellerId,
          salesCount: 0,
          totalSold: 0,
          stageCounts: {},
        });
      }
      const item = advisorMap.get(sellerIdStr);
      item.salesCount += entry.salesCount;
      item.totalSold += entry.totalSold;
      if (entry._id.stage) {
        item.stageCounts[entry._id.stage] = (item.stageCounts[entry._id.stage] || 0) + entry.salesCount;
      }
    });

    const advisorList = Array.from(advisorMap.values()).sort((a, b) => b.salesCount - a.salesCount);
    const top3AdvisorItems = advisorList.slice(0, 3);

    // Fetch user names & lots held in separated/apartado for each advisor
    const topAdvisors = await Promise.all(
      top3AdvisorItems.map(async (adv) => {
        let name = 'Sin asesor';
        if (adv.sellerId) {
          const user = await User.findById(adv.sellerId).populate('accountId');
          name = user?.accountId?.fullName || 'Asesor';
        }

        // Determine top stage
        let topStage = 'N/A';
        let maxStageCount = 0;
        Object.entries(adv.stageCounts).forEach(([st, cnt]) => {
          if (cnt > maxStageCount) {
            maxStageCount = cnt;
            topStage = st;
          }
        });

        // Lots currently in separado or apartado by this seller
        let separatedCount = 0;
        let apartadosCount = 0;
        if (adv.sellerId) {
          separatedCount = await Lot.countDocuments({ tenantId, companyId, sellerId: adv.sellerId, status: 'separado', isDeleted: { $ne: true } });
          apartadosCount = await Lot.countDocuments({ tenantId, companyId, sellerId: adv.sellerId, status: 'apartado', isDeleted: { $ne: true } });
        }

        return {
          id: adv.sellerId,
          name,
          salesCount: adv.salesCount,
          totalSold: adv.totalSold,
          topStage,
          separatedCount,
          apartadosCount,
        };
      })
    );

    // 3. Lot general stats: Disponibles, Separados, Apartados, Vendidos
    const lotCounts = {
      disponibles: await Lot.countDocuments({ tenantId, companyId, status: 'disponible', isDeleted: { $ne: true } }),
      separados: await Lot.countDocuments({ tenantId, companyId, status: 'separado', isDeleted: { $ne: true } }),
      apartados: await Lot.countDocuments({ tenantId, companyId, status: 'apartado', isDeleted: { $ne: true } }),
      vendidos: await Lot.countDocuments({ tenantId, companyId, status: 'vendido', isDeleted: { $ne: true } }),
    };

    // 4. Detailed lot stats by Stage
    const lotStats = await Lot.aggregate([
      {
        $match: {
          tenantId: new mongoose.Types.ObjectId(tenantId),
          companyId: new mongoose.Types.ObjectId(companyId),
          isDeleted: { $ne: true },
        },
      },
      {
        $group: {
          _id: '$stage',
          total: { $sum: 1 },
          vendidos: { $sum: { $cond: [{ $eq: ['$status', 'vendido'] }, 1, 0] } },
          disponibles: { $sum: { $cond: [{ $eq: ['$status', 'disponible'] }, 1, 0] } },
          separados: { $sum: { $cond: [{ $eq: ['$status', 'separado'] }, 1, 0] } },
          apartados: { $sum: { $cond: [{ $eq: ['$status', 'apartado'] }, 1, 0] } },
        },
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
            $cond: [
              { $gt: ['$total', 0] },
              { $multiply: [{ $divide: ['$vendidos', '$total'] }, 100] },
              0,
            ],
          },
        },
      },
      { $sort: { stage: 1 } },
    ]);

    const company = await Company.findById(companyId).select('name');

    res.status(200).json({
      success: true,
      data: {
        period: period || 'current_month',
        from: startPeriod,
        to: endPeriod,
        salesInPeriod,
        totalValueInPeriod,
        topAdvisors,
        topAdvisor: topAdvisors.length > 0 ? topAdvisors[0] : null,
        lotCounts,
        separatedLots: lotCounts.separados,
        lotStats: lotStats.map((stat) => ({
          ...stat,
          projectName: company ? company.name : 'Proyecto',
        })),
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Projects expected revenue for the next N months based on pending quotas.
 */
export const getCashFlowProjection = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const months = Math.min(Math.max(parseInt(req.query.months, 10) || 6, 1), 24);
    const now = new Date();
    const periods = nextBogotaMonths(months, now);

    // What is still unpaid (value minus what was paid) of the unpaid quotas due in each Bogotá month,
    // from the 1st of this one; earlier arrears are in the overdue figures, not here
    const quotas = await Quota.find({
      tenantId,
      companyId,
      status: { $in: UNPAID_QUOTA_STATUSES },
      dueDate: { $gte: periods[0].start, $lt: periods[periods.length - 1].end },
    }).select('value amountPaid status dueDate').lean();

    const formattedProjection = periods.map((month) => {
      const inMonth = quotas.filter((q) => q.dueDate >= month.start && q.dueDate < month.end && quotaPendingAmount(q) > 0);
      return {
        year: month.year,
        month: month.month,
        monthName: month.short,
        label: `${month.short.toLowerCase()} ${String(month.year).slice(-2)}`,
        expectedAmount: pesos(inMonth.reduce((sum, q) => sum + quotaPendingAmount(q), 0)),
        count: inMonth.length,
      };
    });

    res.status(200).json({
      success: true,
      data: formattedProjection
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Generates advanced reports: overdue portfolio by contract (1-30, 31-60, 61-90, +90 days),
 * monthly expected vs. actual collected, and top delinquent / best behavior clients.
 */
export const getAdvancedReports = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;
    const now = new Date();
    const { startDate, endDate } = req.query;

    // The interval in Bogotá days, both ends included; by default from the 1st of this month to today
    const today = bogotaYmd(now);
    const { start: startInterval, end: intervalEnd, lastInstant: endInterval } = bogotaRange({
      from: startDate || `${today.slice(0, 8)}01`,
      to: endDate || today,
    }, now);

    // Every money figure follows the single rule of collections.service.js
    const ledger = await collectionLedger({ tenantId, companyId });
    const { entries, quotas } = ledger;
    const portfolio = portfolioFigures(ledger, now);

    // ==========================================
    // 1. CARTERA POR EDADES, AL DÍA Y SALDO
    // ==========================================
    // Overdue by contract, with the same ranges and rule as Inicio and Cartera: each contract
    // falls in the range of its oldest overdue quota and carries all its overdue money
    const overdue = await overdueByContract({ contract: { $in: ledger.contracts.map((c) => c._id) } }, now, { companyId });
    const rangeFigures = (key) => ({ amount: pesos(overdue.ranges[key].amount), count: overdue.ranges[key].contracts });
    const aging = {
      bucket30: rangeFigures('MORA_1_30'),
      bucket60: rangeFigures('MORA_31_60'),
      bucket90: rangeFigures('MORA_61_90'),
      bucketOver90: rangeFigures('MORA_90_PLUS'),
    };

    // Not yet due: what is still unpaid of the quotas whose due date has not passed (count: quotas)
    const carteraAlDia = { amount: pesos(portfolio.upcoming), count: portfolio.upcomingQuotas };

    // The balance of the contracts in force, split as in Inicio and Cartera
    const saldo = {
      total: pesos(portfolio.balance),
      vencido: pesos(portfolio.overdue),
      porVencer: pesos(portfolio.upcoming),
      sinPlan: pesos(portfolio.unscheduled),
      contratosPlanIncompleto: portfolio.incompletePlans,
    };

    // ==========================================
    // 1B. RECAUDOS (histórico, hoy, intervalo)
    // ==========================================
    const todayRange = bogotaRange({ from: today, to: today }, now);
    const collectedInterval = collectedBetween(entries, startInterval, intervalEnd);
    const recaudos = {
      // What the contracts in force paid, as Inicio and Cartera show it (Siigo included)
      totalCollected: pesos(portfolio.paid),
      collectedToday: pesos(collectedBetween(entries, todayRange.start, todayRange.end)),
      collectedInterval: pesos(collectedInterval),
      startInterval,
      endInterval,
    };

    // ==========================================
    // 1C. RECAUDOS POR MEDIO DE PAGO Y PORCENTAJE DE NO PAGO (en el período)
    // ==========================================
    const bankBreakdown = collectedByBank(entries, startInterval, intervalEnd)
      .map((b) => ({ bank: b.bank, amount: pesos(b.amount), count: b.count }));

    // Goal of the period: what fell due in it; non-payment: what of that is still unpaid
    const expectedInPeriod = dueBetween(quotas, startInterval, intervalEnd);
    const unpaidOfPeriod = unpaidOfDueBetween(quotas, startInterval, intervalEnd);
    const nonPaymentRate = expectedInPeriod > 0 ? Math.round((unpaidOfPeriod / expectedInPeriod) * 100) : 0;

    // ==========================================
    // 2. META VS RECAUDADO POR MES (últimos 6 meses de Bogotá)
    // ==========================================
    const comparison = lastBogotaMonths(6, now).map((month) => ({
      year: month.year,
      month: month.month,
      monthName: month.short,
      label: `${month.short} ${month.year}`,
      expectedAmount: pesos(dueBetween(quotas, month.start, month.end)),
      realAmount: pesos(collectedBetween(entries, month.start, month.end)),
    }));

    // ==========================================
    // 3. RANKING DE CLIENTES (Morosos vs. Cumplidos)
    // ==========================================
    // A. Most delinquent: the overdue contracts with the most money, with the same rule as Cartera
    const delinquentClients = [];
    for (const item of overdue.byContract.slice(0, 10)) {
      const contract = await Contract.findById(item.contract)
        .populate({ path: 'client', select: 'name documentType idNumber phone email' })
        .populate({ path: 'lot', select: 'lotNumber stage manzana nomenclatura propertyType tower floor' });

      if (contract && contract.client) {
        delinquentClients.push({
          clientId: contract.client._id,
          clientName: contract.client.name,
          documentType: documentTypeOf(contract.client),
          clientDocument: contract.client.idNumber,
          lotNumber: contract.lot ? contract.lot.lotNumber : 'N/A',
          lotStage: contract.lot ? contract.lot.stage : 'N/A',
          lateAmount: pesos(item.amount),
          lateQuotasCount: item.quotas,
          daysLate: item.days,
        });
      }
    }

    // B. Best behavior: contracts in force with paid quotas, by the share paid on time (by the end of
    // the grace day, the same calendar as the arrears) and then by the money paid
    const behaviorContractsAggregate = [];
    for (const contract of ledger.contracts) {
      if (contract.status === CONTRACT_TERMINATED) continue;
      const contractQuotas = ledger.quotasByContract.get(String(contract._id)) || [];
      const rules = graceRules(companyId);
      const paidQuotas = contractQuotas.filter((q) => q.status === 'pagado');
      if (paidQuotas.length === 0) continue;
      const onTimePaidCount = paidQuotas.filter((q) => q.paymentDate && q.dueDate
        && bogotaYmd(q.paymentDate) <= graceEndDay(q.dueDate, rules)).length;
      behaviorContractsAggregate.push({
        _id: contract._id,
        paidQuotasCount: paidQuotas.length,
        onTimeRate: (onTimePaidCount / paidQuotas.length) * 100,
        totalPaidAmount: pesos(contractQuotas.reduce((sum, q) => sum + quotaPaidAmount(q), 0)),
      });
    }
    behaviorContractsAggregate.sort((x, y) => y.onTimeRate - x.onTimeRate || y.totalPaidAmount - x.totalPaidAmount);
    behaviorContractsAggregate.splice(10);

    const bestClients = [];
    for (const item of behaviorContractsAggregate) {
      if (item.paidQuotasCount === 0) continue; // Skip contracts with no payments
      const contract = await Contract.findById(item._id)
        .populate({ path: 'client', select: 'name documentType idNumber phone email' })
        .populate({ path: 'lot', select: 'lotNumber stage propertyType tower floor' });

      if (contract && contract.client) {
        bestClients.push({
          clientId: contract.client._id,
          clientName: contract.client.name,
          documentType: documentTypeOf(contract.client),
          clientDocument: contract.client.idNumber,
          lotNumber: contract.lot ? contract.lot.lotNumber : 'N/A',
          lotStage: contract.lot ? contract.lot.stage : 'N/A',
          onTimeRate: item.onTimeRate,
          paidQuotasCount: item.paidQuotasCount,
          totalPaidAmount: item.totalPaidAmount
        });
      }
    }

    res.status(200).json({
      success: true,
      data: {
        aging,
        carteraAlDia,
        saldo,
        recaudos,
        expectedInPeriod: pesos(expectedInPeriod),
        nonPaymentRate,
        bankBreakdown,
        comparison,
        delinquentClients,
        bestClients,
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Detailed Lots Report: All lots classified by 9 status categories
 */
export const getLotsReport = async (req, res, next) => {
  try {
    const { tenantId, companyId } = req.user;

    const lots = await Lot.find({ tenantId, companyId, isDeleted: { $ne: true } })
      .populate('sellerId', { path: 'accountId', select: 'fullName' })
      .populate('reservationBy', 'name documentType idNumber')
      .sort({ stage: 1, manzana: 1, lotNumber: 1 });

    // The sale in force of each lot (a terminated contract is history, not the lot's buyer)
    const contracts = await Contract.find({ tenantId, companyId, status: NOT_TERMINATED })
      .populate('client', 'name documentType idNumber phone')
      .populate('lot', 'nomenclature stage manzana lotNumber status')
      .populate({ path: 'sellerId', select: 'accountId', populate: { path: 'accountId', select: 'fullName' } });

    const contractMapByLotId = new Map();
    contracts.forEach((c) => {
      if (c.lot) contractMapByLotId.set(c.lot._id ? c.lot._id.toString() : c.lot.toString(), c);
    });

    // Real "pagado en su totalidad": all quotas of the contract are paid
    const contractIds = contracts.map((c) => c._id);
    const paidContractIds = new Set();
    if (contractIds.length > 0) {
      const quotas = await Quota.find({ contract: { $in: contractIds }, tenantId, companyId }).select('contract status');
      const quotaCountByContract = new Map();
      const paidCountByContract = new Map();
      quotas.forEach((q) => {
        const key = q.contract.toString();
        quotaCountByContract.set(key, (quotaCountByContract.get(key) || 0) + 1);
        if (q.status === 'pagado') paidCountByContract.set(key, (paidCountByContract.get(key) || 0) + 1);
      });
      quotaCountByContract.forEach((total, key) => {
        if (total > 0 && paidCountByContract.get(key) === total) paidContractIds.add(key);
      });
    }

    // Classify counts into the specific categories
    const summary = {
      total: lots.length,
      vendido: 0,
      disponible: 0,
      separado: 0,
      apartado: 0,
      pagadoTotalidad: 0,
      enEscrituracion: 0,
      conPazYSalvo: 0,
      enRequerimiento: 0,
      enNegociacion: 0,
    };

    const classifiedLots = lots.map((l) => {
      const contract = contractMapByLotId.get(l._id.toString());
      let stateCategory = l.status || 'disponible';

      if (contract) {
        const negotiation = (contract.negotiation || '').trim();
        if (contract.juridicalRequirement || contract.status === 'REQUERIMIENTO') {
          stateCategory = 'en_requerimiento';
        } else if (negotiation && negotiation !== 'Venta Directa') {
          stateCategory = 'en_negociacion';
        } else if (contract.status === 'ESCRITURACION') {
          stateCategory = 'en_escrituracion';
        } else if (contract.status === 'PAZ_Y_SALVO') {
          stateCategory = 'con_paz_y_salvo';
        } else if (contract.status === 'PAGADO_TOTAL' || contract.status === 'PAGADO') {
          stateCategory = 'pagado_totalidad';
        } else if (paidContractIds.has(contract._id.toString())) {
          stateCategory = 'pagado_totalidad';
        } else if (l.status === 'vendido') {
          stateCategory = 'vendido';
        }
      }

      if (stateCategory === 'vendido') summary.vendido += 1;
      else if (stateCategory === 'disponible') summary.disponible += 1;
      else if (stateCategory === 'separado') summary.separado += 1;
      else if (stateCategory === 'apartado') summary.apartado += 1;
      else if (stateCategory === 'pagado_totalidad') summary.pagadoTotalidad += 1;
      else if (stateCategory === 'en_escrituracion') summary.enEscrituracion += 1;
      else if (stateCategory === 'con_paz_y_salvo') summary.conPazYSalvo += 1;
      else if (stateCategory === 'en_requerimiento') summary.enRequerimiento += 1;
      else if (stateCategory === 'en_negociacion') summary.enNegociacion += 1;
      else summary.disponible += 1;

      const contractSellerName = contract?.sellerId?.accountId?.fullName;
      return {
        _id: l._id,
        nomenclature: l.nomenclature,
        stage: l.stage,
        manzana: l.manzana,
        lotNumber: l.lotNumber,
        area: l.area,
        price: l.price,
        status: l.status,
        stateCategory,
        client: contract?.client?.name || l.reservationBy?.name || 'N/A',
        seller: contractSellerName || contract?.commercial || l.sellerId?.accountId?.fullName || 'N/A',
      };
    });

    res.status(200).json({
      success: true,
      data: {
        summary,
        lots: classifiedLots,
      },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Sales report per advisor: sales, amounts sold, and collection on those sales.
 * Supports optional from/to date range (default: current month).
 */
export const getAdvisorReport = async (req, res, next) => {
  try {
    const { tenantId, companyId, role, userId } = req.user;
    const { from, to } = req.query;

    // The period in Bogotá days, both ends included (default: this month)
    const { start: startPeriod, end: periodEnd, lastInstant: endPeriod } = bogotaRange({ from, to });

    const contractMatch = {
      tenantId: new mongoose.Types.ObjectId(tenantId),
      companyId: new mongoose.Types.ObjectId(companyId),
      contractDate: { $gte: startPeriod, $lte: endPeriod },
      status: NOT_TERMINATED,
    };
    // Seller roles only see their own rows (personal report)
    if (['ejecutivo_comercial', 'vendedor', 'agent'].includes(role)) {
      contractMatch.sellerId = new mongoose.Types.ObjectId(userId);
    }

    // 1. Sales per advisor in the period
    const contractAgg = await Contract.aggregate([
      {
        $match: contractMatch,
      },
      {
        $group: {
          _id: '$sellerId',
          ventas: { $sum: 1 },
          valorVendido: { $sum: { $ifNull: ['$totalValue', 0] } },
        },
      },
    ]);

    const sellerIds = contractAgg.map((c) => c._id).filter(Boolean);

    // 2. Collection per advisor in the period (the ledger: money by payment date) over all the
    // advisor's contracts, and the initial quotas of the sales of the period
    const ledger = await collectionLedger({
      tenantId,
      companyId,
      ...(contractMatch.sellerId ? { sellerId: contractMatch.sellerId } : {}),
    });
    const sellerOfContract = new Map(ledger.contracts.map((c) => [String(c._id), c.sellerId ? String(c.sellerId) : null]));
    const soldInPeriod = new Set((await Contract.find(contractMatch).select('_id').lean()).map((c) => String(c._id)));
    const quotaAggMap = new Map();
    const rowOf = (sellerId) => {
      if (!quotaAggMap.has(sellerId)) quotaAggMap.set(sellerId, { _id: sellerId, recaudo: 0, recaudoInicial: 0, valorInicialTotal: 0 });
      return quotaAggMap.get(sellerId);
    };
    for (const entry of ledger.entries) {
      if (!entry.date || entry.date < startPeriod || entry.date >= periodEnd) continue;
      const sellerId = sellerOfContract.get(String(entry.contract));
      if (!sellerId || !sellerIds.some((id) => String(id) === sellerId)) continue;
      const row = rowOf(sellerId);
      row.recaudo += entry.amount;
      if (entry.quotaType === 'inicial') row.recaudoInicial += entry.amount;
    }
    for (const [contractId, contractQuotas] of ledger.quotasByContract) {
      if (!soldInPeriod.has(contractId)) continue;
      const sellerId = sellerOfContract.get(contractId);
      if (!sellerId) continue;
      rowOf(sellerId).valorInicialTotal += contractQuotas
        .filter((q) => q.type === 'inicial' && q.status !== 'anulada')
        .reduce((sum, q) => sum + (q.value || 0), 0);
    }
    const quotaAgg = [...quotaAggMap.values()];

    const quotaBySeller = new Map(quotaAgg.map((q) => [q._id?.toString(), q]));

    // 2B. Commission progress per advisor (for the sales of the period)
    const contractIds = await Contract.distinct('_id', {
      tenantId,
      companyId,
      contractDate: { $gte: startPeriod, $lte: endPeriod },
    });
    const commissionAgg = await Commission.aggregate([
      {
        $match: {
          tenantId: new mongoose.Types.ObjectId(tenantId),
          companyId: new mongoose.Types.ObjectId(companyId),
          contractId: { $in: contractIds },
        },
      },
      { $unwind: '$installments' },
      {
        $group: {
          _id: '$sellerId',
          // Installments cancelled by a terminated contract were never earned
          comisionGenerada: {
            $sum: { $cond: [{ $eq: ['$installments.status', 'CANCELLED'] }, 0, '$installments.amount'] },
          },
          comisionDisponible: {
            $sum: { $cond: [{ $eq: ['$installments.status', 'AVAILABLE'] }, '$installments.amount', 0] },
          },
          comisionRadicada: {
            $sum: { $cond: [{ $eq: ['$installments.status', 'FILED'] }, '$installments.amount', 0] },
          },
          comisionAprobada: {
            $sum: { $cond: [{ $eq: ['$installments.status', 'APPROVED'] }, '$installments.amount', 0] },
          },
          comisionPagada: {
            $sum: { $cond: [{ $eq: ['$installments.status', 'PAID'] }, '$installments.amount', 0] },
          },
        },
      },
    ]);
    const commissionBySeller = new Map(commissionAgg.map((c) => [c._id?.toString(), c]));

    // 3. Advisor names
    const advisorUsers = await User.find({ _id: { $in: sellerIds }, tenantId }).populate({
      path: 'accountId',
      select: 'fullName email',
    });
    const advisorMap = new Map(advisorUsers.map((u) => [u._id.toString(), u]));

    // 4. Build rows (contracts without sellerId appear as "Sin asesor")
    const advisors = contractAgg
      .map((item) => {
        const quota = quotaBySeller.get(item._id?.toString()) || {};
        const commission = commissionBySeller.get(item._id?.toString()) || {};
        const advisor = item._id ? advisorMap.get(item._id.toString()) : null;
        return {
          advisorId: item._id,
          name: advisor?.accountId?.fullName || 'Sin asesor',
          email: advisor?.accountId?.email || '',
          ventas: item.ventas,
          valorVendido: Math.round(item.valorVendido),
          recaudo: Math.round(quota.recaudo || 0),
          recaudoInicial: Math.round(quota.recaudoInicial || 0),
          valorInicialTotal: Math.round(quota.valorInicialTotal || 0),
          comisionGenerada: Math.round(commission.comisionGenerada || 0),
          comisionDisponible: Math.round(commission.comisionDisponible || 0),
          comisionRadicada: Math.round(commission.comisionRadicada || 0),
          comisionAprobada: Math.round(commission.comisionAprobada || 0),
          comisionPagada: Math.round(commission.comisionPagada || 0),
        };
      })
      .sort((a, b) => b.valorVendido - a.valorVendido);

    const totals = advisors.reduce(
      (acc, a) => {
        acc.ventas += a.ventas;
        acc.valorVendido += a.valorVendido;
        acc.recaudo += a.recaudo;
        acc.recaudoInicial += a.recaudoInicial;
        acc.valorInicialTotal += a.valorInicialTotal;
        acc.comisionGenerada += a.comisionGenerada;
        acc.comisionDisponible += a.comisionDisponible;
        acc.comisionRadicada += a.comisionRadicada;
        acc.comisionAprobada += a.comisionAprobada;
        acc.comisionPagada += a.comisionPagada;
        return acc;
      },
      { ventas: 0, valorVendido: 0, recaudo: 0, recaudoInicial: 0, valorInicialTotal: 0,
        comisionGenerada: 0, comisionDisponible: 0, comisionRadicada: 0, comisionAprobada: 0, comisionPagada: 0 }
    );

    res.status(200).json({
      success: true,
      data: {
        advisors,
        totals,
        from: startPeriod,
        to: endPeriod,
      },
    });
  } catch (error) {
    next(error);
  }
};

import express from 'express';
import mongoose from 'mongoose';
import Client from '../models/Client.js';
import Contract from '../models/Contract.js';
import CollectionAction, { ACTION_CHANNELS, ACTION_RESULTS } from '../models/CollectionAction.js';
import { protect, checkPermission } from '../middleware/auth.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { authorIdOf } from '../utils/actor.js';
import { PERMISSIONS } from '../config/permissions.js';
import { parseBusinessDate } from '../utils/dates.js';
import { BROKEN_WINDOW_DAYS, MAX_PROMISE_DAYS, SELLER_ROLES, endOfBogotaDay, sellerClientIds, withPromiseStates } from '../services/collectionActions.service.js';
import { bogotaDay, startOfBogotaDay } from '../services/statementSummary.service.js';

const router = express.Router();

router.use(protect);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));

/** Installments an agreement can have */
const MAX_INSTALLMENTS = 12;
/** Follow-up notes one action can have */
const MAX_FOLLOW_UPS = 50;
const PROMISE_STATES = ['vigente', 'en_revision', 'cumplida', 'incumplida', 'reemplazada'];
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * GET /api/collection-actions?companyId=&clientId=&promise=<state>&due=today&page=&limit=
 * The project's collection actions, newest first, each promise with its state (see withPromiseStates).
 * Sellers only see the actions on their clients. With `promise`, only promises in that state (broken
 * and replaced ones from the last BROKEN_WINDOW_DAYS days, as Pendientes counts them); `due=today`,
 * the open ones due today.
 */
router.get('/', companyMiddleware, checkPermission(PERMISSIONS.CARTERA_FOLLOWUP), async (req, res, next) => {
  try {
    const { tenantId, companyId, role, userId } = req.user;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const filter = { tenantId, companyId };

    if (req.query.clientId) {
      if (!mongoose.isValidObjectId(req.query.clientId)) return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
      filter.clientId = req.query.clientId;
    }
    if (SELLER_ROLES.includes(role)) {
      const own = (await sellerClientIds({ tenantId, companyId, userId })).map(String);
      filter.clientId = filter.clientId ? (own.includes(String(filter.clientId)) ? filter.clientId : { $in: [] }) : { $in: own };
    }

    const promise = PROMISE_STATES.includes(req.query.promise) ? req.query.promise : null;
    const dueToday = req.query.due === 'today';
    const today = startOfBogotaDay();
    if (promise || dueToday) {
      // Narrow by date in the query; the state itself comes from the payments. `promise.dueDate` is the
      // agreement's last date and `promise.installments.dueDate` each one's (older agreements have none)
      const windowStart = new Date(today.getTime() - BROKEN_WINDOW_DAYS * DAY_MS);
      const anyDate = (range) => ({ $or: [{ 'promise.installments.dueDate': range }, { 'promise.installments': { $exists: false }, 'promise.dueDate': range }] });
      filter['promise.dueDate'] = { $exists: true };
      if (dueToday) Object.assign(filter, anyDate({ $gte: today, $lte: endOfBogotaDay(today) }));
      else if (promise === 'vigente' || promise === 'en_revision') filter['promise.dueDate'].$gte = windowStart;
      else if (promise === 'incumplida' || promise === 'reemplazada') {
        filter['promise.dueDate'].$gte = windowStart;
        Object.assign(filter, anyDate({ $lt: today }));
      }
    }

    const query = CollectionAction.find(filter)
      .sort(promise || dueToday ? { 'promise.dueDate': promise === 'incumplida' || promise === 'cumplida' ? -1 : 1, createdAt: -1 } : { createdAt: -1 })
      .populate('clientId', 'name documentType idNumber phone')
      .lean();

    let rows;
    let total;
    if (promise || dueToday) {
      const found = await query.limit(1000);
      // Every promise of those clients decides which payment goes to which promise
      const history = found.length
        ? await CollectionAction.find({ tenantId, companyId, clientId: { $in: [...new Set(found.map((a) => String(a.clientId?._id || a.clientId)))] }, 'promise.dueDate': { $exists: true } }).lean()
        : [];
      const all = await withPromiseStates(found, { tenantId, companyId }, new Date(), history);
      const matching = all.filter((action) => (promise ? action.promiseState === promise : true)
        && (!dueToday || (!['cumplida', 'incumplida', 'reemplazada'].includes(action.promiseState) && action.promiseDueToday > 0)));
      total = matching.length;
      rows = matching.slice((page - 1) * limit, page * limit);
    } else {
      const list = await query.skip((page - 1) * limit).limit(limit);
      const history = list.some((a) => a.promise?.dueDate)
        ? await CollectionAction.find({ tenantId, companyId, clientId: { $in: [...new Set(list.map((a) => String(a.clientId?._id || a.clientId)))] }, 'promise.dueDate': { $exists: true } }).lean()
        : [];
      [rows, total] = await Promise.all([
        withPromiseStates(list, { tenantId, companyId }, new Date(), history),
        CollectionAction.countDocuments(filter),
      ]);
    }

    res.json({
      success: true,
      data: {
        actions: rows.map(({ clientId, ...action }) => ({ ...action, client: clientId, clientId: clientId?._id })),
        pagination: { total, page, limit, pages: Math.ceil(total / limit) },
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/collection-actions?companyId=
 * Records a collection action on a client of the project (and optionally one of their contracts).
 * Result «promesa» is a payment agreement: `promise.installments` [{ amount, dueDate }] (1 to 12, on
 * different days, from today to MAX_PROMISE_DAYS), or the older single `promise.amount` and `dueDate`.
 */
router.post('/', companyMiddleware, checkPermission(PERMISSIONS.CARTERA_FOLLOWUP), async (req, res, next) => {
  try {
    const { tenantId, companyId, role, userId, fullName } = req.user;
    const { clientId, contractId, channel, result, notes, promise } = req.body;

    // Agents only look (as in the rest of the panel)
    if (role === 'agent') return res.status(403).json({ success: false, message: 'Tu rol solo puede ver las gestiones' });
    if (!ACTION_CHANNELS.includes(channel)) return res.status(400).json({ success: false, message: 'Elige el medio de la gestión' });
    if (!ACTION_RESULTS.includes(result)) return res.status(400).json({ success: false, message: 'Elige el resultado de la gestión' });
    if (!mongoose.isValidObjectId(clientId)) return res.status(400).json({ success: false, message: 'Elige el cliente' });

    const client = await Client.exists({ _id: clientId, tenantId, companyId });
    if (!client) return res.status(404).json({ success: false, message: 'Cliente no encontrado' });

    if (SELLER_ROLES.includes(role)) {
      const own = (await sellerClientIds({ tenantId, companyId, userId })).map(String);
      if (!own.includes(String(clientId))) return res.status(403).json({ success: false, message: 'Solo puedes registrar gestiones de tus clientes' });
    }

    if (contractId) {
      if (!mongoose.isValidObjectId(contractId)) return res.status(400).json({ success: false, message: 'Contrato no válido' });
      const contract = await Contract.exists({ _id: contractId, client: clientId, tenantId, companyId });
      if (!contract) return res.status(400).json({ success: false, message: 'Ese contrato no es de este cliente' });
    }

    let promiseData;
    if (result === 'promesa') {
      // An agreement in installments, or (older clients) a single amount and date
      const raw = Array.isArray(promise?.installments) ? promise.installments : [{ amount: promise?.amount, dueDate: promise?.dueDate }];
      if (!raw.length) return res.status(400).json({ success: false, message: 'Agrega al menos una cuota al acuerdo' });
      if (raw.length > MAX_INSTALLMENTS) return res.status(400).json({ success: false, message: `El acuerdo puede tener hasta ${MAX_INSTALLMENTS} cuotas` });
      const lastDay = endOfBogotaDay(new Date(startOfBogotaDay().getTime() + MAX_PROMISE_DAYS * DAY_MS));
      const installments = [];
      for (const item of raw) {
        const amount = Number(item?.amount);
        const dueDate = item?.dueDate ? parseBusinessDate(item.dueDate, null) : null;
        if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ success: false, message: 'Escribe cuánto acordó pagar en cada cuota' });
        if (!dueDate || Number.isNaN(dueDate.getTime())) return res.status(400).json({ success: false, message: 'Escribe la fecha de cada cuota del acuerdo' });
        if (dueDate < startOfBogotaDay()) return res.status(400).json({ success: false, message: 'La fecha de una cuota del acuerdo no puede ser anterior a hoy' });
        // The last allowed day counts whole (dates are kept at noon)
        if (dueDate > lastDay) return res.status(400).json({ success: false, message: `El acuerdo puede ser hasta ${MAX_PROMISE_DAYS} días desde hoy` });
        installments.push({ amount, dueDate });
      }
      installments.sort((x, y) => x.dueDate - y.dueDate);
      if (installments.some((item, i) => i > 0 && bogotaDay(item.dueDate) === bogotaDay(installments[i - 1].dueDate))) {
        return res.status(400).json({ success: false, message: 'Dos cuotas del acuerdo tienen la misma fecha: júntalas en una' });
      }
      promiseData = {
        amount: installments.reduce((total, item) => total + item.amount, 0),
        dueDate: installments[installments.length - 1].dueDate,
        installments,
      };
    }

    // A double click or a retry must not leave two identical actions (two promises for one payment)
    const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 2000) : undefined;
    const twin = await CollectionAction.findOne({
      tenantId,
      companyId,
      clientId,
      createdBy: authorIdOf(req.user),
      channel,
      result,
      contractId: contractId || { $in: [null, undefined] },
      createdAt: { $gte: new Date(Date.now() - 60 * 1000) },
      ...(promiseData ? { 'promise.amount': promiseData.amount, 'promise.dueDate': promiseData.dueDate } : { 'promise.dueDate': { $exists: false } }),
    }).sort({ createdAt: -1 });
    if (twin && (twin.notes || '') === (cleanNotes || '')) {
      return res.status(200).json({ success: true, data: twin, duplicate: true });
    }

    const action = await CollectionAction.create({
      tenantId,
      companyId,
      clientId,
      contractId: contractId || undefined,
      channel,
      result,
      notes: cleanNotes,
      promise: promiseData,
      createdBy: authorIdOf(req.user),
      createdByName: fullName,
    });

    res.status(201).json({ success: true, data: action });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/collection-actions/:id/notes?companyId=  { text }
 * Adds a follow-up note to an action (what was talked about later). Notes are only appended, never
 * edited or deleted, so the record keeps everything that was agreed.
 */
router.post('/:id/notes', companyMiddleware, checkPermission(PERMISSIONS.CARTERA_FOLLOWUP), async (req, res, next) => {
  try {
    const { tenantId, companyId, role, userId, fullName } = req.user;
    if (role === 'agent') return res.status(403).json({ success: false, message: 'Tu rol solo puede ver las gestiones' });
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, message: 'Gestión no encontrada' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 2000) : '';
    if (!text) return res.status(400).json({ success: false, message: 'Escribe la nota' });

    const action = await CollectionAction.findOne({ _id: req.params.id, tenantId, companyId }).select('clientId followUps').lean();
    if (!action) return res.status(404).json({ success: false, message: 'Gestión no encontrada' });
    if (SELLER_ROLES.includes(role)) {
      const own = (await sellerClientIds({ tenantId, companyId, userId })).map(String);
      if (!own.includes(String(action.clientId))) return res.status(403).json({ success: false, message: 'Solo puedes agregar notas a gestiones de tus clientes' });
    }
    if ((action.followUps || []).length >= MAX_FOLLOW_UPS) return res.status(400).json({ success: false, message: `Esta gestión ya tiene ${MAX_FOLLOW_UPS} notas: registra una gestión nueva` });

    const note = { text, createdBy: authorIdOf(req.user), createdByName: fullName, createdAt: new Date() };
    const updated = await CollectionAction.findOneAndUpdate(
      { _id: action._id, tenantId, companyId },
      { $push: { followUps: note } },
      { new: true },
    ).lean();
    res.status(201).json({ success: true, data: updated });
  } catch (error) {
    next(error);
  }
});

export default router;

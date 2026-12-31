import express from 'express';
import mongoose from 'mongoose';
import Client from '../models/Client.js';
import CallLog from '../models/CallLog.js';
import UserCompany from '../models/UserCompany.js';
import { protect, teamOnly } from '../middleware/auth.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { stackForLog } from '../utils/logPrivacy.js';

const router = express.Router();

// The client's calls belong to the team of its project: the tenant owner, or a member assigned to it
const canSeeClient = async (user, client) => {
  if (client.tenantId.toString() !== user.tenantId) return false;
  if (['superadmin', 'tenant_admin'].includes(user.role)) return true;
  // «Ver como» without a person: the project of the view, as someone of its team
  if (user.viewAs && !user.viewAs.userId) return String(client.companyId) === user.viewAs.companyId;
  return Boolean(await UserCompany.exists({ userId: user.userId, companyId: client.companyId, tenantId: client.tenantId }));
};

/**
 * POST /api/ai/call-logs
 * Guarda el registro de una llamada finalizada (llamado desde el frontend al colgar).
 * Upsert por conversationId para no duplicar registros.
 */
router.post('/call-logs', protect, teamOnly, requireBusinessType('real_estate'), async (req, res) => {
  try {
    const {
      clientId,
      conversationId,
      intent,
      durationSeconds,
      status,
      transcript,
      paymentPromise,
    } = req.body;

    if (!clientId || !mongoose.Types.ObjectId.isValid(clientId)) {
      return res.status(400).json({ error: 'El campo clientId es requerido y debe ser un ObjectId válido.' });
    }

    const cliente = await Client.findById(clientId);
    if (!cliente) {
      return res.status(404).json({ error: 'Cliente no encontrado.' });
    }

    if (!(await canSeeClient(req.user, cliente))) {
      return res.status(403).json({ error: 'No tienes acceso a este cliente.' });
    }

    const updateData = {
      client: cliente._id,
      tenantId: cliente.tenantId,
      companyId: cliente.companyId,
      intent: intent || 'general',
      durationSeconds: Number(durationSeconds) || 0,
      status: status || 'completed',
      transcript: Array.isArray(transcript) ? transcript : [],
    };

    if (paymentPromise && (paymentPromise.promisedDate || paymentPromise.amount || paymentPromise.notes)) {
      updateData.paymentPromise = paymentPromise;
    }

    let callLog;
    if (conversationId) {
      callLog = await CallLog.findOneAndUpdate(
        { conversationId, tenantId: cliente.tenantId, client: cliente._id },
        { $set: updateData },
        { upsert: true, new: true }
      );
    } else {
      callLog = await CallLog.create(updateData);
    }

    res.status(201).json({ success: true, data: { callLog } });
  } catch (error) {
    // The conversation already belongs to another client
    if (error.code === 11000) {
      return res.status(409).json({ error: 'Esa llamada ya está registrada en otro cliente.' });
    }
    console.error('Error guardando call log:', stackForLog(error));
    res.status(500).json({ error: 'Ocurrió un error al guardar el registro de la llamada.' });
  }
});

/**
 * GET /api/ai/call-logs/client/:clientId
 * Historial de llamadas de un cliente, solo para el equipo de su proyecto.
 * Excluye registros en progreso (in_progress) que aún no terminaron.
 */
router.get('/call-logs/client/:clientId', protect, teamOnly, requireBusinessType('real_estate'), async (req, res) => {
  try {
    const { clientId } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    if (!mongoose.Types.ObjectId.isValid(clientId)) {
      return res.status(400).json({ error: 'clientId no válido.' });
    }

    const cliente = await Client.findById(clientId);
    if (!cliente) {
      return res.status(404).json({ error: 'Cliente no encontrado.' });
    }

    if (!(await canSeeClient(req.user, cliente))) {
      return res.status(403).json({ error: 'No tienes acceso a este cliente.' });
    }

    const filter = { client: cliente._id, status: { $ne: 'in_progress' } };

    const [callLogs, total] = await Promise.all([
      CallLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('client', 'name documentType idNumber phone'),
      CallLog.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: {
        callLogs,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error consultando call logs:', stackForLog(error));
    res.status(500).json({ error: 'Ocurrió un error al consultar el historial de llamadas.' });
  }
});

export default router;

import express from 'express';
import mongoose from 'mongoose';
import Client from '../models/Client.js';
import CallLog from '../models/CallLog.js';
import { protect } from '../middleware/auth.js';
import { requireBusinessType } from '../middleware/businessType.js';

const router = express.Router();

/**
 * POST /api/ai/call-logs
 * Guarda el registro de una llamada finalizada (llamado desde el frontend al colgar).
 * Upsert por conversationId para no duplicar registros.
 */
router.post('/call-logs', protect, requireBusinessType('real_estate'), async (req, res) => {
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

    if (cliente.tenantId.toString() !== req.user.tenantId) {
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
        { conversationId },
        { $set: updateData },
        { upsert: true, new: true }
      );
    } else {
      callLog = await CallLog.create(updateData);
    }

    res.status(201).json({ success: true, data: { callLog } });
  } catch (error) {
    console.error('Error guardando call log:', error);
    res.status(500).json({ error: 'Ocurrió un error al guardar el registro de la llamada.' });
  }
});

/**
 * GET /api/ai/call-logs/client/:clientId
 * Historial de llamadas de un cliente (autenticado con JWT, tal como está configurado).
 * Excluye registros en progreso (in_progress) que aún no terminaron.
 */
router.get('/call-logs/client/:clientId', protect, requireBusinessType('real_estate'), async (req, res) => {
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

    if (cliente.tenantId.toString() !== req.user.tenantId) {
      return res.status(403).json({ error: 'No tienes acceso a este cliente.' });
    }

    const filter = { client: cliente._id, status: { $ne: 'in_progress' } };

    const [callLogs, total] = await Promise.all([
      CallLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('client', 'name idNumber phone'),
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
    console.error('Error consultando call logs:', error);
    res.status(500).json({ error: 'Ocurrió un error al consultar el historial de llamadas.' });
  }
});

export default router;

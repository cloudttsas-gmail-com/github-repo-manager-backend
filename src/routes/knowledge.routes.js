import express from 'express';
import KnowledgeBase from '../models/KnowledgeBase.js';
import { protect, checkPermission, teamOnly } from '../middleware/auth.js';
import { PERMISSIONS } from '../config/permissions.js';
import { escapeRegex } from '../utils/regex.js';
import { logAudit } from '../utils/auditLogger.js';
import { tenantMiddleware } from '../middleware/tenant.js';
import { requireBusinessType } from '../middleware/businessType.js';
import { companyMiddleware } from '../middleware/company.js';
import { stackForLog } from '../utils/logPrivacy.js';

const router = express.Router();

router.use(protect);
router.use(teamOnly);
router.use(tenantMiddleware);
router.use(requireBusinessType('real_estate'));

// The whole team reads the answers; whoever runs the collection writes them
const canWrite = checkPermission(PERMISSIONS.COBRANZA_CAMPAIGNS);

/**
 * GET /api/knowledge?companyId=xxx&categoria=pagos&search=...
 * Lista la base de conocimiento de la empresa (solo activas o todas con includeInactive).
 */
router.get('/', companyMiddleware, async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const filter = { tenantId, companyId };

    if (req.query.categoria && req.query.categoria !== 'ALL') {
      filter.categoria = req.query.categoria;
    }
    if (req.query.activo !== undefined && req.query.activo !== 'ALL') {
      filter.activo = req.query.activo === 'true';
    }
    if (req.query.search) {
      const pattern = { $regex: escapeRegex(String(req.query.search)), $options: 'i' };
      filter.$or = [{ pregunta: pattern }, { respuesta: pattern }, { keywords: pattern }];
    }

    const [entries, total] = await Promise.all([
      KnowledgeBase.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      KnowledgeBase.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: { entries, total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('Error listando base de conocimiento:', stackForLog(error));
    res.status(500).json({ error: 'Ocurrió un error al listar la base de conocimiento.' });
  }
});

/**
 * POST /api/knowledge?companyId=xxx
 * Crea una entrada en la base de conocimiento de la empresa.
 */
router.post('/', canWrite, companyMiddleware, async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const { pregunta, respuesta, keywords, categoria, activo } = req.body;

    if (!pregunta || !respuesta) {
      return res.status(400).json({ error: 'Los campos pregunta y respuesta son requeridos.' });
    }

    const entry = await KnowledgeBase.create({
      tenantId,
      companyId,
      pregunta,
      respuesta,
      keywords: Array.isArray(keywords) ? keywords : [],
      categoria: categoria || 'general',
      activo: activo !== undefined ? activo : true,
    });

    await logAudit(req, { action: 'CREATE_KNOWLEDGE', module: 'KNOWLEDGE', targetId: String(entry._id), details: { pregunta: entry.pregunta } });
    res.status(201).json({ success: true, data: { entry } });
  } catch (error) {
    console.error('Error creando entrada de conocimiento:', stackForLog(error));
    res.status(500).json({ error: 'Ocurrió un error al crear la entrada.' });
  }
});

/**
 * PUT /api/knowledge/:id?companyId=xxx
 * Actualiza una entrada de la empresa.
 */
router.put('/:id', canWrite, companyMiddleware, async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const entry = await KnowledgeBase.findOne({ _id: req.params.id, tenantId, companyId });

    if (!entry) {
      return res.status(404).json({ error: 'Entrada no encontrada.' });
    }

    const { pregunta, respuesta, keywords, categoria, activo } = req.body;
    if (pregunta !== undefined) entry.pregunta = pregunta;
    if (respuesta !== undefined) entry.respuesta = respuesta;
    if (keywords !== undefined) entry.keywords = Array.isArray(keywords) ? keywords : [];
    if (categoria !== undefined) entry.categoria = categoria;
    if (activo !== undefined) entry.activo = activo;

    await entry.save();
    await logAudit(req, { action: 'UPDATE_KNOWLEDGE', module: 'KNOWLEDGE', targetId: String(entry._id), details: { pregunta: entry.pregunta } });
    res.json({ success: true, data: { entry } });
  } catch (error) {
    console.error('Error actualizando entrada de conocimiento:', stackForLog(error));
    res.status(500).json({ error: 'Ocurrió un error al actualizar la entrada.' });
  }
});

/**
 * DELETE /api/knowledge/:id?companyId=xxx
 * Elimina una entrada de la empresa.
 */
router.delete('/:id', canWrite, companyMiddleware, async (req, res) => {
  try {
    const { tenantId, companyId } = req.user;
    const entry = await KnowledgeBase.findOneAndDelete({ _id: req.params.id, tenantId, companyId });

    if (!entry) {
      return res.status(404).json({ error: 'Entrada no encontrada.' });
    }

    await logAudit(req, { action: 'DELETE_KNOWLEDGE', module: 'KNOWLEDGE', targetId: String(entry._id), details: { pregunta: entry.pregunta } });
    res.json({ success: true, message: 'Entrada eliminada correctamente.' });
  } catch (error) {
    console.error('Error eliminando entrada de conocimiento:', stackForLog(error));
    res.status(500).json({ error: 'Ocurrió un error al eliminar la entrada.' });
  }
});

export default router;

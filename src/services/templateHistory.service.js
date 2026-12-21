import TemplateVersion from '../models/TemplateVersion.js';
import TemplateMedia from '../models/TemplateMedia.js';
import AppError from '../utils/AppError.js';
import { authorIdOf, realRoleOf } from '../utils/actor.js';

/**
 * History of a project's WhatsApp templates. Every create, edit and restore made from Operix is
 * recorded with who did it and under which role; the first time a template is changed, its version
 * in Meta is kept first (`found`), so there is always something to go back to.
 */

const key = (company, template) => ({ companyId: company._id, name: template.name, language: template.language });

/** { userId, name, role } of the person acting, or undefined for Operix itself. */
export const actorOf = (user) => (user ? { userId: authorIdOf(user), name: user.fullName || '', role: realRoleOf(user) || '' } : undefined);

const mediaOf = async (company, template) => {
  const media = await TemplateMedia.findOne(key(company, template)).lean();
  return media ? { source: media.source, fileUrl: media.fileUrl, fileName: media.fileName } : undefined;
};

/** Records one version. `template` is { id?, name, language, category?, parameter_format?, components }. */
export const recordVersion = async (company, template, { action, actor, restoredFrom, fromStatus } = {}) => TemplateVersion.create({
  tenantId: company.tenantId,
  companyId: company._id,
  templateId: template.id ? String(template.id) : undefined,
  name: template.name,
  language: template.language,
  category: template.category,
  parameterFormat: template.parameter_format,
  components: template.components || [],
  media: await mediaOf(company, template),
  action,
  restoredFrom,
  fromStatus,
  by: actor,
});

/** Keeps the template as Meta has it now when Operix has no version of it yet. */
export const ensureBaseline = async (company, current) => {
  if (await TemplateVersion.exists(key(company, current))) return;
  await recordVersion(company, current, { action: 'found' });
};

/** Versions of a template, newest first. */
export const listVersions = (company, template) => TemplateVersion.find(key(company, template)).sort({ createdAt: -1, _id: -1 }).lean();

export const findVersion = (company, template, versionId) => TemplateVersion.findOne({ ...key(company, template), _id: versionId }).lean();

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// Meta lets an approved template be edited once in 24 hours and 10 times in 30 days
export const EDITS_PER_DAY_WINDOW = DAY;
export const EDITS_PER_MONTH = 10;

const bogota = (date) => date.toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'long', timeStyle: 'short' });

/**
 * Refuses (429) an edit or restore of an approved template that Meta would refuse for its limits,
 * with the date it can be done again. Counts the edits Operix sent while the template was approved
 * (older versions, without `fromStatus`, count too); edits made in Meta's own manager are not seen
 * here, so Meta may still refuse and its answer reaches the person as a 4xx.
 */
export const assertEditAllowed = async (company, current, now = new Date()) => {
  if (current.status !== 'APPROVED') return;
  const edits = await TemplateVersion.find({
    ...key(company, current),
    action: { $in: ['edited', 'restored'] },
    fromStatus: { $in: ['APPROVED', null] },
    createdAt: { $gte: new Date(now.getTime() - 30 * DAY) },
  }).sort({ createdAt: -1 }).select('createdAt').lean();
  const last = edits[0]?.createdAt;
  if (last && now - last < EDITS_PER_DAY_WINDOW) {
    throw new AppError(`Meta permite editar una plantilla aprobada una vez cada 24 horas. Esta se editó el ${bogota(last)}: podrás volver a editarla desde el ${bogota(new Date(last.getTime() + EDITS_PER_DAY_WINDOW))}.`, 429);
  }
  if (edits.length >= EDITS_PER_MONTH) {
    const oldest = edits[EDITS_PER_MONTH - 1].createdAt;
    throw new AppError(`Meta permite editar una plantilla aprobada ${EDITS_PER_MONTH} veces en 30 días y esta ya llegó al límite: podrás volver a editarla desde el ${bogota(new Date(oldest.getTime() + 30 * DAY))}.`, 429);
  }
};

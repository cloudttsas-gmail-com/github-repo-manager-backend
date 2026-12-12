import Company from '../models/Company.js';

/**
 * Per project: which WhatsApp notices (operix_* templates) the project sends on its own to its buyers
 * and team. Each project decides; the superadmin can change it from inside the project. A notice that
 * is off leaves no project's number of that project: sendCompanyNotice refuses it and the queue drops
 * it. Email, when the flow has one, still goes out. Stored in Company.disabledNotices.
 * `label` says what turns on or off, as the panel shows it; `locked` says why it cannot be turned off.
 */
export const NOTICE_SWITCHES = {
  codigo: {
    label: 'Códigos de verificación que este proyecto envía a sus compradores',
    locked: 'No se puede apagar: sin este código los compradores no entran al portal ni reportan pagos.',
  },
  bienvenida: { label: 'Bienvenida que este proyecto envía a sus compradores al registrarlos' },
  validar_datos: { label: 'Solicitud de confirmar los datos de contacto que este proyecto envía a sus compradores' },
  plan_pagos: { label: 'Plan de pagos que este proyecto envía a sus compradores al vender' },
  plan_actualizado: { label: 'Plan de pagos actualizado que este proyecto envía a sus compradores cuando cambia' },
  cuota_por_vencer: { label: 'Recordatorios de cobro antes del vencimiento que este proyecto envía a sus compradores' },
  cuota_vencida: { label: 'Recordatorios de cobro de cuotas vencidas que este proyecto envía a sus compradores' },
  pago_recibido: { label: 'Recibos de pago que este proyecto envía a sus compradores' },
  pago_rechazado: { label: 'Avisos de pago rechazado que este proyecto envía a sus compradores' },
  aviso_comision: { label: 'Avisos de comisiones que este proyecto envía a su equipo (asesores y contabilidad)' },
  cambio_plazo: { label: 'Avisos de cambio de plazo de la cuota inicial que este proyecto envía a quien lo autoriza' },
  estado_cuenta: { label: 'Estados de cuenta que el equipo de este proyecto envía por WhatsApp desde Clientes' },
};

/** The switch a notice goes by: the holiday version of a reminder follows the reminder. */
export const switchKeyOf = (notice) => (notice === 'cuota_por_vencer_festivo' ? 'cuota_por_vencer' : notice);

/** False when the project turned the notice off. A locked notice is always on. */
export const isNoticeEnabled = (company, notice) => (
  Boolean(NOTICE_SWITCHES[notice]?.locked) || !(company?.disabledNotices || []).includes(notice)
);

const switchOf = (company, notice) => ({
  notice,
  template: `operix_${notice}`,
  label: NOTICE_SWITCHES[notice].label,
  enabled: isNoticeEnabled(company, notice),
  locked: NOTICE_SWITCHES[notice].locked || null,
});

/** Every switch of a project with its state, in the order of NOTICE_SWITCHES. */
export const listNoticeSwitches = (company) => Object.keys(NOTICE_SWITCHES).map((notice) => switchOf(company, notice));

/**
 * Turns a notice of a project on or off. Throws { statusCode } for an unknown or locked notice.
 * Returns the switch as listNoticeSwitches gives it.
 */
export const setNoticeEnabled = async (company, notice, enabled) => {
  const definition = NOTICE_SWITCHES[notice];
  const refuse = (message, statusCode) => Object.assign(new Error(message), { statusCode });
  if (!definition) throw refuse('Ese aviso no existe.', 404);
  if (definition.locked && !enabled) throw refuse(definition.locked, 400);
  const updated = await Company.findOneAndUpdate(
    { _id: company._id },
    enabled ? { $pull: { disabledNotices: notice } } : { $addToSet: { disabledNotices: notice } },
    { new: true },
  ).select('disabledNotices').lean();
  return switchOf(updated, notice);
};

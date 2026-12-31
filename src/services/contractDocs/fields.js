import {
  pesosInWords,
  countWithWords,
  percentWithWords,
  dateInWords,
  longDate,
  shortDate,
  calendarDay,
  MONTHS,
} from '../../utils/numberToWords.js';
import { lotLabel } from '../statementSummary.service.js';
import { formatStageName } from '../../utils/propertyIdentifier.js';
import { amortizationTable, initialQuotasTable, initialQuotasDetail, bankAccountsList } from './blocks.js';
import { legalDocumentName } from '../../utils/identityDocument.js';

/**
 * Fields a contract template can insert with {{clave}}. Each one reads the document context
 * (built by contractDocument.service: contract, buyers, lot, project, agency, quotas and the
 * amortization) and returns the text to write, or null when Operix has no value; a missing value
 * prints as a blank line to fill by hand and is listed before downloading.
 *
 * Block fields (`kind: 'block'`) return document blocks (tables, lists) and go alone in a paragraph.
 * Any text field can be given a value for one contract («datos especiales del contrato»).
 *
 * Adding a field is one line. For project rules (they live in the project, `ctx.company`):
 *   percentField('penalidad_desistimiento', 'Penalidad por desistimiento o retracto', (ctx) => ctx.company?.contractClauses?.withdrawalPenaltyPercent),
 * gives «veinte por ciento (20 %)»; countField(…) gives «veinticuatro (24)».
 */

export const money = (value) => `$${Math.round(Number(value) || 0).toLocaleString('es-CO')}`;
const present = (value) => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
const isNumber = (value) => value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value));
const upper = (value) => (present(value) ? String(value).trim().toLocaleUpperCase('es-CO') : null);

const field = (key, label, group, resolve, extra = {}) => ({ key, label, group, kind: 'text', resolve, ...extra });
const block = (key, label, group, resolve, extra = {}) => ({ key, label, group, kind: 'block', resolve, ...extra });

/** A percentage from the project's rules, written out: «veinte por ciento (20 %)». */
export const percentField = (key, label, read, group = 'Reglas del proyecto') =>
  field(key, label, group, (ctx) => (isNumber(read(ctx)) ? percentWithWords(Number(read(ctx))) : null), { sample: 'veinte por ciento (20 %)' });

/** A count of days or months from the project's rules: «noventa (90)». */
export const countField = (key, label, read, group = 'Reglas del proyecto') =>
  field(key, label, group, (ctx) => (isNumber(read(ctx)) ? countWithWords(Number(read(ctx))) : null), { sample: 'noventa (90)' });

const buyerAt = (ctx, index) => ctx.buyers?.[index] || {};
const buyersJoined = (names) => (names.length <= 1 ? names[0] || null : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`);

const buyerIdentification = (buyer) => {
  const name = upper(buyer.name) || '__________________';
  const doc = present(buyer.idNumber) || '__________';
  const place = present(buyer.expeditionPlace);
  return `${name}, mayor de edad, identificado (a) con ${legalDocumentName(buyer)} No. ${doc}${place ? ` de ${place}` : ''}`;
};

const accountLines = (ctx) => (ctx.bankAccounts || []).map((a) => {
  const bank = /^banco\b/i.test(a.banco || '') ? a.banco : `Banco ${a.banco || ''}`.trim();
  const type = a.tipoCuenta ? (/^cuenta\b/i.test(a.tipoCuenta) ? a.tipoCuenta : `Cuenta de ${a.tipoCuenta.toLocaleLowerCase('es-CO')}`) : 'Cuenta';
  return `${bank} – ${type} No. ${a.numeroCuenta}`;
});

const lateRateText = (ctx) => {
  const late = ctx.interest?.late;
  if (!late) return null;
  if (late.rateMode === 'fixed' && isNumber(late.rateEA)) return `una tasa del ${String(late.rateEA).replace('.', ',')} % efectivo anual, sin pasar la máxima legalmente permitida`;
  if (late.rateMode === 'fixedMonthly' && isNumber(late.rateMonthly)) return `una tasa del ${String(late.rateMonthly).replace('.', ',')} % mensual, sin pasar la máxima legalmente permitida`;
  return 'la tasa máxima legalmente permitida';
};

const signingDay = (ctx) => present(ctx.overrides?.fecha_firma_iso) || calendarDay(ctx.contract?.signedAt || ctx.contract?.contractDate || ctx.now || new Date());
const firstQuota = (ctx) => ctx.amortization?.rows?.[0];
const lastQuota = (ctx) => ctx.amortization?.rows?.[ctx.amortization.rows.length - 1];

export const CONTRACT_FIELDS = [
  // Comprador (the contract's client; more buyers are added per contract)
  field('comprador_nombre', 'Nombre del comprador', 'Comprador', (ctx) => upper(buyerAt(ctx, 0).name), { sample: 'LAURA GÓMEZ RÍOS' }),
  field('comprador_documento', 'Número de documento del comprador', 'Comprador', (ctx) => present(buyerAt(ctx, 0).idNumber), { sample: '1.020.304.050' }),
  field('comprador_tipo_documento', 'Tipo de documento del comprador', 'Comprador', (ctx) => (ctx.buyers?.[0] ? legalDocumentName(buyerAt(ctx, 0)) : null), { sample: 'cédula de ciudadanía' }),
  field('comprador_lugar_expedicion', 'Lugar de expedición del documento', 'Comprador', (ctx) => present(buyerAt(ctx, 0).expeditionPlace), { sample: 'Villavicencio' }),
  field('comprador_direccion', 'Dirección del comprador', 'Comprador', (ctx) => present(buyerAt(ctx, 0).address), { sample: 'Calle 10 # 20-30, Acacías' }),
  field('comprador_celular', 'Celular del comprador', 'Comprador', (ctx) => present(buyerAt(ctx, 0).phone), { sample: '300 123 4567' }),
  field('comprador_correo', 'Correo del comprador', 'Comprador', (ctx) => present(buyerAt(ctx, 0).email), { sample: 'laura@correo.com' }),
  field('compradores_nombres', 'Nombres de todos los compradores', 'Comprador', (ctx) => buyersJoined((ctx.buyers || []).map((b) => upper(b.name)).filter(Boolean)), { sample: 'LAURA GÓMEZ RÍOS y PEDRO DÍAZ' }),
  field('compradores_identificacion', 'Compradores con su identificación', 'Comprador', (ctx) => ((ctx.buyers || []).length ? (ctx.buyers || []).map(buyerIdentification).join('; y ') : null), { sample: 'LAURA GÓMEZ RÍOS, mayor de edad, identificado (a) con cédula de ciudadanía No. 1.020.304.050 de Villavicencio' }),

  // Inmueble
  field('lote_numero', 'Número del lote', 'Inmueble', (ctx) => present(ctx.lot?.lotNumber), { sample: '12' }),
  field('lote_manzana', 'Manzana', 'Inmueble', (ctx) => present(ctx.lot?.manzana), { sample: 'B' }),
  field('lote_etapa', 'Etapa', 'Inmueble', (ctx) => present(formatStageName(ctx.lot?.stage, ctx.lot?.propertyType)), { sample: 'Etapa 2' }),
  field('lote_area', 'Área (m²)', 'Inmueble', (ctx) => (isNumber(ctx.lot?.area) ? Number(ctx.lot.area).toLocaleString('es-CO') : null), { sample: '160' }),
  field('lote_nombre', 'Nombre completo del inmueble', 'Inmueble', (ctx) => (ctx.lot ? lotLabel(ctx.lot) : null), { sample: 'Etapa 2 - Mz B - Lote 12' }),

  // Precio y forma de pago
  field('precio_numero', 'Precio en números', 'Precio', (ctx) => (isNumber(ctx.contract?.totalValue) ? money(ctx.contract.totalValue) : null), { sample: '$80.000.000' }),
  field('precio_letras', 'Precio en letras', 'Precio', (ctx) => (isNumber(ctx.contract?.totalValue) ? pesosInWords(ctx.contract.totalValue) : null), { sample: 'OCHENTA MILLONES DE PESOS M/CTE' }),
  field('cuota_inicial_numero', 'Cuota inicial en números', 'Precio', (ctx) => (ctx.amortization?.initial?.length ? money(ctx.amortization.initialTotal) : null), { sample: '$24.000.000' }),
  field('cuota_inicial_letras', 'Cuota inicial en letras', 'Precio', (ctx) => (ctx.amortization?.initial?.length ? pesosInWords(ctx.amortization.initialTotal) : null), { sample: 'VEINTICUATRO MILLONES DE PESOS M/CTE' }),
  field('saldo_financiar_numero', 'Valor a financiar en números', 'Precio', (ctx) => (ctx.amortization?.months ? money(ctx.amortization.total) : null), { sample: '$56.000.000' }),
  field('saldo_financiar_letras', 'Valor a financiar en letras', 'Precio', (ctx) => (ctx.amortization?.months ? pesosInWords(ctx.amortization.total) : null), { sample: 'CINCUENTA Y SEIS MILLONES DE PESOS M/CTE' }),
  field('cuotas_numero', 'Número de cuotas mensuales', 'Precio', (ctx) => (ctx.amortization?.months ? countWithWords(ctx.amortization.months) : null), { sample: 'veinticuatro (24)' }),
  field('valor_cuota', 'Valor de la cuota mensual', 'Precio', (ctx) => (firstQuota(ctx) ? money(firstQuota(ctx).value) : null), { sample: '$2.333.333' }),
  field('primera_cuota_fecha', 'Fecha de la primera cuota', 'Precio', (ctx) => (firstQuota(ctx)?.dueDate ? longDate(firstQuota(ctx).dueDate) : null), { sample: '5 de febrero de 2027' }),
  field('ultima_cuota_fecha', 'Fecha de la última cuota', 'Precio', (ctx) => (lastQuota(ctx)?.dueDate ? longDate(lastQuota(ctx).dueDate) : null), { sample: '5 de enero de 2029' }),
  field('dia_pago', 'Día de pago', 'Precio', (ctx) => {
    const day = ctx.contract?.paymentDay || (firstQuota(ctx)?.dueDate ? Number(calendarDay(firstQuota(ctx).dueDate).slice(8, 10)) : null);
    return day ? countWithWords(day) : null;
  }, { sample: 'cinco (5)' }),
  block('cuota_inicial_detalle', 'Cuota inicial: abonos y saldo (texto)', 'Precio', (ctx) => initialQuotasDetail(ctx), { sample: 'El día 10 de enero de 2027, el(la) PROMITENTE COMPRADOR(A) entregó la suma de…' }),
  block('tabla_cuota_inicial', 'Tabla de la cuota inicial', 'Precio', (ctx) => initialQuotasTable(ctx)),
  block('tabla_amortizacion', 'Tabla de amortización (cuotas)', 'Precio', (ctx) => amortizationTable(ctx)),

  // Cuentas del proyecto
  field('cuentas_bancarias', 'Cuentas bancarias autorizadas (en una línea)', 'Cuentas', (ctx) => (accountLines(ctx).length ? accountLines(ctx).join('; ') : null), { sample: 'Banco Davivienda – Cuenta de ahorros No. 000000000000' }),
  block('cuentas_bancarias_lista', 'Cuentas bancarias autorizadas (una por línea)', 'Cuentas', (ctx) => bankAccountsList(accountLines(ctx))),
  field('cuentas_titular', 'Titular de las cuentas', 'Cuentas', (ctx) => {
    const holders = [...new Set((ctx.bankAccounts || []).map((a) => present(a.titular)).filter(Boolean))];
    return holders.length ? holders.join(', ') : upper(ctx.tenant?.name);
  }, { sample: 'INMOBILIARIA EJEMPLO S.A.S.' }),

  // Inmobiliaria (vendedor)
  field('inmobiliaria_nombre', 'Nombre de la inmobiliaria', 'Inmobiliaria', (ctx) => upper(ctx.tenant?.name), { sample: 'INMOBILIARIA EJEMPLO S.A.S.' }),
  field('inmobiliaria_nit', 'NIT de la inmobiliaria', 'Inmobiliaria', (ctx) => present(ctx.tenant?.nit), { sample: '900.000.000-0' }),
  field('inmobiliaria_domicilio', 'Ciudad del domicilio de la inmobiliaria', 'Inmobiliaria', (ctx) => present(ctx.tenant?.city), { sample: 'Bogotá D.C.' }),
  field('inmobiliaria_direccion', 'Dirección de la inmobiliaria', 'Inmobiliaria', (ctx) => present(ctx.tenant?.address), { sample: 'Calle 1 # 2-3' }),
  field('inmobiliaria_telefono', 'Teléfono de la inmobiliaria', 'Inmobiliaria', (ctx) => present(ctx.tenant?.phone), { sample: '601 555 0000' }),
  field('inmobiliaria_correo', 'Correo de la inmobiliaria', 'Inmobiliaria', (ctx) => present(ctx.tenant?.email), { sample: 'contacto@inmobiliaria.co' }),
  field('representante_nombre', 'Representante legal', 'Inmobiliaria', (ctx) => upper(ctx.tenant?.legalRepresentative?.name), { sample: 'NOMBRE DEL REPRESENTANTE' }),
  field('representante_tipo_documento', 'Tipo de documento del representante', 'Inmobiliaria', (ctx) => present(ctx.tenant?.legalRepresentative?.idType) || (present(ctx.tenant?.legalRepresentative?.idNumber) ? 'cédula de ciudadanía' : null), { sample: 'cédula de ciudadanía' }),
  field('representante_documento', 'Documento del representante legal', 'Inmobiliaria', (ctx) => present(ctx.tenant?.legalRepresentative?.idNumber), { sample: '00.000.000' }),
  field('representante_expedicion', 'Lugar de expedición del documento del representante', 'Inmobiliaria', (ctx) => present(ctx.tenant?.legalRepresentative?.idIssuedIn), { sample: 'Bogotá D.C.' }),

  // Proyecto
  field('proyecto_nombre', 'Nombre del proyecto', 'Proyecto', (ctx) => upper(ctx.company?.name), { sample: 'PROYECTO EJEMPLO' }),
  field('proyecto_telefono', 'WhatsApp o teléfono del proyecto', 'Proyecto', (ctx) => present(ctx.company?.integrations?.whatsappDisplayPhone) || present(ctx.company?.phone), { sample: '+57 300 000 0000' }),
  field('proyecto_correo', 'Correo del proyecto', 'Proyecto', (ctx) => present(ctx.company?.email), { sample: 'proyecto@inmobiliaria.co' }),
  field('asesor_nombre', 'Asesor comercial', 'Proyecto', (ctx) => upper(ctx.sellerName || ctx.contract?.commercial), { sample: 'ASESOR DE EJEMPLO' }),
  field('elaborado_por', 'Elaborado por', 'Proyecto', (ctx) => present(ctx.generatedByName), { sample: 'Persona que genera el documento' }),

  // Firma
  field('ciudad_firma', 'Ciudad de la firma', 'Firma', (ctx) => present(ctx.settings?.signingCity), { sample: 'Acacías – Meta' }),
  field('fecha_firma', 'Fecha de la firma (en letras)', 'Firma', (ctx) => dateInWords(signingDay(ctx)), { sample: 'a los once (11) días del mes de diciembre de dos mil veintiséis (2.026)' }),
  field('fecha_firma_corta', 'Fecha de la firma (dd/mm/aaaa)', 'Firma', (ctx) => shortDate(signingDay(ctx)), { sample: '11/12/2026' }),
  field('fecha_firma_mes', 'Mes de la firma', 'Firma', (ctx) => MONTHS[Number(signingDay(ctx).slice(5, 7)) - 1], { sample: 'diciembre' }),
  field('fecha_contrato', 'Fecha del contrato (venta)', 'Firma', (ctx) => (ctx.contract?.contractDate ? longDate(ctx.contract.contractDate) : null), { sample: '10 de enero de 2027' }),

  // Mora e incumplimiento (configuración de intereses del proyecto, copiada al contrato al vender)
  field('mora_tasa', 'Tasa de los intereses de mora', 'Reglas del proyecto', (ctx) => lateRateText(ctx), { sample: 'la tasa máxima legalmente permitida' }),
  countField('incumplimiento_dias', 'Días de mora para el incumplimiento', (ctx) => ctx.interest?.default?.afterDays),

  // Cláusulas del contrato (Configuración › Cláusulas del contrato); vacío = no aplica
  percentField('penalidad_desistimiento', 'Penalidad por desistimiento o retracto', (ctx) => ctx.company?.contractClauses?.withdrawalPenaltyPercent),
  percentField('clausula_penal_porcentaje', 'Cláusula penal', (ctx) => ctx.company?.contractClauses?.penaltyClausePercent),
  percentField('gastos_traslado', 'Gastos de traslado de lote', (ctx) => ctx.company?.contractClauses?.lotTransferFeePercent),
  countField('plazo_devolucion_meses', 'Plazo para devolver lo pagado (meses)', (ctx) => ctx.company?.contractClauses?.refundTermMonths),
  countField('requerimiento_dias_mora', 'Días de mora para la alarma de requerimiento', (ctx) => ctx.company?.legalRequirementRule?.overdueDays),
];

export const FIELDS_BY_KEY = new Map(CONTRACT_FIELDS.map((f) => [f.key, f]));
export const BLOCK_FIELD_KEYS = new Set(CONTRACT_FIELDS.filter((f) => f.kind === 'block').map((f) => f.key));

/** The list the template editor shows in its picker. */
export const fieldCatalog = () => CONTRACT_FIELDS.map(({ key, label, group, kind, sample }) => ({ key, label, group, kind, sample: sample || null }));

/**
 * Values of every text field for a context: { key: { value, source } }, with source
 * 'contract' (given for this contract), 'operix' or 'missing'.
 */
export const resolveFieldValues = (ctx) => {
  const out = {};
  for (const f of CONTRACT_FIELDS) {
    if (f.kind !== 'text') continue;
    const own = present(ctx.overrides?.[f.key]);
    if (own) {
      out[f.key] = { value: own, source: 'contract' };
      continue;
    }
    let value = null;
    try {
      value = present(f.resolve(ctx));
    } catch {
      value = null;
    }
    out[f.key] = { value, source: value ? 'operix' : 'missing' };
  }
  return out;
};

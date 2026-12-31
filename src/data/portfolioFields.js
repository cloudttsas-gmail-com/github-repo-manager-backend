import { DOCUMENT_TYPES } from '../utils/identityDocument.js';
import { normalizePropertyType } from '../utils/propertyIdentifier.js';

/**
 * The columns of the portfolio template (plantilla de cobranza), explained for the person who matches
 * the columns of a client's own spreadsheet to them («Importar datos», the import wizard).
 *
 * This is the only source of those explanations: the (i) of each column in the app, the suggestions of
 * the wizard and its checks read it. Every sentence says what import.controller.js really does with the
 * column; change the importer and its line here together (tests/importFields.test.js keeps the list of
 * headers equal to the template the importer hands out).
 *
 * `requirement`: 'required' (no row gets in right without it), 'sale' (needed in every sold or reserved
 * unit), 'recommended' (the import works, something is left to fix later) or 'optional'.
 * `aliases` are other headers the importer itself reads for the column; `hints` are words a client's
 * header often has, used only to suggest a match.
 */

export const FIELD_GROUPS = [
  { key: 'unit', label: 'Unidad' },
  { key: 'sale', label: 'Venta' },
  { key: 'buyer', label: 'Comprador' },
  { key: 'advisor', label: 'Asesor' },
  { key: 'plan', label: 'Plan de pagos' },
  { key: 'follow', label: 'Seguimiento' },
  { key: 'computed', label: 'Operix no las lee' },
];

export const REQUIREMENT_LABELS = {
  required: 'Obligatoria',
  sale: 'Obligatoria en ventas',
  recommended: 'Recomendada',
  optional: 'Opcional',
};

const DATE_FORMAT = 'Fecha: día/mes/año';
const MONEY_FORMAT = 'Número en pesos, sin signos ni texto';
const NOTHING = 'Nada: es un dato informativo.';

/** Words of the unit by property type, for the texts that name it. */
const UNIT_WORDS = {
  lotes: { header: 'LOTE', name: 'lote', example: '12' },
  casas: { header: 'CASA', name: 'casa', example: '12' },
  apartamentos: { header: 'APARTAMENTO', name: 'apartamento', example: '502' },
  locales: { header: 'LOCAL', name: 'local', example: '14' },
};

const stageField = {
  key: 'stage',
  header: 'ETAPA',
  group: 'unit',
  type: 'text',
  requirement: 'recommended',
  what: 'La etapa o sector del proyecto donde está la unidad.',
  example: '1',
  format: 'Texto o número',
  ifMissing: 'La unidad queda en la etapa «Desconocida».',
  hints: ['etapa', 'sector', 'fase'],
};

const blockField = {
  key: 'block',
  header: 'MANZANA',
  group: 'unit',
  type: 'text',
  requirement: 'recommended',
  what: 'La manzana de la unidad. Si la celda dice «Mz A», Operix guarda «A».',
  example: 'A',
  format: 'Texto o número',
  ifMissing: 'La unidad queda sin manzana.',
  aliases: ['Manzana', 'Block', 'Manzana (Block)'],
  hints: ['manzana', 'mz'],
};

const towerField = {
  key: 'tower',
  header: 'TORRE',
  group: 'unit',
  type: 'text',
  requirement: 'recommended',
  what: 'La torre o el bloque del apartamento.',
  example: '2',
  format: 'Texto o número',
  ifMissing: 'El apartamento queda sin torre.',
  aliases: ['BLOQUE', 'EDIFICIO'],
  hints: ['torre', 'bloque', 'edificio'],
};

const floorField = {
  key: 'floor',
  header: 'PISO',
  group: 'unit',
  type: 'text',
  requirement: 'recommended',
  what: 'El piso del apartamento.',
  example: '5',
  format: 'Texto o número',
  ifMissing: 'El apartamento queda sin piso.',
  aliases: ['NIVEL'],
  hints: ['piso', 'nivel'],
};

const unitField = (propertyType) => {
  const { header, name, example } = UNIT_WORDS[propertyType];
  return {
    key: 'unit',
    header,
    group: 'unit',
    type: 'text',
    requirement: 'required',
    what: `El número o nombre del ${name}. Con las demás columnas de la unidad forma su identidad: dos filas con la misma identidad son la misma unidad.`,
    example,
    format: 'Texto o número',
    ifMissing: 'La fila se salta: sin unidad no hay nada que importar. Si se repite en dos filas, la segunda escribe sobre la primera.',
    aliases: ['LOTE', 'CASA', 'APARTAMENTO', 'APTO', 'LOCAL', 'UNIDAD', 'Número'].filter((alias) => alias !== header),
    hints: ['lote', 'casa', 'apartamento', 'apto', 'local', 'unidad', 'inmueble'],
  };
};

const IDENTITY_FIELDS = {
  lotes: (type) => [stageField, blockField, unitField(type)],
  casas: (type) => [stageField, blockField, unitField(type)],
  apartamentos: (type) => [stageField, towerField, floorField, unitField(type)],
  locales: (type) => [stageField, unitField(type)],
};

/** Every column after the identity of the unit, in the order of the template. */
const COMMON_FIELDS = [
  {
    key: 'contractDate',
    header: 'FECHA CONTRATO (SELECCIONAR)',
    group: 'sale',
    type: 'date',
    requirement: 'recommended',
    what: 'El día en que se firmó la venta.',
    example: '15/01/2024',
    format: DATE_FORMAT,
    ifMissing: 'El contrato queda sin fecha de firma, y los pagos de la cuota inicial toman como fecha la de inicio de cuotas.',
    aliases: ['FECHA CONTRATO'],
    hints: ['fecha contrato', 'fecha de contrato', 'fecha venta', 'fecha de venta', 'fecha firma', '=fecha'],
  },
  {
    key: 'area',
    header: 'AREA TOTAL',
    group: 'unit',
    type: 'number',
    requirement: 'recommended',
    what: 'El área de la unidad, en metros cuadrados.',
    example: '120',
    format: 'Número',
    ifMissing: 'La unidad queda sin área.',
    aliases: ['METROS 2'],
    hints: ['area', 'área', 'metros', 'm2'],
  },
  {
    key: 'unitState',
    header: 'ESTADO DEL LOTE',
    group: 'unit',
    type: 'choice',
    requirement: 'required',
    what: 'Si la unidad está disponible, apartada o vendida. «Vendido» es una venta con su contrato y su plan de pagos.',
    example: 'Vendido',
    format: 'Una de las opciones',
    values: ['Disponible', 'Apartado', 'Vendido'],
    ifMissing: 'Si la celda queda vacía, la fila entra como una venta firmada, aunque la unidad esté libre. Con otro texto, la fila se rechaza.',
    hints: ['estado del lote', 'estado lote', 'estado', 'disponibilidad', 'contratos'],
  },
  {
    key: 'signed',
    header: 'CONTRATO FIRMADO',
    group: 'sale',
    type: 'yesno',
    requirement: 'recommended',
    what: 'Si el comprador ya firmó el contrato.',
    example: 'Si',
    format: 'Si o No',
    values: ['Si', 'No'],
    ifMissing: 'El contrato queda sin esa marca.',
    hints: ['contrato firmado', 'firmado', 'firma', '=contrato'],
  },
  {
    key: 'appendix',
    header: 'OTRO SI',
    group: 'sale',
    type: 'text',
    requirement: 'optional',
    what: 'El otrosí del contrato, si tiene uno.',
    example: 'Otrosí 1: cambio de plazo',
    format: 'Texto',
    ifMissing: NOTHING,
    hints: ['otro si', 'otrosi', 'otrosí'],
  },
  {
    key: 'negotiation',
    header: 'NEGOCIACIÓN',
    group: 'sale',
    type: 'text',
    requirement: 'optional',
    what: 'Cómo se pactó la venta: de contado, con crédito directo u otra forma.',
    example: 'Crédito directo',
    format: 'Texto',
    ifMissing: NOTHING,
    aliases: ['NEGOCIACION'],
    hints: ['negociacion', 'negociación', 'tipo de venta', 'forma de pago'],
  },
  {
    key: 'listPrice',
    header: 'PRECIO LOTE',
    group: 'unit',
    type: 'money',
    requirement: 'recommended',
    what: 'El precio de lista de la unidad, antes de descuentos.',
    example: '26000000',
    format: MONEY_FORMAT,
    ifMissing: 'Se usa el valor total de la venta como precio de lista.',
    hints: ['precio lote', 'precio de lista', 'precio lista', 'precio'],
  },
  {
    key: 'totalValue',
    header: 'VALOR TOTAL',
    group: 'sale',
    type: 'money',
    requirement: 'sale',
    what: 'Lo que el comprador paga en total por la venta, con la inicial y todas las cuotas.',
    example: '25000000',
    format: MONEY_FORMAT,
    ifMissing: 'El contrato queda sin valor: sale como crítico en Revisión de datos y no recibe avisos automáticos.',
    aliases: ['VALOR DEL CONTRATO'],
    hints: ['valor total', 'valor del contrato', 'valor contrato', 'valor venta', 'valor de venta', 'valor lote', 'valor inmueble', 'valor unidad', 'valor apartamento', 'valor casa', 'valor local'],
  },
  {
    key: 'squareMeterValue',
    header: 'VALOR M2',
    group: 'computed',
    type: 'money',
    requirement: 'optional',
    computed: true,
    what: 'El valor por metro cuadrado. Operix no lo lee al importar.',
    example: '250000',
    format: MONEY_FORMAT,
    ifMissing: NOTHING,
  },
  {
    key: 'advisorName',
    header: 'ASESOR',
    group: 'advisor',
    type: 'text',
    requirement: 'recommended',
    what: 'El nombre del asesor que hizo la venta.',
    example: 'Laura Ejemplo',
    format: 'Texto',
    ifMissing: 'La venta queda sin el nombre del asesor.',
    aliases: ['COMERCIAL'],
    hints: ['asesor', 'comercial', 'vendedor'],
  },
  {
    key: 'advisorId',
    header: 'CEDULA ASESOR',
    group: 'advisor',
    type: 'id',
    requirement: 'recommended',
    what: 'La cédula del asesor. Con ella la venta se enlaza a esa persona del equipo; si todavía no está en el equipo, Operix crea su perfil sin acceso.',
    example: '1020304050',
    format: 'Solo números',
    ifMissing: 'Solo queda el nombre del asesor como texto, sin enlazar a nadie del equipo. Tiene que venir en cada fila: no basta escribirla una vez.',
    hints: ['cedula asesor', 'cédula asesor', 'cc asesor', 'documento asesor'],
  },
  {
    key: 'documentType',
    header: 'TIPO DE DOCUMENTO',
    group: 'buyer',
    type: 'choice',
    requirement: 'optional',
    what: 'El tipo de documento del comprador: cédula, pasaporte u otro.',
    example: 'Cédula de ciudadanía',
    format: 'Una de las opciones; también CC, CE, PPT, NIT o TI',
    values: DOCUMENT_TYPES.map(({ label }) => label),
    ifMissing: 'Un número con letras entra como pasaporte; los demás, como cédula de ciudadanía.',
    aliases: ['TIPO DOCUMENTO', 'TIPO DE CEDULA'],
    hints: ['tipo de documento', 'tipo documento', 'tipo doc', 'tipo de cedula', 'tipo de identificacion', 'tipo identificacion', 'clase de documento'],
  },
  {
    key: 'buyerId',
    header: 'CEDULA',
    group: 'buyer',
    type: 'id',
    requirement: 'sale',
    what: 'El número de documento del comprador. Operix reconoce a cada comprador por su documento.',
    example: '52345678',
    format: 'El número sin puntos; un pasaporte, con sus letras',
    ifMissing: 'En una venta sin cédula y sin pagos, la unidad queda vendida pero sin comprador ni contrato. Si tiene pagos, el comprador se crea con un documento provisional y el contrato queda crítico en Revisión de datos.',
    hints: ['cedula', 'cédula', 'cc', 'documento', 'identificacion', 'identificación', 'nit'],
  },
  {
    key: 'idPlace',
    header: 'LUGAR DE EXPEDICIÓN',
    group: 'buyer',
    type: 'text',
    requirement: 'optional',
    what: 'La ciudad donde se expidió la cédula del comprador.',
    example: 'Bogotá',
    format: 'Texto',
    ifMissing: NOTHING,
    aliases: ['Lugar de expedición'],
    hints: ['expedicion', 'expedición'],
  },
  {
    key: 'buyerName',
    header: 'NOMBRE',
    group: 'buyer',
    type: 'text',
    requirement: 'sale',
    what: 'El nombre completo del comprador.',
    example: 'Ana Ejemplo Prueba',
    format: 'Texto',
    ifMissing: 'El comprador se crea con un nombre provisional, como «CLIENTE_CEDULA_52345678».',
    aliases: ['CLIENTE'],
    hints: ['nombre', 'cliente', 'comprador', 'titular'],
  },
  {
    key: 'address',
    header: 'DIRECCIÓN',
    group: 'buyer',
    type: 'text',
    requirement: 'optional',
    what: 'La dirección del comprador.',
    example: 'Calle 10 # 20-30',
    format: 'Texto',
    ifMissing: NOTHING,
    aliases: ['DIRECCION'],
    hints: ['direccion', 'dirección', 'domicilio'],
  },
  {
    key: 'email',
    header: 'CORREO ELECTRONICO',
    group: 'buyer',
    type: 'email',
    requirement: 'recommended',
    what: 'El correo del comprador. Ahí le llegan los avisos y los recibos por correo.',
    example: 'ana@ejemplo.com',
    format: 'Correo electrónico',
    ifMissing: 'El comprador no recibe correos; sale como dato por completar en Revisión de datos.',
    aliases: ['Correo electrónico'],
    hints: ['correo', 'email', 'e-mail', 'mail'],
  },
  {
    key: 'phone1',
    header: 'TELEFONO N1',
    group: 'buyer',
    type: 'phone',
    requirement: 'sale',
    what: 'El celular principal del comprador: 10 dígitos que empiezan por 3. A este número llegan los avisos por WhatsApp.',
    example: '3105551234',
    format: '10 dígitos, sin espacios ni indicativo',
    ifMissing: 'Sin un celular válido, el contrato queda crítico en Revisión de datos y no recibe avisos automáticos.',
    aliases: ['TELEFONO'],
    hints: ['telefono n1', 'teléfono n1', 'telefono 1', 'celular', 'telefono', 'teléfono', 'movil', 'móvil', 'whatsapp', 'cel 1', 'tel 1'],
  },
  {
    key: 'phone2',
    header: 'TELEFONO N2',
    group: 'buyer',
    type: 'phone',
    requirement: 'optional',
    what: 'Un segundo teléfono del comprador.',
    example: '3115554321',
    format: 'Solo números',
    ifMissing: NOTHING,
    hints: ['telefono n2', 'teléfono n2', 'telefono 2', 'celular 2', 'otro telefono', 'cel 2', 'tel 2', 'movil 2', 'whatsapp 2'],
  },
  {
    key: 'quotaCount',
    header: 'NUMERO DE CUOTAS ',
    group: 'plan',
    type: 'number',
    requirement: 'sale',
    what: 'Cuántas cuotas mensuales tiene el plan, sin contar la cuota inicial.',
    example: '24',
    format: 'Número entero',
    ifMissing: 'Operix lo calcula con el valor total, la inicial y el valor de la cuota cuando da un número entero. Si no, el plan llega solo hasta la última cuota que tiene pago y no se crean las pendientes.',
    aliases: ['NO. CUOTAS', 'NUMERO DE CUOTAS', 'NUMERO CUOTAS', 'PLAZO CUOTAS'],
    hints: ['numero de cuotas', 'número de cuotas', 'no. cuotas', 'plazo', 'cuotas pactadas'],
  },
  {
    key: 'startDate',
    header: 'FECHA INICIO CUOTAS',
    group: 'plan',
    type: 'date',
    requirement: 'sale',
    what: 'El día en que vence la primera cuota mensual. Con ella Operix calcula el vencimiento de todas las demás.',
    example: '05/02/2024',
    format: DATE_FORMAT,
    ifMissing: 'Las cuotas vencen desde el día en que se importa el archivo: aparece una mora o un plazo que no son reales.',
    hints: ['fecha inicio cuotas', 'inicio cuotas', 'fecha primera cuota', 'primera cuota', 'fecha de cuota'],
  },
  {
    key: 'quotaValue',
    header: 'VALOR CUOTA',
    group: 'plan',
    type: 'money',
    requirement: 'sale',
    what: 'El valor de cada cuota mensual.',
    example: '850000',
    format: MONEY_FORMAT,
    ifMissing: 'Las cuotas pendientes se crean en $ 0 y el contrato queda crítico en Revisión de datos.',
    hints: ['valor cuota', 'valor cuotas', 'valor de la cuota', 'cuota mensual'],
  },
  {
    key: 'paymentDay',
    header: 'DIA DE PAGO',
    group: 'plan',
    type: 'number',
    requirement: 'recommended',
    what: 'El día del mes en que vence cada cuota.',
    example: '5',
    format: 'Número del 1 al 31',
    ifMissing: 'Cada cuota vence el mismo día del mes que la fecha de inicio de cuotas.',
    hints: ['dia de pago', 'día de pago', 'dia pago'],
  },
  {
    key: 'bonus',
    header: 'BONO',
    group: 'sale',
    type: 'text',
    requirement: 'optional',
    what: 'El nombre del bono o descuento que se dio en la venta.',
    example: 'Bono de lanzamiento',
    format: 'Texto',
    ifMissing: NOTHING,
    hints: ['bono'],
  },
  {
    key: 'bonusValue',
    header: 'VALOR BONO',
    group: 'sale',
    type: 'money',
    requirement: 'optional',
    what: 'El valor del bono o descuento.',
    example: '500000',
    format: MONEY_FORMAT,
    ifMissing: NOTHING,
    hints: ['valor bono'],
  },
  {
    key: 'initialCount',
    header: '# CUOTA INICIAL',
    group: 'plan',
    type: 'number',
    requirement: 'optional',
    what: 'En cuántos pagos se pactó la cuota inicial.',
    example: '2',
    format: 'Número entero',
    ifMissing: 'Se toma como un solo pago.',
    aliases: ['NO. CUOTAS INICIAL', 'NUMERO DE CUOTAS INICIALES'],
    hints: ['# cuota inicial', 'cuotas inicial', 'numero de cuotas iniciales'],
  },
  {
    key: 'initialTotal',
    header: 'CUOTA INICIAL CONSOLIDADA',
    group: 'computed',
    type: 'money',
    requirement: 'optional',
    computed: true,
    what: 'La suma de los pagos de la cuota inicial. Operix no la lee: toma cada pago de la inicial por separado.',
    example: '6000000',
    format: MONEY_FORMAT,
    ifMissing: NOTHING,
  },
  {
    key: 'collected',
    header: 'RECAUDADO',
    group: 'computed',
    type: 'money',
    requirement: 'optional',
    computed: true,
    what: 'Lo que el comprador ha pagado. Operix no lo lee: lo suma con los pagos de cada cuota.',
    example: '10750000',
    format: MONEY_FORMAT,
    ifMissing: NOTHING,
  },
  {
    key: 'toCollect',
    header: 'POR RECAUDAR',
    group: 'computed',
    type: 'money',
    requirement: 'optional',
    computed: true,
    what: 'Lo que falta por pagar. Operix no lo lee: lo calcula con el plan y los pagos.',
    example: '14250000',
    format: MONEY_FORMAT,
    ifMissing: NOTHING,
  },
  {
    key: 'collectedShare',
    header: '% RECAUDO',
    group: 'computed',
    type: 'text',
    requirement: 'optional',
    computed: true,
    what: 'El porcentaje pagado de la venta. Operix no lo lee: lo calcula.',
    example: '43%',
    format: 'Porcentaje',
    ifMissing: NOTHING,
  },
  {
    key: 'siigo2024',
    header: 'RECAUDADO SIIGO 2024',
    group: 'plan',
    type: 'money',
    requirement: 'optional',
    what: 'Lo que el comprador pagó en 2024 y quedó reportado en Siigo, cuando esos pagos no están cuota por cuota. Operix lo suma a lo pagado de la venta.',
    example: '1500000',
    format: MONEY_FORMAT,
    ifMissing: NOTHING,
    aliases: ['RECAUDO REPORTADO EN SIIGO 2024'],
    hints: ['siigo 2024', 'recaudado siigo 2024', 'recaudo siigo 2024', 'reportado en siigo 2024'],
  },
  {
    key: 'siigo2025',
    header: 'RECAUDADO SIIGO 2025',
    group: 'plan',
    type: 'money',
    requirement: 'optional',
    what: 'Lo que el comprador pagó en 2025 y quedó reportado en Siigo, cuando esos pagos no están cuota por cuota. Operix lo suma a lo pagado de la venta.',
    example: '1500000',
    format: MONEY_FORMAT,
    ifMissing: NOTHING,
    aliases: ['RECAUDO REPORTADO EN SIIGO 2025'],
    hints: ['siigo 2025', 'recaudado siigo 2025', 'recaudo siigo 2025', 'reportado en siigo 2025'],
  },
  {
    key: 'behavior',
    header: 'Comportamiento Cliente',
    group: 'follow',
    type: 'choice',
    requirement: 'optional',
    what: 'Cómo responde el comprador al cobro. Clientes lo usa para filtrar y contar.',
    example: 'Dispuesto a pagar',
    format: 'Una de las opciones; otro texto se guarda como viene',
    values: ['Dispuesto a pagar', 'Indeciso o sin flujo', 'Evasivo - Conflictivo'],
    ifMissing: 'El comprador queda sin comportamiento.',
    aliases: ['COMPORTAMIENTO CLIENTE'],
    hints: ['comportamiento'],
  },
  {
    key: 'legal',
    header: 'Proceso Juridico',
    group: 'follow',
    type: 'text',
    requirement: 'optional',
    what: 'La nota del cobro jurídico de la venta, si tiene uno.',
    example: 'Requerimiento enviado',
    format: 'Texto',
    ifMissing: NOTHING,
    aliases: ['REQUERIMIENTO JURIDICO'],
    hints: ['proceso juridico', 'proceso jurídico', 'juridico', 'jurídico', 'requerimiento'],
  },
  {
    key: 'clearance',
    header: 'PAZ Y SALVO',
    group: 'follow',
    type: 'yesno',
    requirement: 'optional',
    what: 'Si a la venta ya se le dio el paz y salvo.',
    example: 'No',
    format: 'Si, No o «PAZ Y SALVO»',
    values: ['Si', 'No'],
    ifMissing: 'La venta queda sin paz y salvo, salvo que traiga su fecha.',
    hints: ['paz y salvo'],
  },
  {
    key: 'clearanceDate',
    header: 'FECHA PAZ Y SALVO',
    group: 'follow',
    type: 'date',
    requirement: 'optional',
    what: 'El día en que se dio el paz y salvo.',
    example: '20/11/2025',
    format: DATE_FORMAT,
    ifMissing: 'El paz y salvo queda sin fecha.',
    hints: ['fecha paz y salvo'],
  },
  {
    key: 'notes',
    header: 'OBSERVACIONES',
    group: 'follow',
    type: 'text',
    requirement: 'optional',
    what: 'Notas de la venta. Aquí también pueden ir las columnas de tu archivo que no tienen otra columna en Operix.',
    example: 'Cliente puntual',
    format: 'Texto',
    ifMissing: NOTHING,
    hints: ['observaciones', 'observacion', 'observación', 'notas', 'comentarios'],
  },
];

/** The payments of a sale: a group of columns of the client's file that repeats once per quota. */
export const REPEATED_BLOCKS = [
  {
    key: 'initialQuotas',
    label: 'Pagos de la cuota inicial',
    header: 'CUOTA INICIAL {n}',
    count: 5,
    what: 'Cada pago que el comprador hizo de la cuota inicial. En muchas matrices cada pago ocupa varias columnas (fecha, valor, método) y el grupo se repite.',
    parts: [
      {
        key: 'paid',
        label: 'Valor pagado',
        required: true,
        what: 'Lo que el comprador pagó en ese pago de la inicial. Una celda vacía o en 0 es un pago que no se ha hecho.',
        example: '3000000',
      },
      {
        key: 'method',
        label: 'Método de pago',
        required: false,
        what: 'Cómo pagó: efectivo, transferencia, el banco. Si falta, el pago queda como «Importado».',
        example: 'Transferencia',
      },
    ],
  },
  {
    key: 'quotas',
    label: 'Pagos de las cuotas',
    header: 'CUOTA #{n}',
    count: 30,
    what: 'Lo pagado de cada cuota mensual, una cuota por grupo de columnas. Operix pone como fecha de cada pago el vencimiento de su cuota.',
    parts: [
      {
        key: 'paid',
        label: 'Valor pagado',
        required: true,
        what: 'Lo que el comprador pagó de esa cuota. Si pagó menos que el valor de la cuota, queda como abono.',
        example: '850000',
      },
      {
        key: 'method',
        label: 'Método de pago',
        required: false,
        what: 'Cómo pagó: efectivo, transferencia, el banco. Si falta, el pago queda como «Importado».',
        example: 'Efectivo',
      },
    ],
  },
];

/** Header of the row-number column the template starts with (an empty title). */
export const ROW_NUMBER_HEADER = '';
/** Header of the payment-method column that follows each quota in the template. */
export const METHOD_HEADER = 'METODO DE PAGO';

const complete = (field) => ({
  aliases: [],
  hints: [],
  ...field,
  requirementLabel: REQUIREMENT_LABELS[field.requirement],
});

/** The catalog of the portfolio template for a kind of project: { propertyType, groups, fields, repeated }. */
export const portfolioFieldCatalog = (propertyTypeInput) => {
  const propertyType = normalizePropertyType(propertyTypeInput);
  const fields = [...IDENTITY_FIELDS[propertyType](propertyType), ...COMMON_FIELDS].map(complete);
  return { template: 'portfolio', propertyType, groups: FIELD_GROUPS, fields, repeated: REPEATED_BLOCKS };
};

/**
 * The headers of the template in its order, as the importer hands it out: the row-number column, every
 * field and, where they go, the repeated quota columns each followed by its payment method.
 */
export const templateHeadersOf = ({ fields, repeated }) => {
  const block = (key) => {
    const { header, count } = repeated.find((r) => r.key === key);
    return Array.from({ length: count }, (_, i) => [header.replace('{n}', i + 1), METHOD_HEADER]).flat();
  };
  return [ROW_NUMBER_HEADER, ...fields.flatMap(({ key, header }) => {
    if (key === 'initialTotal') return [...block('initialQuotas'), header, METHOD_HEADER];
    if (key === 'collected') return [...block('quotas'), header];
    return [header];
  })];
};

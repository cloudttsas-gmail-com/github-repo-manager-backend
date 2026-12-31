/**
 * What the import wizard reports about a client's file before importing it (importNormalize.service.js):
 * each kind with its level, what was found and what to do in the spreadsheet. The levels are the ones
 * of «Revisión de datos» (critical, confirm, complete) plus `reject`, the rows that do not get in.
 * Plain texts for the person who keeps the portfolio; never a buyer's data.
 */
const problem = (level, title, what, todo) => ({ level, title, what, todo });

export const PROBLEM_TEXTS = {
  rowWithoutUnit: problem('reject', 'Fila sin unidad', 'La fila trae comprador o dinero, pero no dice de qué unidad es. Operix no la puede importar.', 'Escribe la unidad en la fila, o bórrala si sobra.'),
  duplicateUnit: problem('critical', 'Unidad repetida', 'La misma unidad está en dos filas. Entra la primera y la otra queda por fuera, con su comprador y sus pagos.', 'Deja una sola fila por unidad, o corrige la etapa, la manzana o el número de la que esté mal.'),
  availableWithPayments: problem('critical', 'Unidad disponible con pagos', 'La unidad dice Disponible, pero la fila trae pagos. Operix no registra pagos de una unidad sin venta: ese dinero no entra.', 'Cambia el estado a Vendido o Apartado, o quita los pagos si son de otra unidad.'),
  stateEmpty: problem('critical', 'Unidad sin estado', 'La fila no dice si la unidad está disponible, apartada o vendida. Operix la crea como vendida.', 'Escribe el estado, o en el paso Valores di qué significa una celda vacía.'),
  mergedMoney: problem('critical', 'Dinero en una celda combinada', 'Un valor ocupa varias filas a la vez. Repetirlo lo multiplicaría, así que queda solo en la primera unidad y las otras quedan sin ese valor.', 'Separa la celda y reparte el valor entre las unidades.'),
  oddQuota: problem('critical', 'Valor de la cuota muy distinto de lo que se paga', 'La cuota del plan es más del doble o menos de la mitad de lo que el comprador paga normalmente. Suele ser un cero de más o de menos, y crea mora falsa en cada cuota.', 'Revisa VALOR CUOTA y corrígelo.'),
  planOverTotal: problem('critical', 'Las cuotas suman más que la venta', 'La cuota inicial más todas las cuotas superan el valor de la venta en más de 20 %. Operix crea y cobra todas las cuotas.', 'Revisa el número de cuotas y el valor de la cuota.'),
  paidOverTotal: problem('critical', 'Pagos mayores que el valor de la venta', 'Lo pagado supera el valor de la venta.', 'Revisa los pagos y el valor total de esa venta.'),
  idDragged: problem('critical', 'Cédulas que suben de uno en uno', 'Filas seguidas con el mismo nombre y cédulas consecutivas: pasa al arrastrar la celda en Excel. Operix crea un comprador por cada cédula.', 'Escribe la cédula correcta en cada fila.'),
  soldWithoutBuyer: problem('confirm', 'Unidad vendida sin comprador', 'La unidad dice Vendido, pero la fila no trae la cédula del comprador ni pagos. Operix crea la unidad como vendida, sin comprador ni contrato.', 'Escribe la cédula del comprador, o cambia el estado si la unidad no está vendida.'),
  availableWithBuyer: problem('confirm', 'Unidad disponible con comprador', 'La unidad dice Disponible, pero la fila trae datos de un comprador. Operix no crea la venta.', 'Confirma el estado: si está vendida, cámbialo; si no, borra los datos del comprador.'),
  contractInFuture: problem('confirm', 'Contrato con fecha futura', 'La fecha del contrato es posterior a hoy.', 'Confirma la fecha; suele ser el año mal escrito.'),
  quotasBeforeContract: problem('confirm', 'Cuotas que empiezan antes del contrato', 'La primera cuota vence más de un mes antes de la fecha del contrato.', 'Confirma FECHA INICIO CUOTAS y la fecha del contrato.'),
  oddTotal: problem('confirm', 'Valor de la venta muy distinto del precio de lista', 'La venta vale menos de la mitad o casi el doble del precio de lista de la unidad. Puede ser un cero de más o de menos, o el total de varias unidades escrito en cada una.', 'Confirma el valor de la venta de esa unidad.'),
  paidNotDue: problem('confirm', 'Cuotas pagadas que todavía no vencen', 'Con esa fecha de inicio, tres o más cuotas pagadas vencen después de hoy. Operix registra cada pago en la fecha de su cuota, o sea, en el futuro.', 'Confirma FECHA INICIO CUOTAS; suele ser el año.'),
  idWithTwoNames: problem('confirm', 'Una cédula con dos nombres', 'La misma cédula aparece con nombres distintos. Operix los une en un solo comprador.', 'Confirma de quién es la cédula.'),
  nameWithTwoIds: problem('confirm', 'Un nombre con dos cédulas', 'El mismo nombre aparece con cédulas distintas. Operix crea dos compradores.', 'Confirma la cédula correcta.'),
  idLetters: problem('confirm', 'Documento con letras', 'El documento trae letras: el comprador entra con pasaporte, salvo que la columna TIPO DE DOCUMENTO diga otro tipo.', 'Confirma el tipo y el número de documento.'),
  phoneText: problem('confirm', 'Teléfono con texto', 'La celda del teléfono trae algo más que un número. Se copia como está y los mensajes no le llegarán.', 'Deja solo el número del celular.'),
  phoneLength: problem('confirm', 'Teléfono con un largo poco común', 'El número no tiene 10 dígitos. Pueden ser dos números juntos o faltarle uno.', 'Confirma el número.'),
  dateYear: problem('complete', 'Fecha con un año imposible', 'El año está fuera de 2000 a 2100. La fecha queda vacía: no se adivina.', 'Corrige la fecha en tu archivo.'),
  dateInvalid: problem('complete', 'Fecha que no se puede leer', 'La celda no es una fecha (separadores de más, letras o un número suelto). Queda vacía.', 'Escribe la fecha como día/mes/año, por ejemplo 15/03/2025.'),
  dateZero: problem('complete', 'Fecha en cero', 'La celda tiene un 0 en vez de una fecha. Queda vacía.', 'Escribe la fecha si existe.'),
  excelError: problem('complete', 'Celda con error de Excel', 'La celda muestra un error (#VALUE!, #REF!…). Queda vacía.', 'Corrige la fórmula o escribe el valor.'),
  textInNumber: problem('complete', 'Texto donde va un número', 'La celda trae texto en una columna de números o de dinero. Queda vacía.', 'Escribe solo el número.'),
  idDecimals: problem('complete', 'Cédula con decimales', 'El documento trae decimales. Queda vacío.', 'Escribe la cédula completa.'),
  advisorIdText: problem('complete', 'Cédula del asesor con texto', 'La cédula del asesor no es un número. La venta queda solo con el nombre del asesor.', 'Escribe la cédula del asesor.'),
  valueWithoutRule: problem('complete', 'Valor sin traducción', 'La celda trae una palabra que Operix no conoce y que no se tradujo en el paso Valores. Queda vacía.', 'Vuelve al paso Valores y di a qué equivale.'),
  saleWithoutStart: problem('complete', 'Venta con cuotas y sin fecha de inicio', 'La venta tiene cuotas, pero no dice cuándo empiezan. Operix usaría la fecha de la importación para los vencimientos.', 'Escribe FECHA INICIO CUOTAS.'),
  saleWithoutQuotaValue: problem('complete', 'Venta sin valor de la cuota', 'La venta dice cuántas cuotas tiene, pero no cuánto vale cada una. Las cuotas pendientes se crean en $ 0.', 'Escribe VALOR CUOTA.'),
};

/** What the wizard fixes by itself: only counted, the person does nothing */
export const CLEANING_LABELS = {
  spaces: 'Celdas con espacios de más',
  idDots: 'Cédulas con puntos o espacios',
  phoneSpaces: 'Teléfonos con espacios o guiones',
  numberText: 'Números escritos como texto',
  numberWithText: 'Números con texto al lado',
  dateText: 'Fechas escritas como texto',
  dateSerial: 'Fechas guardadas como número',
  mergedRepeated: 'Celdas combinadas repetidas en cada fila',
  emptyRows: 'Filas sin unidad ni datos de venta',
  totalRows: 'Filas de totales que no se suben',
};

/** The levels in the order they are shown */
export const PROBLEM_LEVELS = ['reject', 'critical', 'confirm', 'complete'];

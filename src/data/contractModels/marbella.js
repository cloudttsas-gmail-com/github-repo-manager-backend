/**
 * «Promesa de compraventa de lotes», from the Marbella model (MODELO CONTRATO MARBELLA NUEVO JULIO
 * 2026). The text and its order are the model's; every blank is a field filled from Operix
 * (buyer, lot, price, quotas, accounts, agency and its legal representative, project) and the
 * amortization table is built from the contract's quotas.
 *
 * No personal data lives here: the legal representative comes from the agency's data, the bank
 * accounts from the project's authorized accounts, and the former owner named in clause 2 is a
 * blank the team fills in the editor.
 *
 * The percentages and terms of clauses 9 to 12 are still text; when the project rules exist as
 * fields (penalidad_desistimiento, clausula_penal, gastos_traslado, plazo_devolucion_meses) the
 * template can use them instead.
 */

const SELLER = '**EL PROMITENTE VENDEDOR**';
const BUYER = '**EL (LA) PROMITENTE (S) COMPRADOR (A) (ES)**';

export const MARBELLA_MODEL = Object.freeze({
  key: 'marbella',
  name: 'Promesa de compraventa de lotes (modelo Marbella, julio 2026)',
  content: {
    title: 'CONTRATO DE PROMESA DE COMPRAVENTA',
    preamble: `Entre los suscritos a saber, **{{inmobiliaria_nombre}}**, empresa jurídica, identificada con el N.I.T. {{inmobiliaria_nit}}, con domicilio comercial en la ciudad de {{inmobiliaria_domicilio}}, representada legalmente por el Señor (a) **{{representante_nombre}}**, mayor de edad, identificado con {{representante_tipo_documento}} Nro. {{representante_documento}} de {{representante_expedicion}}, en adelante ${SELLER}, por una parte y; por la otra, {{compradores_identificacion}}, actuando en nombre propio, en adelante ${BUYER}; designándose en conjunto como **LAS PARTES**, hemos convenido suscribir el presente **CONTRATO DE PROMESA DE COMPRAVENTA**, en adelante **EL CONTRATO**, el cual se rige por las siguientes:`,
    clausesHeading: 'CLÁUSULAS:',
    clauses: [
      {
        id: 'objeto',
        title: 'OBJETO',
        body: `EL PROMITENTE VENDEDOR transfiere a título de COMPRAVENTA a EL (LA) PROMITENTE(S) COMPRADOR(A)(ES), y así lo acepta(n) bajo el principio de autonomía de la voluntad, el derecho de cuota o participación proindiviso correspondiente al lote No. {{lote_numero}} - Manzana {{lote_manzana}} ({{lote_nombre}}) con un área de {{lote_area}} metros cuadrados (m²), ubicado dentro de un terreno de mayor extensión denominado predio rural LA HILACHA, situado en la Vereda Betania, jurisdicción del municipio de Acacías – Meta, identificado con la Cédula Catastral No. 000200070033000, registrado bajo el folio de matrícula inmobiliaria número 232-32252 de la Oficina de Registro de Instrumentos Públicos de Acacías – Meta.

El inmueble objeto del presente contrato corresponde a una cuota parte proindiviso del predio de mayor extensión, por lo cual no se transfiere en este acto la propiedad individualizada del lote, sino los derechos y acciones equivalentes sobre el mismo.

Las partes reconocen que la identificación catastral y el folio de matrícula inmobiliaria podrán ser objeto de actualización, ajuste o individualización posterior, una vez se protocolice la resolución de subdivisión correspondiente y se realice el registro individual ante la Oficina de Registro de Instrumentos Públicos de Acacías – Meta.

El lote o cuota parte objeto de la presente compraventa se encuentra integrado dentro del proyecto urbanístico denominado “{{proyecto_nombre}}”.`,
        paragraphs: [
          'El proyecto {{proyecto_nombre}}, fue aprobado mediante Resolución número seiscientos sesenta y tres (663) del diecinueve (19) de Noviembre de dos mil veinticinco (2025) expedida por la Secretaría de Planeación y Vivienda del Municipio de Acacías – Meta; resolución mediante la cual se concede la Licencia de Subdivisión en la Modalidad de Subdivisión Rural, sobre el Lote de terreno LA HILACHA, hoy Marbella.',
          'La (cuota parte o lote) objeto del presente contrato contará con la viabilidad y disponibilidad de servicios públicos: como proyecto aprobado de energía de alumbrado público, acueducto propio, alcantarillado mediante tanque séptico certificado el cual corre por cuenta de EL (LA) PROMITENTE (S) COMPRADOR (A) (ES).',
        ],
      },
      {
        id: 'tradicion',
        title: 'TRADICIÓN Y TITULARIDAD DEL INMUEBLE',
        body: `EL PROMITENTE VENDEDOR manifiesta que actúa en calidad de mandatario de las sociedades FONSECA CONSTRUCTORA S.A.S., sociedad comercial legalmente constituida conforme a las leyes de la República de Colombia, identificada con NIT No. 901.056.523-1; VIRUCHI S.A.S., sociedad comercial legalmente constituida conforme a las leyes de la República de Colombia, identificada con NIT No. 901.807.922-9, con domicilio en la ciudad de Bogotá D.C.; e INVERSIONES T.R. S.A.S., sociedad comercial legalmente constituida conforme a las leyes de la República de Colombia, identificada con NIT No. 901.121.458-7, con domicilio en la ciudad de Bogotá D.C., quienes actúan en calidad de propietarias del predio donde se desarrolla el proyecto denominado {{proyecto_nombre}}.

Las sociedades anteriormente identificadas adquirieron el inmueble objeto del presente contrato mediante Escritura Pública No. 0845 del nueve (09) de marzo de dos mil veinticuatro (2024), otorgada en la Notaría Única del Círculo de Acacías, departamento del Meta, mediante la cual se formalizó el contrato de compraventa celebrado con el señor ____________________, mayor de edad, identificado con cédula de ciudadanía No. ______________.

Dicha escritura pública se encuentra debidamente inscrita en el Folio de Matrícula Inmobiliaria No. 232-32252, de la Oficina de Registro de Instrumentos Públicos correspondiente, quedando perfeccionada la tradición y transferencia del derecho de dominio a favor de las sociedades propietarias, conforme a los títulos y registros inmobiliarios respectivos.

EL PROMITENTE VENDEDOR declara que cuenta con autorización y mandato conferido por las sociedades propietarias para adelantar actividades de comercialización, promoción, negociación y suscripción de contratos de promesa de compraventa relacionados con el proyecto {{proyecto_nombre}}.`,
        paragraphs: [],
      },
      {
        id: 'precio',
        title: 'PRECIO',
        body: 'El precio acordado por el presente contrato, es la suma de **{{precio_letras}} ({{precio_numero}})**.',
        paragraphs: [],
      },
      {
        id: 'forma_pago',
        title: 'FORMA DE PAGO',
        body: `EL (LA) PROMITENTE (S) COMPRADOR (A) (ES) se compromete a pagar a favor del PROMITENTE VENDEDOR el precio acordado, de la siguiente manera:

{{cuota_inicial_detalle}}

Dicho valor será consignado o transferido, a cualquiera de las siguientes cuentas autorizadas:

{{cuentas_bancarias_lista}}

Las cuentas están a nombre de la sociedad {{cuentas_titular}}.

- El saldo restante, correspondiente a la suma de **{{saldo_financiar_letras}} ({{saldo_financiar_numero}})**, será pagado por el(la) PROMITENTE COMPRADOR(A) en {{cuotas_numero}} cuotas mensuales, pagaderas dentro de los {{dia_pago}} primeros días calendario de cada mes.

Dichos pagos deberán realizarse únicamente mediante transferencia bancaria a cualquiera de las cuentas indicadas en el numeral segundo de esta cláusula y se pagará de la siguiente manera:

{{tabla_amortizacion}}`,
        paragraphs: [
          'Los soportes de pago deberán ser cargados por EL (LA) PROMITENTE (S) COMPRADOR (A) (ES); mes a mes al número {{proyecto_telefono}}.',
          `El no pago del precio en los montos y fechas establecidos en la presente cláusula constituirá mora en el pago e incumplimiento del contrato. En consecuencia, y sin perjuicio de la facultad de ejercer cualquier acción derivada del incumplimiento, EL (LA) PROMITENTE COMPRADOR(A)(ES) deberá pagar a EL PROMITENTE VENDEDOR los intereses moratorios que se llegaren a causar, liquidados a {{mora_tasa}}.

En caso de que la mora persista por un período superior a {{incumplimiento_dias}} días calendario, contados a partir de la fecha de vencimiento del pago correspondiente, el presente contrato se entenderá incumplido, pudiendo EL PROMITENTE VENDEDOR hacer efectiva la cláusula penal estipulada a su favor y dar por terminado el contrato de pleno derecho, sin necesidad de requerimiento judicial, extrajudicial ni de ningún otro acto o formalidad adicional.`,
          'En el evento de que el pago de una o cualquiera de las cuotas aquí estipuladas, corresponda a día festivo, se entiende que el pago deberá hacerse el primer día hábil siguiente, a la cuenta bancaria relacionada anteriormente en el parágrafo primero de la presente cláusula de este contrato, so pena de presentarse incumplimiento en el pago de las cuotas pactadas.',
        ],
      },
      {
        id: 'entrega',
        title: 'ENTREGA REAL Y MATERIAL DEL INMUEBLE',
        body: 'La entrega de la (cuota parte o lote) prometido (a) en venta objeto del presente contrato, se realizará el primer semestre de dos mil veintiocho (2.028), periodo en el que se hará entrega de la PRIMERA ETAPA el segundo semestre de dos mil veintisiete (2.027), periodo en el que se hará entrega de la SEGUNDA ETAPA el primer semestre de dos mil veintisiete (2.027), periodo en el que se hará entrega de la TERCERA ETAPA el segundo semestre de dos mil veintiséis (2.026), periodo en el que se hará entrega de la CUARTA ETAPA del proyecto {{proyecto_nombre}}. siempre que EL (LA) PROMITENTE(S) COMPRADOR(A)(ES) haya(n) cumplido íntegramente con las obligaciones de pago asumidas en este contrato, mediante la suscripción de un acta formal entre las partes.',
        paragraphs: [],
      },
      {
        id: 'saneamiento',
        title: 'SANEAMIENTO',
        body: `EL PROMITENTE VENDEDOR garantiza que no ha enajenado a ninguna persona la cuota parte prometida en venta, objeto de la presente promesa de compraventa, y que ostenta el pleno dominio y la posesión pacífica y tranquila de la misma. Así mismo, manifiesta que EL (LA) PROMITENTE COMPRADOR(A)(ES) conoce el estado jurídico y la tradición del bien (cuota parte o lote) que adquiere.

En todo caso, EL PROMITENTE VENDEDOR se obliga a responder por el saneamiento de la cuota parte prometida en venta, en los términos previstos por la legislación civil colombiana, comprometiéndose a salir al saneamiento en caso de presentarse pleito pendiente, embargo, vicios ocultos, evicción, o cualquier otro tipo de gravamen, afectación o limitación al derecho de propiedad.`,
        paragraphs: [],
      },
      {
        id: 'variacion_areas',
        title: 'VARIACIÓN DE ÁREAS',
        body: `Las áreas descritas en la presente promesa de compraventa son aproximadas, con base en planos arquitectónicos preliminares y están sujetas a ajustes derivados de procesos técnicos, topográficos, urbanísticos, de diseño o de licenciamiento por parte de las autoridades competentes.

El prometiente comprador acepta que el área definitiva del inmueble podrá variar en un porcentaje máximo del cinco por ciento (5 %) respecto del área inicialmente pactada, sin que ello implique incumplimiento contractual ni dé lugar a reclamaciones económicas adicionales. En caso de que la variación supere dicho porcentaje, el comprador podrá optar por:

- Aceptar la nueva área, ajustando proporcionalmente el precio pactado, o
- Resolver unilateralmente la presente promesa, caso en el cual el vendedor deberá reintegrar al comprador la totalidad de las sumas entregadas a título de arras o anticipos, sin lugar a penalidades ni indemnización alguna.

Cualquier modificación será informada al comprador de forma escrita antes de la firma de la escritura pública de compraventa, anexando los planos definitivos aprobados.`,
        paragraphs: [],
      },
      {
        id: 'merito_ejecutivo',
        title: 'MÉRITO EJECUTIVO',
        body: `El presente contrato, por expresa voluntad de las partes contratantes, presta mérito ejecutivo en los términos del artículo 422 del Código General del Proceso, para el cobro de las sumas entregadas o adeudadas, entendiéndose dichas obligaciones como claras, expresas y exigibles. En consecuencia, cualquiera de las partes podrá exigir judicial o extrajudicialmente el cumplimiento de las obligaciones aquí pactadas, sin necesidad de requerimientos previos, ya sean judiciales o privados.

Así mismo, las partes renuncian de manera expresa a cualquier tipo de requerimiento para ser constituidas en mora, bastando para la prueba de la misma la sola afirmación de la parte que demande el incumplimiento, sin perjuicio de lo que en derecho corresponda.`,
        paragraphs: [],
      },
      {
        id: 'retracto',
        title: 'RETRACTO O DESISTIMIENTO',
        body: 'En caso de retracto o desistimiento las partes acuerdan fijar como penalidad una suma equivalente al veinte por ciento (20%) del valor de total de la compraventa, las cuales se regulan según lo establecido en los Artículo 1858 y 1859 del Código Civil en concordancia con el Artículo 867 del Código de Comercio. Las partes podrán hacer uso de la facultad de retracto hasta antes de otorgarse la Escritura Pública de Compraventa. Esto sin perjuicio de la facultad de EL PROMITENTE VENDEDOR de declarar resuelto el contrato por incumplimiento y proceder a la enajenación de la cuota parte objeto del presente contrato. Se entiende que el presente documento presta mérito ejecutivo para el pago de las sumas pactadas sin necesidad de previo requerimiento pues las partes renuncian a él.',
        paragraphs: [],
      },
      {
        id: 'traslado',
        title: '',
        body: `En caso de que EL (LA) PROMITENTE COMPRADOR(A)(ES), por decisión unilateral, desista, se retracte o ceda sus derechos sobre la (cuota parte o lote) inicialmente prometido en venta, y manifieste su intención de trasladarse a otro bien dentro del mismo proyecto o desarrollo, EL PROMITENTE VENDEDOR se reserva el derecho de exigir el pago de los gastos administrativos que dicho cambio ocasione, los cuales equivalen al seis por ciento (6%) del valor total de la compraventa.

Este valor será exigible de pleno derecho, sin necesidad de requerimiento judicial o extrajudicial, y deberá ser cancelado como condición previa para autorizar el traslado o modificación en el objeto del presente contrato.`,
        paragraphs: [],
      },
      {
        id: 'clausula_penal',
        title: 'CLÁUSULA PENAL',
        body: 'De común acuerdo las partes han pactado una cláusula penal equivalente al veinte por ciento (20%) sobre el total de la compraventa para la parte que: i) incumpla total o parcialmente cualquiera de las cláusulas que componen el presente contrato de promesa de compraventa; en especial, en cuanto al pago del precio pactado.',
        paragraphs: [],
      },
      {
        id: 'incumplimiento',
        title: 'INCUMPLIMIENTO',
        body: 'El incumplimiento de EL (LA) PROMITENTE (S) COMPRADOR (A) (ES); a cualquiera de las obligaciones contenidas en este Contrato de Promesa de Compraventa, dará lugar a que EL PROMITENTE VENDEDOR haga efectivas la cláusula penal y/o la de desistimiento o retracto según corresponda, y se declare resuelto unilateralmente y sin necesidad de requerimiento judicial el presente contrato, quedando en libertad EL PROMITENTE VENDEDOR de disponer de (la cuota parte o lote) prometida(o) en venta.',
        paragraphs: [
          `En el evento en que EL PROMITENTE VENDEDOR haga efectiva la cláusula de desistimiento o retracto, la cláusula penal, y/o cualquier otra derivada del incumplimiento del presente contrato —en especial las relacionadas con la forma de pago— y quedaren saldos a favor de EL (LA) PROMITENTE COMPRADOR(A)(ES), EL PROMITENTE VENDEDOR únicamente estará obligado a restituir a EL (LA) PROMITENTE COMPRADOR(A)(ES) las sumas efectivamente recibidas a título de abono al precio, descontados los valores correspondientes a penalidades, gastos administrativos u otras deducciones contractualmente estipuladas.

Dicha restitución se realizará en la misma modalidad pactada en la cláusula de forma de pago del presente contrato, dentro de un plazo máximo de veinticuatro (24) meses contados a partir del envío de la comunicación escrita que declare el incumplimiento. El reembolso se efectuará mediante consignación o transferencia bancaria a una cuenta cuyo titular sea EL (LA) PROMITENTE COMPRADOR(A)(ES), sin que se cause suma alguna por concepto de intereses, corrección monetaria o compensación adicional.`,
        ],
      },
      {
        id: 'escrituracion',
        title: 'ESCRITURACIÓN',
        body: `El otorgamiento de la escritura pública correspondiente al derecho de propiedad sobre la (cuota parte o lote) objeto de este contrato se realizará al finalizar el cumplimiento de los compromisos de pago por parte de EL (LA) PROMITENTE COMPRADOR(A)(ES), o en una fecha anterior si así lo acuerdan ambas partes de común acuerdo. La escrituración tendrá lugar en la Notaría Única del Círculo de Acacías – Meta, salvo que las partes dispongan otra cosa por escrito.

No obstante, para que EL PROMITENTE VENDEDOR esté obligado a otorgar la escritura pública de compraventa, será requisito indispensable que EL (LA) PROMITENTE COMPRADOR(A)(ES) haya cumplido cabalmente con todas las obligaciones a su cargo, especialmente en lo relacionado con la cancelación total de las sumas adeudadas conforme a lo estipulado en este contrato, antes de la fecha de la firma de la escritura pública. Adicionalmente, la fecha del otorgamiento de la escritura quedará supeditada a la disponibilidad de agenda de la Notaría seleccionada por EL PROMITENTE VENDEDOR, quien informará a EL (LA) PROMITENTE COMPRADOR(A)(ES) con antelación razonable.`,
        paragraphs: [],
      },
      {
        id: 'gastos',
        title: 'GASTOS',
        body: 'Los gastos notariales que ocasione el otorgamiento de la escritura pública de la transferencia de dominio aquí prometida serán cancelados por partes iguales entre EL PROMITENTE VENDEDOR y EL (LA) PROMITENTE (S) COMPRADOR (A) (ES); La retención en la fuente será pagada por EL PROMITENTE VENDEDOR; y los gastos del impuesto de beneficencia y los derechos de registro, serán a cargo exclusivo de EL (LA) PROMITENTE (S) COMPRADOR (A) (ES).',
        paragraphs: [],
      },
      {
        id: 'registro_escritura',
        title: 'OBLIGACIÓN DE REGISTRO DE LA ESCRITURA PÚBLICA POR PARTE DEL COMPRADOR',
        body: `El PROMITENTE COMPRADOR se obliga irrevocablemente a gestionar, tramitar y realizar, a su exclusivo costo, el correspondiente registro de la escritura pública de compraventa en la Oficina de Registro de Instrumentos Públicos del municipio de Acacias del departamento del Meta, dentro del término máximo de veinte (20) días hábiles contados a partir de la fecha de otorgamiento de la misma.

El PROMITENTE COMPRADOR declara conocer que, de conformidad con lo establecido en el Artículo 756 del Código Civil Colombiano, la tradición del inmueble solo se entiende perfeccionada con el registro de la escritura pública en la Oficina de Registro de Instrumentos Públicos del círculo correspondiente, y por tanto, se compromete a realizar dicho registro de manera diligente, oportuna y sin dilación injustificada.

En caso de que EL PROMITENTE COMPRADOR incumpla esta obligación dentro del término estipulado, se causará una cláusula penal equivalente al uno por ciento (1%) del valor total del precio de la compraventa por cada día calendario de mora, sin perjuicio del derecho del PROMITENTE VENDEDOR a exigir el cumplimiento forzoso de la obligación o a resolver el contrato conforme al Artículo 1546 del Código Civil, en ambos casos con indemnización de perjuicios.

El PROMITENTE COMPRADOR se obliga además a entregar al PROMITENTE VENDEDOR, dentro de los tres (3) días siguientes al registro, copia del folio de matrícula inmobiliaria actualizado y certificado expedido por la Oficina de Registro de Instrumentos Públicos, en el cual conste la inscripción de la escritura a nombre del comprador, como medio probatorio de cumplimiento.

Así mismo, ambas partes declaran que se dan por notificadas de que, la no inscripción de la escritura pública impide la transferencia del dominio, y en consecuencia, podría conllevar efectos jurídicos adversos, incluyendo la nulidad del negocio si se presenta mala fe o simulación.`,
        paragraphs: [],
      },
      {
        id: 'intuito_persona',
        title: 'CONTRATO INTUITO PERSONA',
        body: `En caso de fallecimiento de EL (LA) PROMITENTE COMPRADOR(A)(ES), el presente contrato se resolverá de pleno derecho. En tal evento, EL PROMITENTE VENDEDOR podrá disponer libremente de la (cuota parte o lote) objeto de este contrato, enajenándola a un tercero sin necesidad de autorización por parte de los herederos. Una vez realizada la nueva venta y recibido el valor total de la misma, EL PROMITENTE VENDEDOR restituirá a los herederos del comprador fallecido —dentro del respectivo proceso de sucesión— las sumas efectivamente recibidas a cuenta del negocio, sin reconocer intereses, indemnizaciones ni ningún tipo de perjuicio.

No obstante lo anterior, los herederos podrán optar por continuar con la obligación adquirida por EL (LA) PROMITENTE COMPRADOR(A)(ES), en cuyo caso deberán manifestar expresamente tal decisión dentro del proceso de sucesión, y asumir el pago del saldo pendiente a favor de EL PROMITENTE VENDEDOR, así como las demás obligaciones contractuales.`,
        paragraphs: [
          'El presente contrato no podrá ser cedido, total ni parcialmente, por los herederos de EL (LA) PROMITENTE COMPRADOR(A)(ES) sin la autorización previa y por escrito de EL PROMITENTE VENDEDOR. Cualquier cesión realizada sin dicha autorización se considerará nula y sin efecto legal.',
        ],
      },
      {
        id: 'mercadeo',
        title: '',
        body: 'EL (LA) PROMITENTE (S) COMPRADOR (A) (ES); se obliga a respetar las políticas de mercadeo y publicidad que el PROMITENTE VENDEDOR desarrolle y a permitir el libre acceso al interior del proyecto {{proyecto_nombre}} para realizar la labor de venta de los inmuebles que lo conforman.',
        paragraphs: [],
      },
      {
        id: 'planos',
        title: '',
        body: 'EL (LA) PROMITENTE COMPRADOR(A)(ES) manifiesta que ha identificado claramente, a través de los planos suministrados, las especificaciones, ubicación, calidades, condiciones y extensión superficiaria del bien objeto de la presente promesa de compraventa, declarando estar plenamente conforme con dichas características.',
        paragraphs: [],
      },
      {
        id: 'notificaciones',
        title: 'NOTIFICACIONES',
        body: `Las partes fijan como domicilio contractual el Municipio de Acacias Meta.; LAS PARTES recibirán notificaciones en la dirección indicada a continuación. Sera responsabilidad de las partes comunicar por escrito con la antelación debida, cualquier cambio de dirección de notificación, so pena de entenderse válidas las notificaciones hechas en las direcciones aquí registradas.

Para los efectos previstos en esta promesa de compraventa LAS PARTES registran la siguiente dirección, teléfono y correo electrónico para hacerle las comunicaciones con aquellas relacionadas:

${BUYER}: Dir. {{comprador_direccion}}. Cel {{comprador_celular}}. Email: {{comprador_correo}}

${SELLER}: {{inmobiliaria_direccion}}, teléfono: {{inmobiliaria_telefono}}. Email: {{inmobiliaria_correo}}`,
        paragraphs: [],
      },
    ],
    closing: 'Los contratantes, leído el presente documento, dan su asentimiento expresamente a lo estipulado y firman como aparece, en la ciudad de {{ciudad_firma}}, {{fecha_firma}}, en dos ejemplares del mismo tenor, uno para cada promitente.',
    afterSignatures: 'Elaborado por: {{elaborado_por}}\nComercial: {{asesor_nombre}}',
    settings: {
      sellerLabel: 'EL PROMITENTE VENDEDOR',
      buyerLabel: 'EL (LA) PROMITENTE (S) COMPRADOR (A) (ES)',
      buyerShort: 'el(la) PROMITENTE COMPRADOR(A)',
      signingCity: 'Acacías – Meta',
      amortization: { variant: 'simple', yearTotals: 'year_end' },
      showLogo: true,
    },
  },
});

/** A blank template to start from scratch. */
export const BLANK_MODEL = Object.freeze({
  key: 'blank',
  name: 'Contrato en blanco',
  content: {
    title: 'CONTRATO DE PROMESA DE COMPRAVENTA',
    preamble: 'Entre los suscritos a saber, **{{inmobiliaria_nombre}}**, identificada con el N.I.T. {{inmobiliaria_nit}}, representada legalmente por **{{representante_nombre}}**, y {{compradores_identificacion}}, hemos convenido suscribir el presente contrato, el cual se rige por las siguientes:',
    clausesHeading: 'CLÁUSULAS:',
    clauses: [
      { id: 'objeto', title: 'OBJETO', body: 'Lote No. {{lote_numero}} - Manzana {{lote_manzana}} del proyecto {{proyecto_nombre}}, con un área de {{lote_area}} metros cuadrados (m²).', paragraphs: [] },
      { id: 'precio', title: 'PRECIO', body: 'El precio es la suma de **{{precio_letras}} ({{precio_numero}})**.', paragraphs: [] },
      { id: 'forma_pago', title: 'FORMA DE PAGO', body: '{{cuota_inicial_detalle}}\n\n{{tabla_amortizacion}}', paragraphs: [] },
    ],
    closing: 'Para constancia se firma en {{ciudad_firma}}, {{fecha_firma}}.',
    afterSignatures: '',
    settings: {},
  },
});

export const CONTRACT_MODELS = [MARBELLA_MODEL, BLANK_MODEL];

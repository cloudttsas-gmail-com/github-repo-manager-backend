import 'dotenv/config';
import { jest } from '@jest/globals';
import request from 'supertest';
import JSZip from 'jszip';
import XLSX from 'xlsx';

// No R2 in tests
jest.unstable_mockModule('../src/utils/storage.js', () => ({
  buildObjectKey: (folder) => `${folder}/test`,
  uploadToR2: async (file, folder) => `https://files.test/${folder}/signed.pdf`,
  deleteFromR2: async () => {},
  default: {},
}));
const { default: app } = await import('../src/app.js');
import User from '../src/models/User.js';
import Company from '../src/models/Company.js';
import Client from '../src/models/Client.js';
import Lot from '../src/models/Lot.js';
import Contract from '../src/models/Contract.js';
import Quota from '../src/models/Quota.js';
import AuditLog from '../src/models/AuditLog.js';
import ContractTemplate from '../src/models/ContractTemplate.js';

// Contract templates, contract documents, amortization table and signing state. Synthetic data only.
const stamp = Date.now();
const password = 'Password123!';
const email = (name) => `${name}.${stamp}@contractdoc.test`;
const auth = (token) => ({ Authorization: `Bearer ${token}` });
const binary = (res, cb) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};
const documentXml = async (buffer) => (await JSZip.loadAsync(buffer)).file('word/document.xml').async('string');
const tables = (xml) => [...xml.matchAll(/<w:tbl>([\s\S]*?)<\/w:tbl>/g)].map((m) => m[1]);
const rowsOf = (tbl) => (tbl.match(/<w:tr[ >]/g) || []).length;
const day = (iso) => new Date(`${iso}T12:00:00-05:00`);

const registerTenant = async (name) => {
  const res = await request(app).post('/api/auth/register').send({
    name: `Owner ${name}`, fullName: `Owner ${name}`, email: email(`owner-${name}`), password, confirmPassword: password,
    tenantName: `Inmobiliaria doc ${name} ${stamp}`, companyName: `Proyecto doc ${name} ${stamp}`,
  });
  if (!res.body.success) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
  return { token: res.body.data.accessToken, companyId: res.body.data.company._id, tenantId: res.body.data.company.tenantId };
};

const createMember = async (owner, role, suffix = '') => {
  const res = await request(app).post(`/api/admin-users/create?companyId=${owner.companyId}`)
    .set(auth(owner.token))
    .send({ password, companyIds: [owner.companyId], fullName: `Member ${role}${suffix}`, email: email(`${role}${suffix}`), role });
  if (res.statusCode !== 201) throw new Error(`member failed: ${JSON.stringify(res.body)}`);
  const login = await request(app).post('/api/auth/admin/login').send({ email: email(`${role}${suffix}`), password });
  const user = await User.findOne({ tenantId: owner.tenantId, role }).sort({ createdAt: -1 });
  return { token: login.body.data.accessToken, userId: String(user._id) };
};

// 24 monthly quotas of 2.333.333,33 (the last one 2.333.333,41) from Feb 2027, and the initial quota
let lotCounter = 0;
const createSale = async (owner, { sellerId } = {}) => {
  lotCounter += 1;
  const client = await Client.create({ tenantId: owner.tenantId, companyId: owner.companyId, name: 'Comprador Prueba', idNumber: `CD${stamp}`, expeditionPlace: 'Villavicencio', address: 'Calle 1 # 2-3', phone: '3000000000', email: `buyer.${stamp}@contractdoc.test` });
  const lot = await Lot.create({ tenantId: owner.tenantId, companyId: owner.companyId, lotNumber: `${lotCounter}${String(stamp).slice(-5)}`, manzana: 'B', stage: '2', area: 160, price: 80000000, status: 'vendido' });
  const contract = await Contract.create({ tenantId: owner.tenantId, companyId: owner.companyId, client: client._id, lot: lot._id, sellerId, totalValue: 80000000, paymentDay: 5, contractDate: day('2026-12-11'), legalStatus: 'sin_firmar' });
  const base = { tenantId: owner.tenantId, companyId: owner.companyId, contract: contract._id };
  await Quota.insertMany([
    { ...base, type: 'inicial', number: 0, value: 1000000, dueDate: day('2026-12-11'), status: 'pagado', amountPaid: 1000000, paymentDate: day('2026-12-11'), paymentMethod: 'Transferencia' },
    { ...base, type: 'inicial', number: 1, value: 23000000, dueDate: day('2027-01-10'), status: 'pendiente', amountPaid: 0 },
    ...Array.from({ length: 24 }, (_, i) => ({ ...base, type: 'normal', number: i + 1, value: i === 23 ? 2333333.41 : 2333333.33, dueDate: new Date(Date.UTC(2027, 1 + i, 5, 17)), status: 'pendiente', amountPaid: 0 })),
  ]);
  return { client, lot, contract };
};

describe('Contract documents (API)', () => {
  let a;
  let b;
  let seller;
  let otherSeller;
  let sale;
  let sellerSale;
  let templateId;

  beforeAll(async () => {
    a = await registerTenant('a');
    b = await registerTenant('b');
    seller = await createMember(a, 'vendedor', '1');
    otherSeller = await createMember(a, 'vendedor', '2');
    await request(app).put('/api/tenants/me').set(auth(a.token)).send({
      nit: '900.000.000-1', city: 'Bogotá D.C.', address: 'Calle 9 # 9-99', phone: '6010000000', email: `agency.${stamp}@contractdoc.test`,
      legalRepresentative: { name: 'Representante Prueba', idNumber: '10.000.000', idIssuedIn: 'Bogotá D.C.' },
    }).expect(200);
    await Company.updateOne({ _id: a.companyId }, { $set: { bankAccounts: [{ banco: 'Davivienda', tipoCuenta: 'Ahorros', numeroCuenta: '000111222333', isActive: true }, { banco: 'Bancolombia', tipoCuenta: 'Ahorros', numeroCuenta: '444555666', isActive: false }] } });
    sale = await createSale(a);
    sellerSale = await createSale(a, { sellerId: seller.userId });
  });

  describe('Amortization table', () => {
    it('comes from the stored quotas: the total equals their sum and each year adds up', async () => {
      const res = await request(app).get(`/api/contracts/${sale.contract._id}/amortization?companyId=${a.companyId}`).set(auth(a.token)).expect(200);
      const quotas = await Quota.find({ contract: sale.contract._id, type: 'normal' }).lean();
      const sum = quotas.reduce((s, q) => s + Math.round(q.value * 100), 0) / 100;
      expect(res.body.data.total).toBe(sum);
      expect(res.body.data.total).toBe(56000000);
      expect(res.body.data.months).toBe(24);
      expect(res.body.data.years).toEqual([{ year: '2027', total: 25666666.63 }, { year: '2028', total: 27999999.96 }, { year: '2029', total: 2333333.41 }]);
      const yearRows = res.body.data.rows.filter((r) => r.yearTotal !== null);
      expect(yearRows.map((r) => r.label)).toEqual(['CUOTA N°11', 'CUOTA N°23', 'CUOTA N°24']);
      expect(res.body.data.initialTotal).toBe(24000000);
      expect(res.body.data.matchesContractValue).toBe(true);
    });

    it('downloads as Word with a real table, PDF and Excel, without any template', async () => {
      const docx = await request(app).get(`/api/contracts/${sale.contract._id}/amortization?format=docx&companyId=${a.companyId}`).set(auth(a.token)).buffer(true).parse(binary).expect(200);
      expect(docx.headers['content-type']).toContain('wordprocessingml');
      expect(docx.headers['content-disposition']).toContain('tabla_de_amortizacion');
      const table = tables(await documentXml(docx.body)).find((t) => t.includes('VALOR A FINANCIAR'));
      expect(rowsOf(table)).toBe(24 + 3);

      const pdf = await request(app).get(`/api/contracts/${sale.contract._id}/amortization?format=pdf&companyId=${a.companyId}`).set(auth(a.token)).buffer(true).parse(binary).expect(200);
      expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');

      const xlsx = await request(app).get(`/api/contracts/${sale.contract._id}/amortization?format=xlsx&companyId=${a.companyId}`).set(auth(a.token)).buffer(true).parse(binary).expect(200);
      const sheet = XLSX.read(xlsx.body, { type: 'buffer' }).Sheets['Tabla de amortización'];
      expect(Object.values(sheet).filter((c) => c?.f).map((c) => c.v)).toEqual(expect.arrayContaining([56000000]));
    });

    it('sellers only on their own sales; other projects never', async () => {
      await request(app).get(`/api/contracts/${sale.contract._id}/amortization?companyId=${a.companyId}`).set(auth(seller.token)).expect(404);
      await request(app).get(`/api/contracts/${sellerSale.contract._id}/amortization?companyId=${a.companyId}`).set(auth(seller.token)).expect(200);
      await request(app).get(`/api/contracts/${sellerSale.contract._id}/amortization?companyId=${a.companyId}`).set(auth(otherSeller.token)).expect(404);
      await request(app).get(`/api/contracts/${sale.contract._id}/amortization?companyId=${b.companyId}`).set(auth(b.token)).expect(404);
    });
  });

  describe('Templates', () => {
    it('without a template the contract cannot be generated yet', async () => {
      const res = await request(app).get(`/api/contracts/${sale.contract._id}/document/download?format=docx&companyId=${a.companyId}`).set(auth(a.token));
      expect(res.statusCode).toBe(409);
      expect(res.body.message).toContain('Configuración › Contratos');
    });

    it('the Marbella model becomes the project template, published as version 1 and default', async () => {
      const fields = await request(app).get(`/api/contract-templates/fields?companyId=${a.companyId}`).set(auth(a.token)).expect(200);
      expect(fields.body.data.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['tabla_amortizacion', 'precio_letras', 'representante_nombre']));
      expect(fields.body.data.models.map((m) => m.key)).toEqual(['marbella', 'blank']);

      const res = await request(app).post(`/api/contract-templates?companyId=${a.companyId}`).set(auth(a.token)).send({ model: 'marbella' }).expect(201);
      templateId = res.body.data._id;
      expect(res.body.data.version).toBe(1);
      expect(res.body.data.isDefault).toBe(true);
      expect(res.body.data.draft.clauses).toHaveLength(19);
      expect(await AuditLog.countDocuments({ action: 'CREATE_CONTRACT_TEMPLATE', targetId: templateId })).toBe(1);
    });

    it('only who configures the project edits templates; sellers read them', async () => {
      await request(app).get(`/api/contract-templates?companyId=${a.companyId}`).set(auth(seller.token)).expect(200);
      await request(app).put(`/api/contract-templates/${templateId}?companyId=${a.companyId}`).set(auth(seller.token)).send({ name: 'x' }).expect(403);
      await request(app).post(`/api/contract-templates?companyId=${a.companyId}`).set(auth(seller.token)).send({ model: 'blank' }).expect(403);
      await request(app).get(`/api/contract-templates/${templateId}?companyId=${b.companyId}`).set(auth(b.token)).expect(404);
    });

    it('the draft rejects unknown fields and tables inside a sentence', async () => {
      const { body } = await request(app).get(`/api/contract-templates/${templateId}?companyId=${a.companyId}`).set(auth(a.token));
      const draft = body.data.draft;
      const bad = await request(app).put(`/api/contract-templates/${templateId}?companyId=${a.companyId}`).set(auth(a.token)).send({ draft: { ...draft, preamble: `${draft.preamble} {{no_existe}}` } });
      expect(bad.statusCode).toBe(400);
      expect(bad.body.message).toContain('{{no_existe}}');
      const inline = await request(app).put(`/api/contract-templates/${templateId}?companyId=${a.companyId}`).set(auth(a.token)).send({ draft: { ...draft, closing: 'Ver {{tabla_amortizacion}} arriba.' } });
      expect(inline.statusCode).toBe(400);
    });

    it('edits are a draft until published; contracts use published versions', async () => {
      const { body } = await request(app).get(`/api/contract-templates/${templateId}?companyId=${a.companyId}`).set(auth(a.token));
      const draft = body.data.draft;
      const clauses = [...draft.clauses];
      // Move the last clause first and add one: numbering follows
      clauses.unshift(clauses.pop());
      clauses.push({ title: 'Domicilio', body: 'Las partes fijan su domicilio en {{ciudad_firma}}.', paragraphs: [] });
      const saved = await request(app).put(`/api/contract-templates/${templateId}?companyId=${a.companyId}`).set(auth(a.token)).send({ draft: { ...draft, clauses } }).expect(200);
      expect(saved.body.data.version).toBe(1);
      expect(saved.body.data.hasUnpublishedChanges).toBe(true);

      const preview = await request(app).post(`/api/contract-templates/${templateId}/preview?companyId=${a.companyId}`).set(auth(a.token)).send({}).expect(200);
      expect(preview.body.data.clauses[0].label).toBe('PRIMERA. – NOTIFICACIONES:');
      expect(preview.body.data.clauses[19].label).toBe('VIGÉSIMA. – DOMICILIO:');

      const published = await request(app).post(`/api/contract-templates/${templateId}/publish?companyId=${a.companyId}`).set(auth(a.token)).send({ note: 'Orden nuevo' }).expect(200);
      expect(published.body.data.version).toBe(2);
      const versions = await request(app).get(`/api/contract-templates/${templateId}/versions?companyId=${a.companyId}`).set(auth(a.token)).expect(200);
      expect(versions.body.data.map((v) => v.version)).toEqual([2, 1]);
      // Back to version 1 for the next tests
      await request(app).post(`/api/contract-templates/${templateId}/restore?companyId=${a.companyId}`).set(auth(a.token)).send({ versionId: versions.body.data[1]._id }).expect(200);
      const third = await request(app).post(`/api/contract-templates/${templateId}/publish?companyId=${a.companyId}`).set(auth(a.token)).send({}).expect(200);
      expect(third.body.data.version).toBe(3);
      expect(third.body.data.published.content.clauses[0].id).toBe('objeto');
    });
  });

  describe('One contract', () => {
    it('shows its values with their source and what is missing', async () => {
      const res = await request(app).get(`/api/contracts/${sale.contract._id}/document?companyId=${a.companyId}`).set(auth(a.token)).expect(200);
      const value = (key) => res.body.data.fields.find((f) => f.key === key);
      expect(res.body.data.template).toMatchObject({ version: 3, pinned: false, outdated: false });
      expect(value('precio_letras').value).toBe('OCHENTA MILLONES DE PESOS M/CTE');
      expect(value('representante_nombre').value).toBe('REPRESENTANTE PRUEBA');
      expect(value('cuentas_bancarias').value).toBe('Banco Davivienda – Cuenta de ahorros No. 000111222333');
      // No seller on this sale and no phone on the project: blanks to fill by hand, listed
      expect(res.body.data.missingFields.map((f) => f.key)).toEqual(['proyecto_telefono', 'asesor_nombre']);
      expect(res.body.data.signature.status).toBe('borrador');
      expect(res.body.data.clauses).toHaveLength(19);
    });

    it('special clauses and data for this contract, without touching the template', async () => {
      const res = await request(app).put(`/api/contracts/${sale.contract._id}/document?companyId=${a.companyId}`).set(auth(a.token)).send({
        fields: { ciudad_firma: 'Villavicencio – Meta' },
        coBuyers: [{ name: 'Segunda Compradora', idNumber: '2.000.000', expeditionPlace: 'Acacías' }],
        extraClauses: [{ title: 'Acuerdo especial', body: 'El comprador **{{comprador_nombre}}** podrá pagar la cuota 3 el día 20.', afterClauseId: 'forma_pago' }],
        clauseEdits: [{ clauseId: 'mercadeo', removed: true }],
      }).expect(200);
      expect(res.body.data.template).toMatchObject({ version: 3, pinned: true });
      expect(res.body.data.clauses.map((c) => c.id)).toContain(res.body.data.extraClauses[0].id);
      expect(res.body.data.clauses.find((c) => c.title === 'Acuerdo especial').label).toBe('QUINTA. – ACUERDO ESPECIAL:');
      expect(res.body.data.clauses).toHaveLength(19);
      expect(res.body.data.fields.find((f) => f.key === 'ciudad_firma')).toMatchObject({ value: 'Villavicencio – Meta', source: 'contract' });
      const template = await ContractTemplate.findById(templateId).lean();
      expect(template.draft.clauses.some((c) => c.title === 'Acuerdo especial')).toBe(false);

      const bad = await request(app).put(`/api/contracts/${sale.contract._id}/document?companyId=${a.companyId}`).set(auth(a.token)).send({ fields: { no_existe: 'x' } });
      expect(bad.statusCode).toBe(400);
    });

    it('downloads the contract as an editable Word and as PDF with the same content', async () => {
      const docx = await request(app).get(`/api/contracts/${sale.contract._id}/document/download?format=docx&companyId=${a.companyId}`).set(auth(a.token)).buffer(true).parse(binary).expect(200);
      const xml = await documentXml(docx.body);
      expect(xml).toContain('CONTRATO DE PROMESA DE COMPRAVENTA');
      expect(xml).toContain('QUINTA. – ACUERDO ESPECIAL:');
      expect(xml).toContain('SEGUNDA COMPRADORA');
      expect(xml).toContain('Villavicencio – Meta');
      expect(xml).not.toContain('políticas de mercadeo');
      const amortization = tables(xml).find((t) => t.includes('VALOR A FINANCIAR $56.000.000 – 24 MESES'));
      expect(rowsOf(amortization)).toBe(24 + 3);

      const pdf = await request(app).get(`/api/contracts/${sale.contract._id}/document/download?format=pdf&companyId=${a.companyId}`).set(auth(a.token)).buffer(true).parse(binary).expect(200);
      expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-');
      const contract = await Contract.findById(sale.contract._id).lean();
      expect(contract.contractDocument.generatedCount).toBe(2);
      expect(contract.signature.signers.map((s) => [s.role, s.name])).toEqual([
        ['comprador', 'Comprador Prueba'], ['comprador', 'Segunda Compradora'], ['representante_legal', 'Representante Prueba'],
      ]);
    });

    it('a seller generates the contract of their own sale only', async () => {
      await request(app).get(`/api/contracts/${sellerSale.contract._id}/document/download?format=pdf&companyId=${a.companyId}`).set(auth(seller.token)).buffer(true).parse(binary).expect(200);
      await request(app).get(`/api/contracts/${sale.contract._id}/document?companyId=${a.companyId}`).set(auth(otherSeller.token)).expect(404);
      await request(app).put(`/api/contracts/${sellerSale.contract._id}/signature?companyId=${a.companyId}`).set(auth(seller.token)).send({ status: 'listo_para_firmar' }).expect(403);
    });

    it('signing by hand: ready to sign, upload the scan, then changes only by otrosí', async () => {
      const ready = await request(app).put(`/api/contracts/${sale.contract._id}/signature?companyId=${a.companyId}`).set(auth(a.token)).send({ status: 'listo_para_firmar' }).expect(200);
      expect(ready.body.data.status).toBe('listo_para_firmar');
      await request(app).put(`/api/contracts/${sale.contract._id}/signature?companyId=${a.companyId}`).set(auth(a.token)).send({ status: 'firmado_electronico' }).expect(400);

      await request(app).put(`/api/contracts/${sale.contract._id}/legal-status?companyId=${a.companyId}`).set(auth(a.token))
        .field('legalStatus', 'firmado').field('signedAt', '2026-12-12')
        .attach('document', Buffer.from('%PDF-1.4 signed'), { filename: 'firmado.pdf', contentType: 'application/pdf' })
        .expect(200);
      const doc = await request(app).get(`/api/contracts/${sale.contract._id}/document?companyId=${a.companyId}`).set(auth(a.token)).expect(200);
      expect(doc.body.data.signed).toBe(true);
      expect(doc.body.data.locked).toBe(true);
      expect(doc.body.data.signature.status).toBe('firmado_manual');
      expect(doc.body.data.signature.signers.every((s) => s.status === 'firmado')).toBe(true);
      const contract = await Contract.findById(sale.contract._id).lean();
      expect(contract.legalStatus).toBe('firmado');
      expect(contract.contractDocumentUrl).toBe('https://files.test/contracts/signed.pdf');

      const blocked = await request(app).put(`/api/contracts/${sale.contract._id}/document?companyId=${a.companyId}`).set(auth(a.token)).send({ fields: { ciudad_firma: 'Otra' } });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.body.message).toContain('otrosí');
    });

    it('an otrosí with a new clause, generated as a document and linked to the amendment', async () => {
      const res = await request(app).post(`/api/contracts/${sale.contract._id}/otrosi?companyId=${a.companyId}`).set(auth(a.token)).send({
        reason: 'Las partes acuerdan una fecha de entrega distinta.', approvedByName: 'Gerencia', approvedAt: '2026-12-13',
        clauses: [{ title: 'Entrega', body: 'La entrega del lote será en el **segundo semestre de 2028**.' }],
      }).expect(200);
      const entry = res.body.data.contract.planHistory.find((h) => h.kind === 'otrosi');
      expect(entry.summary).toBe('Otrosí: cláusula «Entrega»');
      expect(res.body.data.contract.legalStatus).toBe('con_otrosi');

      const docx = await request(app).get(`/api/contracts/${sale.contract._id}/otrosi/${entry._id}/document?format=docx&companyId=${a.companyId}`).set(auth(a.token)).buffer(true).parse(binary).expect(200);
      const xml = await documentXml(docx.body);
      expect(xml).toContain('OTROSÍ No. 1 AL CONTRATO DE PROMESA DE COMPRAVENTA');
      expect(xml).toContain('PRIMERA. – ENTREGA:');
      expect(xml).toContain('segundo semestre de 2028');

      await request(app).post(`/api/contracts/${sale.contract._id}/otrosi/${entry._id}/signed?companyId=${a.companyId}`).set(auth(a.token))
        .attach('document', Buffer.from('%PDF-1.4 otrosi'), { filename: 'otrosi.pdf', contentType: 'application/pdf' })
        .expect(200);
      const contract = await Contract.findById(sale.contract._id).lean();
      expect(contract.planHistory.find((h) => String(h._id) === String(entry._id)).documentUrl).toBe('https://files.test/contracts/signed.pdf');
    });

    it('an otrosí still needs a change or a clause', async () => {
      const res = await request(app).post(`/api/contracts/${sale.contract._id}/otrosi?companyId=${a.companyId}`).set(auth(a.token)).send({ reason: 'x', approvedByName: 'y', approvedAt: '2026-12-13' });
      expect(res.statusCode).toBe(400);
    });
  });
});

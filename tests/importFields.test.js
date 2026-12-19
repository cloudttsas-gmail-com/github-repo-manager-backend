import 'dotenv/config';
import request from 'supertest';
import XLSX from 'xlsx';
import app from '../src/app.js';
import { portfolioFieldCatalog, templateHeadersOf, REQUIREMENT_LABELS } from '../src/data/portfolioFields.js';
import { PROPERTY_TYPES } from '../src/utils/propertyIdentifier.js';

// The catalog of columns the import wizard explains (planes/2026-12-18-normalizacion-en-el-importador.md):
// it has to name exactly the columns of the template the importer hands out.
const binary = (res, callback) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
};

const templateHeaders = async (propertyType) => {
  const res = await request(app).get(`/api/import/template?propertyType=${propertyType}`).buffer().parse(binary);
  expect(res.status).toBe(200);
  const workbook = XLSX.read(res.body, { type: 'buffer' });
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '' })[0];
};

describe('portfolio field catalog', () => {
  test.each(PROPERTY_TYPES)('names the columns of the %s template, in its order', async (propertyType) => {
    const headers = await templateHeaders(propertyType);
    expect(templateHeadersOf(portfolioFieldCatalog(propertyType))).toEqual(headers.map(String));
  });

  test('every column is explained and has one key', () => {
    PROPERTY_TYPES.forEach((propertyType) => {
      const { fields, groups, repeated } = portfolioFieldCatalog(propertyType);
      const groupKeys = groups.map((g) => g.key);
      expect(new Set(fields.map((f) => f.key)).size).toBe(fields.length);
      fields.forEach((field) => {
        expect(groupKeys).toContain(field.group);
        expect(Object.keys(REQUIREMENT_LABELS)).toContain(field.requirement);
        expect(field.requirementLabel).toBe(REQUIREMENT_LABELS[field.requirement]);
        ['what', 'format', 'ifMissing'].forEach((text) => expect(field[text].length).toBeGreaterThan(3));
        expect(field.example.length).toBeGreaterThan(0);
        if (field.type === 'choice' || field.type === 'yesno') expect(field.values.length).toBeGreaterThan(1);
        // A column Operix does not read is never asked for
        if (field.computed) expect(field.requirement).toBe('optional');
      });
      repeated.forEach((block) => expect(block.parts.filter((p) => p.required).map((p) => p.key)).toEqual(['paid']));
    });
  });

  test('the unit is named after the kind of project', () => {
    expect(portfolioFieldCatalog('apartamentos').fields.slice(0, 4).map((f) => f.header)).toEqual(['ETAPA', 'TORRE', 'PISO', 'APARTAMENTO']);
    expect(portfolioFieldCatalog('locales').fields.slice(0, 2).map((f) => f.header)).toEqual(['ETAPA', 'LOCAL']);
    expect(portfolioFieldCatalog(undefined).propertyType).toBe('lotes');
  });
});

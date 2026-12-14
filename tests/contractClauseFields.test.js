import { resolveFieldValues } from '../src/services/contractDocs/fields.js';

describe('contract clause fields', () => {
  it('fills the clause percentages and terms from the project settings', () => {
    const ctx = {
      company: {
        name: 'Proyecto',
        contractClauses: { withdrawalPenaltyPercent: 20, penaltyClausePercent: 20, lotTransferFeePercent: 6, refundTermMonths: 24 },
        legalRequirementRule: { overdueDays: 90 },
      },
    };
    const v = resolveFieldValues(ctx);
    expect(v.penalidad_desistimiento.value).toBe('veinte por ciento (20 %)');
    expect(v.clausula_penal_porcentaje.value).toBe('veinte por ciento (20 %)');
    expect(v.gastos_traslado.value).toBe('seis por ciento (6 %)');
    expect(v.plazo_devolucion_meses.value).toBe('veinticuatro (24)');
    expect(v.requerimiento_dias_mora.value).toBe('noventa (90)');
  });

  it('leaves them missing when the project has not set them', () => {
    const v = resolveFieldValues({ company: { name: 'Proyecto' } });
    expect(v.penalidad_desistimiento.source).toBe('missing');
  });
});

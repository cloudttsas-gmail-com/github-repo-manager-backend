import { buildNomenclature, formatStageName, withStageName } from '../src/utils/propertyIdentifier.js';
import { lotLabel } from '../src/services/statementSummary.service.js';

// The stage is typed as a name («4», «Prueba») and shown with its label, never twice
describe('Stage name in lot names', () => {
  it('adds «Etapa» only when the stage does not have it', () => {
    expect(formatStageName('4')).toBe('Etapa 4');
    expect(formatStageName(' Prueba ')).toBe('Etapa Prueba');
    expect(formatStageName('Etapa Prueba')).toBe('Etapa Prueba');
    expect(formatStageName('etapa 2')).toBe('etapa 2');
    expect(formatStageName('Fase 1')).toBe('Fase 1');
    expect(formatStageName('')).toBe('');
    expect(formatStageName(undefined)).toBe('');
    // Shops: the stage is usually the mall's name
    expect(formatStageName('Centro Comercial Plaza', 'locales')).toBe('Centro Comercial Plaza');
  });

  it('builds the nomenclature with the stage label', () => {
    expect(buildNomenclature('lotes', { stage: '4', manzana: '3', lotNumber: '3' })).toBe('Etapa 4 - Mz 3 - Lote 3');
    expect(buildNomenclature('lotes', { stage: 'Etapa Prueba', manzana: 'Mz A', lotNumber: 'Lote 1' })).toBe('Etapa Prueba - Mz A - Lote 1');
    expect(buildNomenclature('apartamentos', { stage: '2', tower: 'A', floor: '3', lotNumber: '301' })).toBe('Etapa 2 - Torre A - Piso 3 - Apto 301');
    expect(buildNomenclature('locales', { stage: 'Plaza', lotNumber: '102' })).toBe('Plaza - Local 102');
  });

  it('shows the names saved before with the label, and leaves the rest alone', () => {
    expect(withStageName('4 - Mz 3 - Lote 3', '4', 'lotes')).toBe('Etapa 4 - Mz 3 - Lote 3');
    expect(withStageName('Etapa Prueba - Mz A - Lote PRUEBA-01', 'Etapa Prueba')).toBe('Etapa Prueba - Mz A - Lote PRUEBA-01');
    expect(withStageName('Mz 44 - Lote 5', '2')).toBe('Mz 44 - Lote 5');
    expect(withStageName('Lote esquinero', '4')).toBe('Lote esquinero');
    expect(withStageName('', '4')).toBe('');
    expect(lotLabel({ stage: '4', manzana: '3', lotNumber: '3', nomenclature: '4 - Mz 3 - Lote 3' })).toBe('Etapa 4 - Mz 3 - Lote 3');
    expect(lotLabel({ stage: '4', manzana: '3', lotNumber: '3' })).toBe('Etapa 4 - Manzana: 3 - Lote: 3');
  });
});

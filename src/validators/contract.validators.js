import { z } from 'zod';
import { TERMINATION_TYPES } from '../models/Contract.js';

const objectId = /^[0-9a-fA-F]{24}$/;

// Multipart forms send numbers as text; an empty field means 0
const amount = (label) => z.preprocess(
  (value) => (value === '' || value === null || value === undefined ? undefined : value),
  z.coerce.number({ error: `El valor ${label} debe ser un número` })
    .refine(Number.isFinite, { error: `El valor ${label} debe ser un número` })
    .min(0, { error: `El valor ${label} no puede ser negativo` })
    .optional(),
);

/**
 * «Terminar contrato»: type, date and reason are required; the amounts are data only (no money moves).
 * The service parses the same fields (`terminationInputSchema`), also for the historical import.
 */
export const terminationInputSchema = z.object({
  type: z.enum(TERMINATION_TYPES, { error: 'Elige el tipo de terminación: desistimiento, incumplimiento, mutuo acuerdo o fallecimiento del comprador' }),
  date: z.union([z.string(), z.date()], { error: 'Indica la fecha de la terminación' })
    .refine((value) => value !== '' && !Number.isNaN(new Date(value).getTime()), { error: 'La fecha de la terminación no es válida' }),
  reason: z.string({ error: 'El motivo de la terminación es obligatorio' })
    .trim()
    .min(1, { error: 'El motivo de la terminación es obligatorio' })
    .max(1000, { error: 'El motivo no puede pasar de 1000 caracteres' }),
  refundAmount: amount('a devolver'),
  retainedAmount: amount('retenido'),
  observations: z.string().trim().max(2000, { error: 'Las observaciones no pueden pasar de 2000 caracteres' }).optional(),
  // Why the amounts differ from what the project clauses propose (required then, checked by the service)
  adjustmentReason: z.string().trim().max(1000, { error: 'El motivo del ajuste no puede pasar de 1000 caracteres' }).optional(),
  // «Fallecimiento del comprador»: heirs or succession that receive the refund
  heirsNote: z.string().trim().max(2000, { error: 'Los datos de los herederos no pueden pasar de 2000 caracteres' }).optional(),
});

export const terminateContractValidation = z.object({
  params: z.object({
    id: z.string().regex(objectId, { error: 'Contrato no encontrado' }),
  }),
  body: terminationInputSchema,
});

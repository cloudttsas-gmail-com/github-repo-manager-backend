import mongoose from 'mongoose';
import { BUSINESS_TYPES, DEFAULT_BUSINESS_TYPE } from '../config/businessTypes.js';

/**
 * An Operix plan charged per project (Administración › Plataforma › Planes). Global, one document per
 * plan; the superadmin edits the values. Money in whole Colombian pesos, monthly, before IVA. The math
 * lives in services/pricingRules.js; the four initial plans are seeded by ensurePricingPlans.
 */
const tiersSchema = new mongoose.Schema({
  // Units per tranche above the included ones, discount per tranche (percent), minimum per-unit price
  // and the per-unit value the discounts start from
  size: { type: Number, required: true, min: 1 },
  discountPct: { type: Number, required: true, min: 0, max: 99 },
  floor: { type: Number, required: true, min: 0 },
  reference: { type: Number, required: true, min: 0 },
}, { _id: false });

const pricingPlanSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, trim: true, lowercase: true },
  name: { type: String, required: true, trim: true, maxlength: 40 },
  // The product the plan is charged to; plans stored before the field existed are real estate
  businessType: { type: String, enum: BUSINESS_TYPES, default: DEFAULT_BUSINESS_TYPE },
  order: { type: Number, default: 0 },
  active: { type: Boolean, default: true },
  base: { type: Number, required: true, min: 0 },
  includedUnits: { type: Number, required: true, min: 0 },
  // Flat plans only; tiered plans (Ciudadela) charge by tranches
  extraUnit: { type: Number, default: 0, min: 0 },
  executives: { type: Number, default: 0, min: 0 },
  users: { type: Number, default: 0, min: 0 },
  tiers: { type: tiersSchema, default: undefined },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount' },
}, { timestamps: true });

pricingPlanSchema.set('toJSON', {
  transform: (doc, obj) => {
    delete obj.__v;
    return obj;
  },
});

export default mongoose.model('PricingPlan', pricingPlanSchema);

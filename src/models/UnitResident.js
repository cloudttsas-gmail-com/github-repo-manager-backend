import mongoose from 'mongoose';

export const RESIDENT_ROLES = ['owner', 'tenant'];

/**
 * Who is linked to a unit of a residential complex: the owners and the tenants (residents) that live
 * there, with the day they started and the day they left (null while current). The person is a Client.
 * A unit has one billing contact at a time: the one who receives the account statement and reminders.
 */
const unitResidentSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  unitId: { type: mongoose.Schema.Types.ObjectId, ref: 'PropertyUnit', required: true },
  clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true },
  role: { type: String, enum: RESIDENT_ROLES, required: true },
  // 'YYYY-MM-DD' of Bogotá
  from: { type: String, required: true },
  to: { type: String, default: null },
  isBillingContact: { type: Boolean, default: false },
}, { timestamps: true });

// Only one current billing contact per unit; a person is current at most once in a unit
unitResidentSchema.index(
  { unitId: 1, isBillingContact: 1 },
  { unique: true, partialFilterExpression: { isBillingContact: true, to: { $type: 'null' } } },
);
unitResidentSchema.index(
  { unitId: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { to: { $type: 'null' } } },
);
unitResidentSchema.index({ companyId: 1, clientId: 1 });

export default mongoose.model('UnitResident', unitResidentSchema);

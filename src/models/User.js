import mongoose from 'mongoose';

/**
 * User = membership within a tenant.
 * A single UserAccount can have multiple User records (one per tenant).
 */
const userSchema = new mongoose.Schema({
  accountId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'UserAccount',
    required: [true, 'Account reference is required'],
  },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: [true, 'Tenant reference is required'],
  },
  role: {
    type: String,
    enum: ['superadmin', 'tenant_admin', 'company_admin', 'agent', 'vendedor', 'cliente', 'administrador', 'gerente', 'jefe_cartera', 'auxiliar_cartera', 'contador', 'auxiliar_contable', 'ejecutivo_comercial'],
    required: [true, 'Role is required'],
  },
  clientId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Client',
    required: false,
  },
  status: {
    type: String,
    enum: ['active', 'inactive'],
    default: 'active',
  },
  // The person has not accepted to join this team yet (utils/teamInvitation.js): the email invited
  invitedEmail: {
    type: String,
    default: undefined,
  },
  // Cédula of the team member (advisors are matched by it on import); unique within the tenant when set
  documentNumber: {
    type: String,
    trim: true,
    default: undefined,
  },
}, {
  timestamps: true,
});

// A single account can only have one membership per tenant
userSchema.index({ accountId: 1, tenantId: 1 }, { unique: true });
userSchema.index({ accountId: 1 });
userSchema.index({ tenantId: 1 });
userSchema.index(
  { tenantId: 1, documentNumber: 1 },
  { unique: true, partialFilterExpression: { documentNumber: { $type: 'string' } } },
);

userSchema.methods.toJSON = function () {
  const obj = this.toObject();
  delete obj.__v;
  return obj;
};

const User = mongoose.model('User', userSchema);

export default User;

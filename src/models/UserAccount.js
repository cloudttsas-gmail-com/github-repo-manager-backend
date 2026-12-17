import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const userAccountSchema = new mongoose.Schema({
  email: {
    type: String,
    required: [true, 'Email is required'],
    unique: true,
    lowercase: true,
    trim: true,
    match: [/^\S+@\S+\.\S+$/, 'Please provide a valid email'],
  },
  passwordHash: {
    type: String,
    required: [true, 'Password is required'],
    minlength: [4, 'Password must be at least 4 characters'],
    select: false,
  },
  fullName: {
    type: String,
    required: [true, 'Full name is required'],
    trim: true,
    minlength: [2, 'Name must be at least 2 characters'],
    maxlength: [150, 'Name cannot exceed 150 characters'],
  },
  // Team member's mobile, for the notices that reach them by WhatsApp (digits only)
  phone: {
    type: String,
    trim: true,
    default: '',
  },
  documentoIdentidad: {
    type: String,
    trim: true,
  },
  status: {
    type: String,
    enum: ['active', 'inactive'],
    default: 'active',
  },
  role: {
    type: String,
    enum: ['user', 'superadmin'],
    default: 'user',
  },
  lastLogin: Date,
  // A profile created without access (an advisor loaded from the import with name and cédula only):
  // its email is an internal placeholder and its password random; it cannot sign in until the team
  // adds its email and WhatsApp and Operix sends it the link to create its password
  noAccess: {
    type: Boolean,
    default: undefined,
  },
  // One-time link to create the password (the welcome of a new inmobiliaria): only the hash is kept.
  // `invitation`: it only went to the email, so using it also accepts the teams that invited the person
  passwordSetup: {
    type: new mongoose.Schema({ tokenHash: String, expiresAt: Date, invitation: Boolean }, { _id: false }),
    select: false,
    default: undefined,
  },
  // Pending change of the sign-in email asked from Mi perfil: confirmed with a one-time link sent to
  // the new address (only its hash is kept); tenantId is where it was asked, for the audit log
  emailChange: {
    type: new mongoose.Schema({ email: String, tokenHash: String, expiresAt: Date, requestedAt: Date, tenantId: mongoose.Schema.Types.ObjectId, role: String }, { _id: false }),
    select: false,
    default: undefined,
  },
  // When the account created its password with a one-time link (the invitation was accepted)
  passwordCreatedAt: Date,
  // When Operix replaced the password with a random one (replacePassword, a buyer who becomes the owner
  // of a business or joins a team): sessions opened before it end, and the person gets the link to create a new one
  passwordReplacedAt: Date,
  // Invitation of an Operix superadmin (Administración › Plataforma › Superadministradores): last send
  invitation: {
    type: new mongoose.Schema({
      sentAt: Date,
      sentBy: { accountId: { type: mongoose.Schema.Types.ObjectId, ref: 'UserAccount' }, name: String },
      count: { type: Number, default: 0 },
    }, { _id: false }),
    default: undefined,
  },
  profileImage: {
    type: String,
    default: null,
  },
}, {
  timestamps: true,
});

// Hash password before saving
userAccountSchema.pre('save', async function (next) {
  if (!this.isModified('passwordHash')) {
    return next();
  }
  // Spaces at the edges are dropped: a password copied from a PDF or a message often brings one
  // along, and nobody can see it in the field
  const password = String(this.passwordHash);
  const trimmed = password.trim();
  const salt = await bcrypt.genSalt(12);
  this.passwordHash = await bcrypt.hash(trimmed || password, salt);
  next();
});

// Compare password method
// A password typed or pasted with a space at either edge still matches; accounts created before
// edges were trimmed keep matching with the exact text
userAccountSchema.methods.comparePassword = async function (candidatePassword) {
  const candidate = String(candidatePassword);
  if (await bcrypt.compare(candidate, this.passwordHash)) return true;
  const trimmed = candidate.trim();
  return Boolean(trimmed) && trimmed !== candidate && bcrypt.compare(trimmed, this.passwordHash);
};

// Remove sensitive data from JSON
userAccountSchema.methods.toJSON = function () {
  const obj = this.toObject();
  delete obj.passwordHash;
  delete obj.passwordSetup;
  delete obj.__v;
  return obj;
};

userAccountSchema.index({ status: 1 });

const UserAccount = mongoose.model('UserAccount', userAccountSchema);

export default UserAccount;

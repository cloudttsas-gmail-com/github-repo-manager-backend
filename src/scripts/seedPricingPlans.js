/**
 * Seeds the four Operix plans (Cimiento, Estructura, Torre, Ciudadela) that don't exist yet.
 * Idempotent: a plan that already exists is never changed, so the values edited in
 * Administración › Plataforma › Planes are kept. The API also seeds them on the first read.
 *
 * Usage: npm run seed:plans (uses MONGODB_URI from the environment or .env)
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { ensurePricingPlans } from '../services/pricing.service.js';
import PricingPlan from '../models/PricingPlan.js';

dotenv.config();

const run = async () => {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  const { created } = await ensurePricingPlans();
  const plans = await PricingPlan.find().sort({ order: 1 }).select('key name base includedUnits').lean();
  console.log(`Plans created: ${created}. Plans in the database: ${plans.map((p) => p.key).join(', ')}`);
};

run()
  .catch((error) => {
    console.error('Seed failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());

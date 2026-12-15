// The kinds of business a tenant can run. It is fixed when the tenant is created.
export const BUSINESS_TYPES = ['real_estate', 'residential_complex'];
export const DEFAULT_BUSINESS_TYPE = 'real_estate';

// Tenants created before the field existed have none: they are real estate
export const businessTypeOf = (tenant) => tenant?.businessType || DEFAULT_BUSINESS_TYPE;

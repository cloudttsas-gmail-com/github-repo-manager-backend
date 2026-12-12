import { describe, it, expect, afterEach } from '@jest/globals';
import mongoose from 'mongoose';
import {
  isBusinessDay, graceEndDay, overdueCutoff, daysLate, payByDay, nonBusinessReason,
} from '../src/utils/businessDays.js';
import {
  SATURDAY_PAYMENT_MODES, saturdayPaymentOf, rememberSaturdayPayment, graceRules, payByRules,
} from '../src/services/businessCalendar.service.js';
import { resolvePaymentPlanPolicy, validatePaymentPlanPolicy } from '../src/services/paymentPlanRules.js';
import { buildStatementSummary } from '../src/services/statementSummary.service.js';

/**
 * Whether Saturday is a payment day, chosen by each project (Configuración › Plan de pagos):
 * - payDay (default): Saturday is a business day, as article 829 of the Código de Comercio says;
 * - payByFriday: Saturday is no payment day and the buyer is asked to pay by Friday; arrears still
 *   count from the due date (or the next business day for a Sunday or holiday);
 * - payOnMonday: Saturday is no payment day and the buyer may pay on Monday without arrears.
 */

const due = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
const at = (ymd) => new Date(`${ymd}T09:00:00-05:00`);
const OFF = { saturdayOff: true };

describe('Saturday as a payment day', () => {
  afterEach(() => rememberSaturdayPayment('000000000000000000000001', undefined));

  it('without Saturday, the calendar skips it both ways', () => {
    expect(isBusinessDay('2027-02-13')).toBe(true); // Saturday
    expect(isBusinessDay('2027-02-13', OFF)).toBe(false);
    expect(graceEndDay(due('2027-02-13'), OFF)).toBe('2027-02-15'); // Saturday → Monday
    expect(graceEndDay(due('2027-02-14'), OFF)).toBe('2027-02-15'); // Sunday → Monday, as always
    expect(payByDay(due('2027-02-14'), OFF)).toBe('2027-02-12'); // Sunday → Friday
    expect(payByDay(due('2027-02-13'), OFF)).toBe('2027-02-12'); // Saturday → Friday
    expect(payByDay(due('2027-01-11'), OFF)).toBe('2027-01-08'); // Reyes on Monday → Friday
    expect(nonBusinessReason('2027-02-13', OFF)).toBe('sábado');
    expect(nonBusinessReason('2027-02-13')).toBeNull();
  });

  it('a quota due on Saturday is still in time on Monday only without Saturday', () => {
    const monday = at('2027-02-15');
    expect(due('2027-02-13') < overdueCutoff(monday)).toBe(true);
    expect(due('2027-02-13') < overdueCutoff(monday, OFF)).toBe(false);
    expect(due('2027-02-12') < overdueCutoff(monday, OFF)).toBe(true); // Friday's quota is late
    expect(daysLate(due('2027-02-13'), monday)).toBe(2);
    expect(daysLate(due('2027-02-13'), monday, OFF)).toBe(0);
    expect(daysLate(due('2027-02-13'), at('2027-02-16'), OFF)).toBe(1);
  });

  it('each mode says which calendar the arrears and the reminder use', () => {
    expect(SATURDAY_PAYMENT_MODES).toEqual(['payDay', 'payByFriday', 'payOnMonday']);
    const id = '000000000000000000000001';
    expect(saturdayPaymentOf(id)).toBe('payDay');
    expect([graceRules(id), payByRules(id)]).toEqual([{ saturdayOff: false }, { saturdayOff: false }]);
    rememberSaturdayPayment(id, 'payByFriday');
    expect([graceRules(id), payByRules(id)]).toEqual([{ saturdayOff: false }, { saturdayOff: true }]);
    rememberSaturdayPayment(new mongoose.Types.ObjectId(id), 'payOnMonday');
    expect([graceRules(id), payByRules(id)]).toEqual([{ saturdayOff: true }, { saturdayOff: true }]);
    expect(graceRules(undefined)).toEqual({ saturdayOff: false });
  });

  it('is part of the payment plan policy, Saturday counting by default', () => {
    expect(resolvePaymentPlanPolicy({}).saturdayPayment).toBe('payDay');
    expect(validatePaymentPlanPolicy({ saturdayPayment: 'payOnMonday' }).saturdayPayment).toBe('payOnMonday');
    expect(() => validatePaymentPlanPolicy({ saturdayPayment: 'sunday' })).toThrow('sábado');
  });

  it('the statement follows the project: a Saturday quota on Monday is late or in time', () => {
    const companyId = '000000000000000000000001';
    const contract = { _id: 'c1', companyId, totalValue: 1000000 };
    const quotas = [{ _id: 'q1', companyId, contract: 'c1', type: 'normal', number: 1, value: 500000, amountPaid: 0, status: 'pendiente', dueDate: due('2027-02-13') }];
    const monday = at('2027-02-15');
    expect(buildStatementSummary(contract, quotas, { now: monday }).status).toBe('en_mora');
    rememberSaturdayPayment(companyId, 'payByFriday');
    expect(buildStatementSummary(contract, quotas, { now: monday }).status).toBe('en_mora');
    rememberSaturdayPayment(companyId, 'payOnMonday');
    const inTime = buildStatementSummary(contract, quotas, { now: monday });
    expect(inTime.status).toBe('al_dia');
    expect(inTime.quotas[0].state).toBe('pendiente');
  });
});

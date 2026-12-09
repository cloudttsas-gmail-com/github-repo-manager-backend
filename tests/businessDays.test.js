import { describe, it, expect } from '@jest/globals';
import {
  colombianHolidays, isBusinessDay, graceEndDay, overdueCutoff, daysLate,
} from '../src/utils/businessDays.js';
import { colombianHolidays as fromContactPolicy } from '../src/services/contactPolicy.service.js';

// Due dates are stored at noon in Bogotá (parseBusinessDate)
const due = (ymd) => new Date(`${ymd}T12:00:00-05:00`);
// A moment in the morning of a Bogotá day
const at = (ymd) => new Date(`${ymd}T09:00:00-05:00`);
const overdueOn = (dueYmd, todayYmd) => due(dueYmd) < overdueCutoff(at(todayYmd));

describe('business days in Colombia', () => {
  it('keeps the holiday calendar where contact rules expect it', () => {
    expect(colombianHolidays(2026).has('2026-0-12')).toBe(true);
    expect(fromContactPolicy).toBe(colombianHolidays);
  });

  it('treats Sundays and holidays as non-business days, Saturdays as business days', () => {
    expect(isBusinessDay('2026-01-10')).toBe(true); // Saturday
    expect(isBusinessDay('2026-01-11')).toBe(false); // Sunday
    expect(isBusinessDay('2026-01-12')).toBe(false); // Reyes, moved to Monday
    expect(isBusinessDay('2026-01-13')).toBe(true);
  });

  it('moves a due date on a Sunday or holiday to the next business day', () => {
    expect(graceEndDay(due('2026-01-11'))).toBe('2026-01-13');
    expect(graceEndDay(due('2026-01-12'))).toBe('2026-01-13');
    expect(graceEndDay(due('2026-01-10'))).toBe('2026-01-10');
    expect(graceEndDay('2026-12-08')).toBe('2026-12-09');
  });

  it('a quota due on a Monday holiday is overdue only from Wednesday', () => {
    expect(overdueOn('2026-01-12', '2026-01-12')).toBe(false);
    expect(overdueOn('2026-01-12', '2026-01-13')).toBe(false);
    expect(overdueOn('2026-01-12', '2026-01-14')).toBe(true);
    expect(daysLate(due('2026-01-12'), at('2026-01-13'))).toBe(0);
    expect(daysLate(due('2026-01-12'), at('2026-01-14'))).toBe(1);
  });

  it('a quota due on a Saturday before a holiday Monday is overdue from Sunday', () => {
    expect(overdueOn('2026-01-10', '2026-01-10')).toBe(false);
    expect(overdueOn('2026-01-10', '2026-01-11')).toBe(true);
    expect(overdueOn('2026-01-10', '2026-01-13')).toBe(true);
    expect(daysLate(due('2026-01-10'), at('2026-01-13'))).toBe(3);
  });

  it('an ordinary business day works as before', () => {
    expect(overdueOn('2026-01-20', '2026-01-20')).toBe(false);
    expect(overdueOn('2026-01-20', '2026-01-21')).toBe(true);
    expect(daysLate(due('2026-01-20'), at('2026-01-25'))).toBe(5);
  });

  it('the 8 December holiday: overdue on the 10th, not on the 9th', () => {
    expect(overdueOn('2026-12-08', '2026-12-09')).toBe(false);
    expect(overdueOn('2026-12-08', '2026-12-10')).toBe(true);
  });

  it('crosses the year: a Sunday 31 December 2028 waits for 2 January 2029 (1 January is a holiday)', () => {
    expect(graceEndDay(due('2028-12-31'))).toBe('2029-01-02');
    expect(overdueOn('2028-12-31', '2029-01-02')).toBe(false);
    expect(overdueOn('2028-12-31', '2029-01-03')).toBe(true);
  });

  it('late in the evening in Bogotá is still the same day', () => {
    const lateEvening = new Date('2026-01-13T23:30:00-05:00');
    expect(due('2026-01-12') < overdueCutoff(lateEvening)).toBe(false);
  });
});

import { actorOf } from '../src/utils/actor.js';

describe('actorOf', () => {
  it('records account, name, email, role and IP of the requester', () => {
    expect(actorOf({ user: { accountId: 'a1', fullName: 'Laura', email: 'l@x.co', role: 'cartera' }, ip: '181.1.2.3' }))
      .toEqual({ accountId: 'a1', name: 'Laura', email: 'l@x.co', role: 'cartera', ip: '181.1.2.3' });
  });

  it('falls back to name, then email, for the display name', () => {
    expect(actorOf({ user: { accountId: 'a1', name: 'Luis', email: 'l@x.co' } }).name).toBe('Luis');
    expect(actorOf({ user: { accountId: 'a1', email: 'l@x.co' } }).name).toBe('l@x.co');
  });

  it('falls back to _id when accountId is missing', () => {
    expect(actorOf({ user: { _id: 'u9', email: 'l@x.co' } }).accountId).toBe('u9');
  });
});

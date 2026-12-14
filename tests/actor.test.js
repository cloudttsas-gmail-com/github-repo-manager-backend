import { actorOf, clientIpOf } from '../src/utils/actor.js';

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

  it('uses the visitor IP Cloudflare forwards, not the Cloudflare edge address', () => {
    const req = { user: { accountId: 'a1' }, ip: '172.68.12.143', headers: { 'cf-connecting-ip': '181.50.60.70' } };
    expect(actorOf(req).ip).toBe('181.50.60.70');
  });
});

describe('clientIpOf', () => {
  it('prefers CF-Connecting-IP and falls back to req.ip', () => {
    expect(clientIpOf({ ip: '172.68.1.1', headers: { 'cf-connecting-ip': ' 2800:e2::1 ' } })).toBe('2800:e2::1');
    expect(clientIpOf({ ip: '181.1.2.3', headers: {} })).toBe('181.1.2.3');
    expect(clientIpOf({ ip: '181.1.2.3' })).toBe('181.1.2.3');
    expect(clientIpOf(undefined)).toBeUndefined();
  });
});

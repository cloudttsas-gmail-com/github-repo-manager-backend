/**
 * Who is behind a request, as stored in `by` / `sentBy` fields: the account, a display name, the
 * email, the role and the IP, so a change can be traced to a person and a place.
 */
/**
 * The visitor's IP. Requests reach the API through Cloudflare and then the CapRover proxy, so
 * req.ip is the Cloudflare edge; Cloudflare sends the visitor's address in CF-Connecting-IP.
 */
export const clientIpOf = (req) => {
  const forwarded = req?.headers?.['cf-connecting-ip'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.trim();
  return req?.ip;
};

export const actorOf = (req) => {
  const user = req?.user || {};
  return {
    accountId: user.accountId || user._id,
    name: user.fullName || user.name || user.email,
    email: user.email,
    role: user.role,
    ip: clientIpOf(req),
  };
};

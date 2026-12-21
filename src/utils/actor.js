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

/** The role of the person, also while they use «Ver como» another one */
export const realRoleOf = (user) => user?.viewAs?.realRole || user?.role;

/** The membership of the person, also while they see the records of someone else in «Ver como» */
export const authorIdOf = (user) => user?.viewAs?.realUserId || user?.userId;

/**
 * Whose record a new one is, for the records that decide what a seller sees (createdBy of a client):
 * the person seen in «Ver como», or the real one when nobody was chosen.
 */
export const ownerIdOf = (user) => (user?.viewAs && !user.viewAs.userId ? user.viewAs.realUserId : user?.userId);

export const actorOf = (req) => {
  const user = req?.user || {};
  return {
    accountId: user.accountId || user._id,
    name: user.fullName || user.name || user.email,
    email: user.email,
    role: realRoleOf(user),
    ip: clientIpOf(req),
  };
};

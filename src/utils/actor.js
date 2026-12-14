/**
 * Who is behind a request, as stored in `by` / `sentBy` fields: the account, a display name, the
 * email, the role and the IP, so a change can be traced to a person and a place.
 */
export const actorOf = (req) => {
  const user = req?.user || {};
  return {
    accountId: user.accountId || user._id,
    name: user.fullName || user.name || user.email,
    email: user.email,
    role: user.role,
    ip: req?.ip,
  };
};

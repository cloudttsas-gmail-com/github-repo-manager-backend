/**
 * The tests create and delete whole collections, so they only run against a disposable database: a
 * Mongo on this machine whose database name starts with operix_test. Anything else (the address of
 * a real environment left in `.env`, a local copy of real data) stops the run.
 */

const TEST_DATABASE = /^operix_test[A-Za-z0-9_-]*$/;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const URI = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)\/([^/?]+)(?:\?.*)?$/;

const HOW_TO = 'The tests delete whole collections, so they only run against a local database whose name starts with '
  + 'operix_test. For example: MONGODB_URI="mongodb://127.0.0.1:27018/operix_test?replicaSet=rs0" npm test';

/** Throws unless `uri` is a local test database. The message never repeats the address: it may carry a password. */
export const assertTestDatabase = (uri) => {
  const [, hosts, name] = URI.exec(String(uri || '')) || [];
  if (!hosts) throw new Error(`MONGODB_URI is missing or is not a local address. ${HOW_TO}`);
  if (!hosts.split(',').every((host) => LOCAL_HOST.test(host))) throw new Error(`MONGODB_URI points outside this machine. ${HOW_TO}`);
  if (!TEST_DATABASE.test(name)) throw new Error(`The database in MONGODB_URI is not a test database. ${HOW_TO}`);
};

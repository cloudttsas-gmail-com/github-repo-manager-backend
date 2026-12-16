import net from 'net';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { assertTestDatabase } from './testDatabase.js';

/**
 * Runs before every test file (jest.setupFiles in package.json). `.env` is read here first, as the
 * tests would, so what is checked is the address they are going to use.
 */
dotenv.config();
assertTestDatabase(process.env.MONGODB_URI);

// Some tests connect on their own: every connection goes through the same check
['connect', 'createConnection'].forEach((method) => {
  const open = mongoose[method].bind(mongoose);
  mongoose[method] = (uri, ...rest) => {
    if (uri !== undefined || method === 'connect') assertTestDatabase(uri);
    return open(uri, ...rest);
  };
});

// A test server takes a port that is free on 127.0.0.1, where supertest calls it; on every address it
// could share the port with another program of this machine, which would answer in its place
// (_listen2 is the step Node keeps for wrapping: giving the host to listen() resolves it later, and
// supertest reads the port at once)
const LOCAL_ONLY = Symbol.for('operix.test.localOnly');
if (!net.Server.prototype[LOCAL_ONLY]) {
  const open = net.Server.prototype._listen2;
  net.Server.prototype[LOCAL_ONLY] = true;
  net.Server.prototype._listen2 = function openLocally(address, port, type, ...rest) {
    return address === null && port === 0 ? open.call(this, '127.0.0.1', 0, 4, ...rest) : open.call(this, address, port, type, ...rest);
  };
}

// Nothing leaves this machine: a test that needs one of these sets its own fake value. They stay
// empty instead of deleted, so reading `.env` again does not bring them back
[
  'RESEND_API_KEY', 'SENDME_API_KEY', 'GEMINI_API_KEY',
  'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_WABA_ID', 'WHATSAPP_PROVIDER', 'WHATSAPP_VERIFY_TOKEN',
  'META_APP_ID', 'META_APP_SECRET', 'META_CONFIG_ID',
  'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME',
].forEach((name) => { process.env[name] = ''; });
process.env.ENABLE_NOTIFICATIONS = 'false';
// Without an endpoint the storage client would look for the bucket in AWS
process.env.R2_ENDPOINT = 'http://127.0.0.1:9';

// Keys that only sign and encrypt inside the tests
process.env.JWT_SECRET ||= 'operix-test-access';
process.env.JWT_REFRESH_SECRET ||= 'operix-test-refresh';
process.env.PLATFORM_SECRETS_KEY = 'a'.repeat(64);

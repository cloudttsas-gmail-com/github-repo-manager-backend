import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { assertTestDatabase } from './setup/testDatabase.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('The suite only runs against a local test database', () => {
  it.each([
    'mongodb://127.0.0.1:27017/operix_test',
    'mongodb://localhost:27018/operix_test?replicaSet=rs0',
    'mongodb://[::1]:27018/operix_test_whatsapp',
    'mongodb://127.0.0.1:27018,127.0.0.1:27019/operix_test?replicaSet=rs0',
  ])('accepts %s', (uri) => {
    expect(() => assertTestDatabase(uri)).not.toThrow();
  });

  it.each([
    ['no address', undefined],
    ['an empty address', ''],
    ['an Atlas cluster', 'mongodb+srv://user:secret@cluster0.example.mongodb.net/operix_test'],
    ['a remote host', 'mongodb://user:secret@db.example.com:27017/operix_test'],
    ['one remote host among local ones', 'mongodb://127.0.0.1:27017,db.example.com:27017/operix_test'],
    ['a remote host that looks local', 'mongodb://127.0.0.1.example.com:27017/operix_test'],
    ['a local copy of real data', 'mongodb://127.0.0.1:27017/operix'],
    ['a name that only contains the test prefix', 'mongodb://127.0.0.1:27017/copy_operix_test'],
    ['no database name', 'mongodb://127.0.0.1:27017'],
    ['something that is not an address', 'operix_test'],
  ])('refuses %s', (_, uri) => {
    expect(() => assertTestDatabase(uri)).toThrow(/operix_test/);
  });

  it('never prints the user or password of the address', () => {
    expect(() => assertTestDatabase('mongodb://admin:hunter2@db.example.com/operix')).toThrow(
      expect.objectContaining({ message: expect.not.stringMatching(/admin|hunter2/) }),
    );
  });

  it('a test cannot open another database by itself', async () => {
    await expect((async () => mongoose.connect('mongodb://db.example.com:27017/operix'))()).rejects.toThrow(/operix_test/);
    await expect((async () => mongoose.createConnection('mongodb://db.example.com:27017/operix'))()).rejects.toThrow(/operix_test/);
  });

  it('a test file pointed at a real database stops before running anything', () => {
    const run = spawnSync(process.execPath, ['--experimental-vm-modules', 'node_modules/jest/bin/jest.js', '--forceExit', '--runInBand', 'tests/health.test.js'], {
      cwd: root,
      env: { ...process.env, MONGODB_URI: 'mongodb://real-data.invalid:27017/operix' },
      encoding: 'utf8',
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/operix_test/);
    expect(run.stderr).not.toMatch(/should return 200|✓|✕/);
  }, 120000);

  it('no credential of an outside service reaches the tests', () => {
    ['RESEND_API_KEY', 'SENDME_API_KEY', 'WHATSAPP_ACCESS_TOKEN', 'META_APP_SECRET', 'GEMINI_API_KEY', 'R2_SECRET_ACCESS_KEY'].forEach((name) => {
      expect(process.env[name] || '').toBe('');
    });
    expect(process.env.ENABLE_NOTIFICATIONS).not.toBe('true');
  });
});

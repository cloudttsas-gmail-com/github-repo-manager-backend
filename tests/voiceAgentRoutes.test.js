import request from 'supertest';
import app from '../src/app.js';

const TOOLS = ['consultar-cuotas', 'consultar-faq', 'registrar-promesa', 'escalar-asesor'];
// The value that used to be accepted when ELEVENLABS_WEBHOOK_SECRET was missing
const OLD_SECRET = 'secret_elevenlabs_super_seguro_123';

describe('Voice agent tools are gone', () => {
  it.each(TOOLS)('%s answers nobody, not even with the old secret', async (tool) => {
    const url = `/api/ai/agent-tools/${tool}`;
    const byHeader = await request(app).post(url).set('X-Elevenlabs-Secret', OLD_SECRET).send({});
    const byBearer = await request(app).post(url).set('Authorization', `Bearer ${OLD_SECRET}`).send({});
    expect([401, 404]).toContain(byHeader.statusCode);
    expect([401, 404]).toContain(byBearer.statusCode);
  });

  it('keeps the call history behind a session', async () => {
    const res = await request(app).get('/api/ai/call-logs/client/000000000000000000000000');
    expect(res.statusCode).toBe(401);
  });
});

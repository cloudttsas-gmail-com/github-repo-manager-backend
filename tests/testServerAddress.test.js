import http from 'http';
import { once } from 'events';

describe('Test server address', () => {
  // supertest listens on a free port and calls 127.0.0.1. Listening on every address, macOS may give
  // a port that another program already has on 127.0.0.1, and that program would answer the test
  it('a server on any free port listens only on 127.0.0.1', async () => {
    const server = http.createServer().listen(0);
    await once(server, 'listening');
    const { address } = server.address();
    server.close();
    expect(address).toBe('127.0.0.1');
  });
});

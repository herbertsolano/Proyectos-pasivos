import test from 'node:test';
import assert from 'node:assert/strict';
import { CapitalApi } from '../js/api.js';

// Dos peticiones salen con la sesión caducada; una recibe su rechazo cuando la otra ya la renovó.
test('la sesión caducada se renueva una sola vez aunque un rechazo llegue tarde', async (t) => {
  let logins = 0;
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    if (path === '/session') {
      logins++;
      return new Response(JSON.stringify({ accountType: 'CFD', currentAccountId: 'A1' }), {
        headers: { CST: `nueva${logins}`, 'X-SECURITY-TOKEN': 's' },
      });
    }
    seen.push(`${path} ${headers.CST}`);
    if (headers.CST !== 'vieja') return new Response('{}');
    if (path === '/tarde') await new Promise((r) => setTimeout(r, 600));
    return new Response('{"errorCode":"error.invalid.session.token"}', { status: 401 });
  });
  const session = { tokens: { CST: 'vieja', 'X-SECURITY-TOKEN': 's' }, accountId: 'A1' };
  const api = new CapitalApi({ env: 'demo', apiKey: 'k', identifier: 'i', password: 'p', session });
  await Promise.all([api.request('GET', '/tarde'), api.request('GET', '/pronto')]);
  assert.equal(logins, 1);
  assert.deepEqual(seen.sort(), ['/pronto nueva1', '/pronto vieja', '/tarde nueva1', '/tarde vieja']);
});

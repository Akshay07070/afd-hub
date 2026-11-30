const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('../server');

let server;
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('homepage loads successfully', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /text\/html/);
});

test('unauthenticated session and owner routes are protected', async () => {
  const session = await fetch(`${baseUrl}/api/session`);
  assert.equal(session.status, 401);

  const owner = await fetch(`${baseUrl}/api/owner/users`);
  assert.equal(owner.status, 403);
});

test('invalid JSON returns a clear 400 response', async () => {
  const response = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{invalid'
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Invalid JSON request body');
});

test('registration validates phone, name, and password', async () => {
  const response = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '123', name: 'A', password: 'short' })
  });
  assert.equal(response.status, 400);
});

test('security headers are present', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(response.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
});

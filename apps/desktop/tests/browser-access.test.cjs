const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const { BlockList } = require('node:net');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createBrowserAccess } = require('../src/main/browser-access.cjs');

function localAccess(t, state = 'listening', options = {}) {
  const scope = new BlockList();
  scope.addAddress('127.0.0.1');
  const access = createBrowserAccess({
    readListener: async () => ({
      state,
      adapter: 'test',
      endpoint: '127.0.0.1:43110',
    }),
    readSubnet: () => scope,
    ...options,
  });
  t.after(() => access.stop());
  return access;
}

function guest(session) {
  const url = new URL(session.url);
  const secret = url.hash.slice(1);
  return (route, key = secret, options = {}) =>
    fetch(url.origin + route, {
      ...options,
      headers: { Authorization: `Bearer ${key}`, ...options.headers },
    });
}

test('browser file access exposes only the selected file and closes on revoke', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'lanvory-guest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const selected = path.join(dir, 'notes.txt');
  await writeFile(selected, 'selected content');
  const access = localAccess(t);
  const session = await access.start('file', selected, () => true);
  const request = guest(session);
  const secret = new URL(session.url).hash.slice(1);
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/guest.js')).status, 200);
  assert.equal((await request('/session', 'wrong')).status, 403);
  assert.equal((await request('/session')).status, 200);
  assert.equal(
    (
      await request('/session', secret, {
        headers: { Origin: 'https://example.com' },
      })
    ).status,
    403,
  );
  assert.equal(
    (await request('/download', secret, { method: 'POST', body: 'key=wrong' }))
      .status,
    403,
  );
  const result = await request('/download', secret, {
    method: 'POST',
    body: new URLSearchParams({ key: secret }),
  });
  assert.equal(
    result.headers.get('content-disposition'),
    "attachment; filename*=UTF-8''notes.txt",
  );
  assert.equal(await result.text(), 'selected content');
  assert.equal(access.status().completed, 1);
  access.stop();
  assert.equal(access.status(), null);
  await assert.rejects(request('/'));
});

test('each browser gets its own approval and revocation for screen frames', async (t) => {
  const access = localAccess(t);
  const session = await access.start('screen', undefined, () => true);
  const request = guest(session);
  assert.equal(
    (await request('/join', undefined, { method: 'POST' })).status,
    400,
  );
  assert.equal(
    (await request('/join', undefined, { method: 'POST', body: 'name=++' }))
      .status,
    400,
  );
  const first = await (
    await request('/join', undefined, {
      method: 'POST',
      body: new URLSearchParams({ name: 'Mai' }),
    })
  ).json();
  assert.equal(first.name, 'Mai');
  assert.equal(access.status().viewers[0].name, 'Mai');
  const jpeg = Uint8Array.of(255, 216, 255, 217);
  assert.equal((await request('/frame', first.key)).status, 403);
  assert.equal((await request('/frame')).status, 403);
  access.decide(session.id, first.id, true);
  assert.equal((await request('/frame', first.key)).status, 204);
  assert.equal(access.frame(session.id, jpeg), true);
  const image = await request('/frame', first.key);
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), jpeg);
  assert.equal(
    (
      await request('/frame', first.key, {
        headers: { 'If-None-Match': image.headers.get('etag') },
      })
    ).status,
    304,
  );
  const second = await (
    await request('/join', undefined, {
      method: 'POST',
      body: new URLSearchParams({ name: 'Mai' }),
    })
  ).json();
  assert.equal(second.id, first.id + 1);
  assert.equal((await request('/frame', second.key)).status, 403);
  const afterFrameTimeout = Date.now() + 4000;
  const clock = t.mock.method(Date, 'now', () => afterFrameTimeout);
  try {
    assert.equal((await request('/frame', first.key)).status, 204);
    assert.equal(access.frame(session.id, jpeg), true);
    assert.equal((await request('/frame', first.key)).status, 200);
  } finally {
    clock.mock.restore();
  }
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  assert.equal(access.frame(session.id, Uint8Array.of(1, 2, 3)), false);
  assert.equal(access.frame(session.id, png), true);
  const sharpFrame = await request('/frame', first.key);
  assert.equal(sharpFrame.headers.get('content-type'), 'image/png');
  assert.deepEqual(new Uint8Array(await sharpFrame.arrayBuffer()), png);
  access.decide(session.id, first.id, false);
  assert.equal((await request('/frame', first.key)).status, 403);
});

test('browser access requires the LAN listener', async (t) => {
  await assert.rejects(
    localAccess(t, 'stopped').start('screen', undefined, () => true),
    /Turn on Local Network/,
  );
});

test('a declined browser frees capacity for a new request', async (t) => {
  const access = localAccess(t);
  const session = await access.start('screen', undefined, () => true);
  const request = guest(session);
  for (let index = 0; index < 8; index++) {
    assert.equal(
      (
        await request('/join', undefined, {
          method: 'POST',
          body: new URLSearchParams({ name: 'Mai' }),
        })
      ).status,
      200,
    );
  }
  assert.equal(
    (
      await request('/join', undefined, {
        method: 'POST',
        body: new URLSearchParams({ name: 'Mai' }),
      })
    ).status,
    429,
  );
  access.decide(session.id, 0, false);
  const response = await request('/join', undefined, {
    method: 'POST',
    body: new URLSearchParams({ name: 'Mai' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, 8);
});

test('an expired session closes its listener', async (t) => {
  const access = localAccess(t, 'listening', { sessionLifetime: 120 });
  const session = await access.start('screen', undefined, () => true);
  const request = guest(session);
  await new Promise((resolve) => setTimeout(resolve, 160));
  await assert.rejects(request('/session'));
  assert.equal(access.status(), null);
});

test('changing the approved LAN subnet ends a session', async (t) => {
  let scope = new BlockList();
  scope.addSubnet('127.0.0.0', 8);
  const access = localAccess(t, 'listening', { readSubnet: () => scope });
  const session = await access.start('screen', undefined, () => true);
  const request = guest(session);
  assert.equal((await request('/session')).status, 200);
  scope = new BlockList();
  scope.addSubnet('127.0.0.0', 16);
  for (let attempt = 0; attempt < 30 && access.status(); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(access.status(), null);
  await assert.rejects(request('/session'));
});

test('registered service opens only after guest approval and stops on revocation', async (t) => {
  const service = http.createServer(async (req, res) => {
    if (req.url === '/redirect')
      return res.writeHead(302, { Location: '/' }).end();
    if (req.url === '/external')
      return res.writeHead(302, { Location: 'http://example.com/' }).end();
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      return res.end(body);
    }
    assert.ok(!req.headers.cookie?.includes('lanvory_browser_access'));
    res.end('Local dashboard');
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());
  const access = localAccess(t, 'listening', {
    readService: async (id) =>
      id === 'dashboard'
        ? `127.0.0.1:${service.address().port}`
        : '192.168.1.8:80',
  });
  await assert.rejects(
    access.start('service', 'unknown', () => true),
    /registered local HTTP service/,
  );
  const session = await access.start('service', 'dashboard', () => true);
  const request = guest(session);
  assert.equal(new URL(session.url).pathname, '/_lanvory/');
  assert.equal((await request('/_lanvory/guest.js')).status, 200);
  assert.equal((await request('/')).status, 403);
  const viewer = await (
    await request('/_lanvory/join', undefined, {
      method: 'POST',
      body: new URLSearchParams({ name: 'Mai' }),
    })
  ).json();
  assert.equal(
    (await request('/_lanvory/open', viewer.key, { method: 'POST' })).status,
    403,
  );
  access.decide(session.id, viewer.id, true);
  const open = await request('/_lanvory/open', viewer.key, { method: 'POST' });
  assert.equal(open.status, 200);
  const cookie = open.headers.get('set-cookie').split(';')[0];
  assert.match(open.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const auth = { headers: { Cookie: cookie }, redirect: 'manual' };
  assert.equal(await (await request('/', '', auth)).text(), 'Local dashboard');
  assert.equal(
    await (
      await request('/submit', '', { ...auth, method: 'POST', body: 'payload' })
    ).text(),
    'payload',
  );
  assert.equal(
    (await request('/redirect', '', auth)).headers.get('location'),
    new URL(session.url).origin + '/',
  );
  assert.equal((await request('/external', '', auth)).status, 502);
  assert.equal(
    (
      await request('/', '', {
        headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
      })
    ).status,
    403,
  );
  access.decide(session.id, viewer.id, false);
  assert.equal((await request('/', '', auth)).status, 403);
});

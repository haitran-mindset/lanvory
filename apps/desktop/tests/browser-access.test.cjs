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
  const sessionRes = await request('/session');
  assert.equal(sessionRes.status, 200);
  const sessionInfo = await sessionRes.json();
  assert.equal(sessionInfo.size, 'selected content'.length);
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

test('registered service proxies WebSocket upgrades for approved guests and closes on revocation', async (t) => {
  const service = http.createServer((_req, res) => res.end('ok'));
  service.on('upgrade', (req, socket) => {
    assert.equal(req.headers.origin, `http://127.0.0.1:${service.address().port}`);
    assert.ok(!req.headers.cookie?.includes('lanvory_browser_access'));
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: test-accept\r\n\r\n',
    );
    socket.on('data', (chunk) => socket.write(chunk));
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  t.after(() => service.close());

  const access = localAccess(t, 'listening', {
    readService: async () => `127.0.0.1:${service.address().port}`,
  });
  const session = await access.start('service', 'ws-app', () => true);
  const request = guest(session);
  const origin = new URL(session.url);

  const denied = await new Promise((resolve) => {
    const req = http.request({
      hostname: origin.hostname,
      port: origin.port,
      path: '/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        Origin: origin.origin,
      },
    });
    req.on('response', (res) => resolve(res.statusCode));
    req.end();
  });
  assert.equal(denied, 403);

  const viewer = await (
    await request('/_lanvory/join', undefined, {
      method: 'POST',
      body: new URLSearchParams({ name: 'Lan' }),
    })
  ).json();
  access.decide(session.id, viewer.id, true);
  const open = await request('/_lanvory/open', viewer.key, { method: 'POST' });
  const cookie = open.headers.get('set-cookie').split(';')[0];

  const { wsSocket, closed } = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: origin.hostname,
      port: origin.port,
      path: '/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        Origin: origin.origin,
        Cookie: `${cookie}; app=1`,
      },
    });
    req.on('upgrade', (res, socket) => {
      assert.equal(res.statusCode, 101);
      assert.equal(res.headers['sec-websocket-accept'], 'test-accept');
      const closedPromise = new Promise((done) => socket.once('close', done));
      resolve({ wsSocket: socket, closed: closedPromise });
    });
    req.on('response', (res) => reject(new Error(`Unexpected ${res.statusCode}`)));
    req.on('error', reject);
    req.end();
  });

  const echoed = await new Promise((resolve) => {
    wsSocket.once('data', (chunk) => resolve(chunk.toString('utf8')));
    wsSocket.write('ping');
  });
  assert.equal(echoed, 'ping');

  access.decide(session.id, viewer.id, false);
  await closed;
});

test('registered service forwards app auth/CSRF/proxy headers and streams SSE', async (t) => {
  let activeStream;
  const service = http.createServer((req, res) => {
    if (req.url === '/headers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          authorization: req.headers.authorization,
          csrf: req.headers['x-csrf-token'],
          requestedWith: req.headers['x-requested-with'],
          nextAction: req.headers['next-action'],
          rsc: req.headers.rsc,
          forwardedHost: req.headers['x-forwarded-host'] ?? null,
          forwardedProto: req.headers['x-forwarded-proto'],
          forwardedFor: req.headers['x-forwarded-for'],
        }),
      );
      return;
    }
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('data: hello\n\n');
      activeStream = res;
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    activeStream?.destroy();
    service.close();
  });

  const access = localAccess(t, 'listening', {
    readService: async () => `127.0.0.1:${service.address().port}`,
  });
  const session = await access.start('service', 'sse-app', () => true);
  const request = guest(session);
  const origin = new URL(session.url);
  const viewer = await (
    await request('/_lanvory/join', undefined, {
      method: 'POST',
      body: new URLSearchParams({ name: 'An' }),
    })
  ).json();
  access.decide(session.id, viewer.id, true);
  const open = await request('/_lanvory/open', viewer.key, { method: 'POST' });
  const cookie = open.headers.get('set-cookie').split(';')[0];

  const headersRes = await request('/headers', '', {
    headers: {
      Cookie: cookie,
      Authorization: 'Bearer app-secret',
      'X-CSRF-Token': 'csrf-123',
      'X-Requested-With': 'XMLHttpRequest',
      'Next-Action': 'action-hash',
      RSC: '1',
    },
  });
  assert.equal(headersRes.status, 200);
  const forwarded = await headersRes.json();
  assert.equal(forwarded.authorization, 'Bearer app-secret');
  assert.equal(forwarded.csrf, 'csrf-123');
  assert.equal(forwarded.requestedWith, 'XMLHttpRequest');
  assert.equal(forwarded.nextAction, 'action-hash');
  assert.equal(forwarded.rsc, '1');
  assert.equal(forwarded.forwardedHost, null);
  assert.equal(forwarded.forwardedProto, 'http');
  assert.equal(forwarded.forwardedFor, '127.0.0.1');

  const sseRes = await request('/events', '', { headers: { Cookie: cookie } });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const first = await reader.read();
  assert.equal(
    new TextDecoder().decode(first.value),
    'data: hello\n\n',
  );
  access.decide(session.id, viewer.id, false);
  await assert.rejects(() => reader.read());
});

test('screen sharing pushes binary JPEG frames over /frame-ws and closes on revocation', async (t) => {
  const access = localAccess(t);
  const session = await access.start('screen', undefined, () => true);
  const request = guest(session);
  const origin = new URL(session.url);

  const viewer = await (
    await request('/_lanvory/join'.slice('/_lanvory'.length), undefined, {
      method: 'POST',
      body: new URLSearchParams({ name: 'Binh' }),
    })
  ).json();

  const denied = await new Promise((resolve) => {
    const req = http.request({
      hostname: origin.hostname,
      port: origin.port,
      path: `/frame-ws?key=${encodeURIComponent(viewer.key)}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        Origin: origin.origin,
      },
    });
    req.on('response', (res) => resolve(res.statusCode));
    req.end();
  });
  assert.equal(denied, 403);

  access.decide(session.id, viewer.id, true);
  const { wsSocket, closed } = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: origin.hostname,
      port: origin.port,
      path: `/frame-ws?key=${encodeURIComponent(viewer.key)}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        Origin: origin.origin,
      },
    });
    req.on('upgrade', (res, socket) => {
      assert.equal(res.statusCode, 101);
      const closedPromise = new Promise((done) => socket.once('close', done));
      resolve({ wsSocket: socket, closed: closedPromise });
    });
    req.on('response', (res) => reject(new Error(`Unexpected ${res.statusCode}`)));
    req.on('error', reject);
    req.end();
  });

  const jpeg = Uint8Array.from([255, 216, 255, 224, 0, 16, 74, 70]);
  const received = new Promise((resolve) => {
    const onData = (chunk) => {
      if (chunk[0] === 0x82) {
        wsSocket.off('data', onData);
        resolve(chunk);
      }
    };
    wsSocket.on('data', onData);
  });
  assert.equal(access.frame(session.id, jpeg), true);
  const wsPacket = await received;
  // Opcode 0x82 (binary), length 8
  assert.equal(wsPacket[0], 0x82);
  assert.equal(wsPacket[1], jpeg.length);
  assert.deepEqual(new Uint8Array(wsPacket.subarray(2)), jpeg);

  access.decide(session.id, viewer.id, false);
  await closed;
});

function encodeMaskedWsText(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

test('WebRTC signaling relays offer/answer/ice over /frame-ws and switches to JPEG on fallback', async (t) => {
  const signals = [];
  const access = localAccess(t, 'listening', {
    onSignal: (event) => signals.push(event),
  });
  const session = await access.start('screen', undefined, () => true);
  const request = guest(session);
  const origin = new URL(session.url);

  const viewer = await (
    await request('/join', undefined, {
      method: 'POST',
      body: new URLSearchParams({ name: 'iPhone' }),
    })
  ).json();
  access.decide(session.id, viewer.id, true);

  const initialModePromise = new Promise((resolve, reject) => {
    const req = http.request({
      hostname: origin.hostname,
      port: origin.port,
      path: `/frame-ws?key=${encodeURIComponent(viewer.key)}&codec=webrtc`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        Origin: origin.origin,
      },
    });
    req.on('upgrade', (res, socket, head) => {
      assert.equal(res.statusCode, 101);
      if (head?.length) {
        resolve({ socket, firstChunk: head });
      } else {
        socket.once('data', (firstChunk) => resolve({ socket, firstChunk }));
      }
    });
    req.on('response', (res) => reject(new Error(`Unexpected ${res.statusCode}`)));
    req.on('error', reject);
    req.end();
  });
  const { socket: wsSocket, firstChunk } = await initialModePromise;
  t.after(() => wsSocket.destroy());
  assert.equal(firstChunk[0], 0x81);
  assert.deepEqual(
    JSON.parse(firstChunk.subarray(2, 2 + (firstChunk[1] & 0x7f)).toString('utf8')),
    { type: 'mode', mode: 'auto' },
  );

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(signals.length, 1);
  assert.equal(signals[0].type, 'rtc-join');
  const { clientId } = signals[0];

  const modeUpdatePromise = new Promise((resolve) => wsSocket.once('data', resolve));
  assert.equal(
    access.signal(session.id, '*', { type: 'mode', mode: 'text' }),
    true,
  );
  const modeUpdateFrame = await modeUpdatePromise;
  assert.deepEqual(
    JSON.parse(modeUpdateFrame.subarray(2, 2 + (modeUpdateFrame[1] & 0x7f)).toString('utf8')),
    { type: 'mode', mode: 'text' },
  );
  const viewerInfo = await (await request('/viewer', viewer.key)).json();
  assert.equal(viewerInfo.streamMode, 'text');

  const offerPromise = new Promise((resolve) => wsSocket.once('data', resolve));
  const offerPayload = { type: 'offer', sdp: { type: 'offer', sdp: 'v=0\r\n' } };
  assert.equal(access.signal(session.id, clientId, offerPayload), true);
  const offerFrame = await offerPromise;
  assert.equal(offerFrame[0], 0x81);
  const offerLen = offerFrame[1] & 0x7f;
  assert.deepEqual(
    JSON.parse(offerFrame.subarray(2, 2 + offerLen).toString('utf8')),
    offerPayload,
  );

  wsSocket.write(
    encodeMaskedWsText(
      JSON.stringify({
        type: 'answer',
        sdp: { type: 'answer', sdp: 'v=0\r\n' },
      }),
    ),
  );
  wsSocket.write(
    encodeMaskedWsText(
      JSON.stringify({
        type: 'ice',
        candidate: { candidate: 'candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host' },
      }),
    ),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(signals[1].type, 'rtc-signal');
  assert.equal(signals[1].payload.type, 'answer');
  assert.equal(signals[2].type, 'rtc-signal');
  assert.equal(signals[2].payload.type, 'ice');

  const jpeg = Uint8Array.from([255, 216, 255, 224, 0, 16, 74, 70]);
  assert.equal(access.frame(session.id, jpeg), true);

  const fallbackFramePromise = new Promise((resolve) => wsSocket.once('data', resolve));
  wsSocket.write(encodeMaskedWsText(JSON.stringify({ type: 'fallback', codec: 'jpeg' })));
  const fallbackFrame = await fallbackFramePromise;
  assert.equal(signals[3].type, 'rtc-leave');
  assert.equal(fallbackFrame[0], 0x82);
  assert.deepEqual(new Uint8Array(fallbackFrame.subarray(2)), jpeg);
});

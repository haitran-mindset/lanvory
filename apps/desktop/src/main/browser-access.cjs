const http = require('node:http');
const { BlockList, isIPv4 } = require('node:net');
const { networkInterfaces } = require('node:os');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { constants } = require('node:fs');
const { open, readFile } = require('node:fs/promises');
const path = require('node:path');
const {
  accessCookie,
  cookieKey,
  proxyService,
  proxyUpgrade,
  serviceTarget,
} = require('./browser-service.cjs');
const { pipeline } = require('node:stream/promises');

const lifetime = 10 * 60_000;
const viewerIdleTimeout = 90_000;
const maxFrameAge = 3000;
const maxFrame = 3 * 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const wsGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsBinaryFrame(payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x82;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x82;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}
const token = () => randomBytes(32).toString('base64url');
const matches = (value, expected) =>
  typeof value === 'string' &&
  value.length === expected.length &&
  Buffer.byteLength(value) === expected.length &&
  timingSafeEqual(Buffer.from(value), Buffer.from(expected));

function subnet(adapter, address) {
  const nic = networkInterfaces()[adapter]?.find(
    (entry) =>
      entry.address === address && entry.family === 'IPv4' && !entry.internal,
  );
  const prefix = Number(nic?.cidr?.split('/')[1]);
  const [first, second] = address.split('.').map(Number);
  const minimumPrefix =
    first === 10
      ? 8
      : first === 172 && second >= 16 && second <= 31
        ? 12
        : (first === 192 && second === 168) || (first === 169 && second === 254)
          ? 16
          : 32;
  if (
    !nic ||
    !Number.isInteger(prefix) ||
    prefix < minimumPrefix ||
    prefix >= 32
  )
    return null;
  const list = new BlockList();
  list.addSubnet(address, prefix, 'ipv4');
  return list;
}

function createBrowserAccess({
  readListener,
  readSubnet = subnet,
  readService,
  sessionLifetime = lifetime,
}) {
  let active;
  let starting = false;
  let generation = 0;

  function stop(session = active) {
    if (!session) {
      generation++;
      return;
    }
    if (session !== active) return;
    generation++;
    active = undefined;
    clearTimeout(session.expiry);
    clearInterval(session.monitor);
    session.frame = undefined;
    session.server.close();
    for (const socket of session.sockets) socket.destroy();
    void session.file?.close().catch(() => {});
  }

  const status = () => {
    if (active && Date.now() >= active.expiresAt) stop();
    if (!active) return null;
    pruneViewers(active);
    const { id, url, expiresAt, kind, name, completed, viewers } = active;
    return {
      id,
      url,
      expiresAt,
      kind,
      name,
      completed,
      viewers: [...viewers.values()].map(({ id, name, state }) => ({
        id,
        name,
        state,
      })),
    };
  };

  async function start(kind, input, canStart, durationMs = sessionLifetime) {
    if (active || starting)
      throw new Error('Close the current browser session first.');
    const effectiveLifetime =
      typeof durationMs === 'number' &&
      Number.isFinite(durationMs) &&
      durationMs > 0 &&
      durationMs <= 2 * 60 * 60_000
        ? durationMs
        : sessionLifetime;
    starting = true;
    const operation = generation;
    const filePath = kind === 'file' ? input : undefined;
    let file;
    let fileSize;
    let target;
    let session;
    try {
      const listener = await readListener();
      const address = listener?.endpoint?.split(':')[0];
      const scope =
        isIPv4(address ?? '') && readSubnet(listener.adapter, address);
      if (listener?.state !== 'listening' || !scope)
        throw new Error('Turn on Local Network on an approved adapter first.');
      if (kind === 'file') {
        try {
          file = await open(
            filePath,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          const info = await file.stat();
          if (!info.isFile()) throw new Error();
          fileSize = info.size;
        } catch {
          throw new Error('Choose a regular file that Lanvory can read.');
        }
      }
      if (kind === 'service') {
        target = serviceTarget(await readService?.(input));
        if (!target) throw new Error('Choose a registered local HTTP service.');
      }
      const [page, script] = await Promise.all(
        ['html', 'js'].map((ext) =>
          readFile(path.join(__dirname, `browser-guest.${ext}`)),
        ),
      );
      if (!canStart() || operation !== generation) return null;
      session = {
        id: token(),
        secret: token(),
        kind,
        file,
        size: fileSize,
        target,
        name: filePath
          ? path.basename(filePath)
          : kind === 'service'
            ? input
            : '',
        page,
        script,
        scope,
        viewers: new Map(),
        sockets: new Set(),
        screenSockets: new Set(),
        completed: 0,
        nextViewerId: 0,
        frameSequence: 0,
      };
      const server = http.createServer(
        { requestTimeout: 60_000, headersTimeout: 5_000, maxHeaderSize: 8192 },
        (req, res) =>
          void handle(session, req, res).catch(() => {
            if (!res.headersSent) res.writeHead(400);
            res.end();
          }),
      );
      session.server = server;
      server.maxConnections = 128;
      server.setTimeout(10_000, (socket) => socket.destroy());
      server.on('connection', (socket) => {
        session.sockets.add(socket);
        socket.once('close', () => session.sockets.delete(socket));
      });
      server.on('upgrade', (req, socket, head) =>
        handleUpgrade(session, req, socket, head),
      );
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, address, resolve);
      });
      active = session;
      server.on('error', () => stop(session));
      session.origin = `http://${address}:${server.address().port}`;
      session.url = `${session.origin}${target ? '/_lanvory/' : '/'}#${session.secret}`;
      session.expiresAt = Date.now() + effectiveLifetime;
      session.expiry = setTimeout(() => stop(session), effectiveLifetime);
      let checking = false;
      session.monitor = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          const current = await readListener();
          const currentScope = readSubnet(listener.adapter, address);
          if (
            current?.state !== 'listening' ||
            current.adapter !== listener.adapter ||
            current.endpoint !== listener.endpoint ||
            currentScope?.rules[0] !== scope.rules[0]
          ) {
            stop(session);
          } else if (
            target &&
            serviceTarget(await readService?.(input))?.origin !== target.origin
          ) {
            stop(session);
          }
        } catch {
          stop(session);
        } finally {
          checking = false;
        }
      }, 2000);
      if (!canStart() || operation !== generation) stop(session);
      return status();
    } catch (error) {
      if (session && session === active) stop(session);
      throw error;
    } finally {
      if (!session || session !== active) await file?.close().catch(() => {});
      starting = false;
    }
  }

  function pruneViewers(session) {
    const cutoff = Date.now() - viewerIdleTimeout;
    for (const [key, viewer] of session.viewers) {
      if (
        viewer.responses.size === 0 &&
        viewer.lastSeen < cutoff &&
        !(session.kind === 'service' && viewer.state === 'approved')
      )
        session.viewers.delete(key);
    }
    if (
      ![...session.viewers.values()].some(
        (viewer) => viewer.state === 'approved',
      )
    )
      session.frame = undefined;
  }

  function isAllowedRequest(session, req) {
    return (
      session === active &&
      Date.now() < session.expiresAt &&
      req.headers.host === session.origin?.slice(7) &&
      isIPv4(req.socket.remoteAddress) &&
      session.scope.check(req.socket.remoteAddress, 'ipv4') &&
      (!req.headers.origin || req.headers.origin === session.origin)
    );
  }

  function handleScreenUpgrade(session, req, socket) {
    const wsKey = req.headers['sec-websocket-key'];
    if (
      String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' ||
      typeof wsKey !== 'string' ||
      !wsKey ||
      !isAllowedRequest(session, req) ||
      req.headers['sec-fetch-site'] === 'cross-site'
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let viewerKey;
    try {
      viewerKey = new URL(req.url, session.origin).searchParams.get('key');
    } catch {
      viewerKey = undefined;
    }
    const viewer = viewerKey ? session.viewers.get(viewerKey) : undefined;
    if (!viewer || viewer.state !== 'approved') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = createHash('sha1')
      .update(wsKey + wsGuid)
      .digest('base64');
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    viewer.lastSeen = Date.now();
    const client = { socket, viewer };
    viewer.responses.add(socket);
    session.screenSockets.add(client);
    const cleanup = () => {
      viewer.responses.delete(socket);
      session.screenSockets.delete(client);
      if (!socket.destroyed) socket.destroy();
    };
    socket.once('close', cleanup);
    socket.once('error', cleanup);
    socket.on('data', (chunk) => {
      viewer.lastSeen = Date.now();
      if (chunk.length >= 2 && (chunk[0] & 0x0f) === 0x08) cleanup();
    });
    if (session.frame && Date.now() - session.frameAt <= maxFrameAge) {
      socket.write(encodeWsBinaryFrame(session.frame.bytes));
    }
  }

  function handleUpgrade(session, req, socket, head) {
    if (session.kind === 'screen' && req.url?.startsWith('/frame-ws')) {
      handleScreenUpgrade(session, req, socket);
      return;
    }
    if (
      !session.target ||
      !req.url ||
      req.url.startsWith('/_lanvory/') ||
      !isAllowedRequest(session, req) ||
      req.headers['sec-fetch-site'] === 'cross-site'
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const viewer = session.viewers.get(cookieKey(req));
    if (viewer?.state !== 'approved') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    viewer.responses.add(socket);
    socket.once('close', () => viewer.responses.delete(socket));
    proxyUpgrade(req, socket, head, session.target, session.origin);
  }

  async function handle(session, req, res) {
    const reply = (code, data) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(data));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    if (!isAllowedRequest(session, req)) return reply(403, {});
    const route =
      session.target && req.url.startsWith('/_lanvory')
        ? req.url.slice('/_lanvory'.length)
        : req.url;
    if (session.target && !req.url.startsWith('/_lanvory/')) {
      const viewer = session.viewers.get(cookieKey(req));
      if (
        req.headers['sec-fetch-site'] === 'cross-site' ||
        viewer?.state !== 'approved'
      )
        return reply(403, {});
      viewer.responses.add(res);
      res.once('close', () => viewer.responses.delete(res));
      res.removeHeader('Content-Security-Policy');
      return proxyService(req, res, session.target, session.origin);
    }
    if (req.method === 'GET' && ['/', '/guest.js'].includes(route)) {
      const page = route === '/';
      res.writeHead(200, {
        'Content-Type': page
          ? 'text/html; charset=utf-8'
          : 'text/javascript; charset=utf-8',
      });
      return res.end(page ? session.page : session.script);
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') return reply(403, {});
    const hasLink = matches(
      req.headers.authorization,
      `Bearer ${session.secret}`,
    );
    if (req.method === 'GET' && route === '/session') {
      if (!hasLink) return reply(403, {});
      return reply(200, {
        kind: session.kind,
        name: session.name,
        remainingMs: session.expiresAt - Date.now(),
        ...(session.kind === 'file' ? { size: session.size } : {}),
      });
    }
    if (
      req.method === 'POST' &&
      route === '/download' &&
      session.kind === 'file'
    ) {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 128) return reply(400, {});
      }
      if (
        session !== active ||
        !matches(new URLSearchParams(body).get('key'), session.secret)
      )
        return reply(403, {});
      const info = await session.file.stat();
      if (session !== active) return reply(410, {});
      const filename = encodeURIComponent(session.name).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16)}`,
      );
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': info.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${filename}`,
      });
      async function* contents() {
        for (let offset = 0; offset < info.size; ) {
          const buffer = Buffer.allocUnsafe(
            Math.min(64 * 1024, info.size - offset),
          );
          const { bytesRead } = await session.file.read(
            buffer,
            0,
            buffer.length,
            offset,
          );
          if (!bytesRead) throw new Error('Shared file changed');
          offset += bytesRead;
          yield buffer.subarray(0, bytesRead);
        }
      }
      res.socket?.setTimeout(0);
      try {
        await pipeline(contents(), res);
      } finally {
        if (!res.socket?.destroyed) res.socket?.setTimeout(10_000);
      }
      session.completed++;
      return;
    }
    if (session.kind === 'file') return reply(404, {});
    if (req.method === 'POST' && route === '/join' && hasLink) {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024) return reply(400, {});
      }
      const name = new URLSearchParams(body).get('name')?.trim();
      if (!name || name.length > 40 || /[\p{Cc}\p{Cf}]/u.test(name))
        return reply(400, {});
      if (session !== active || Date.now() >= session.expiresAt)
        return reply(410, {});
      pruneViewers(session);
      if (session.viewers.size >= 8) {
        const retired = [...session.viewers].find(
          ([, viewer]) => viewer.state === 'denied',
        );
        if (!retired) return reply(429, {});
        session.viewers.delete(retired[0]);
      }
      const key = token();
      const viewer = {
        id: session.nextViewerId++,
        name,
        state: 'pending',
        lastSeen: Date.now(),
        responses: new Set(),
      };
      session.viewers.set(key, viewer);
      return reply(200, { key, id: viewer.id, name: viewer.name });
    }
    pruneViewers(session);
    const key = req.headers.authorization?.slice(7);
    const viewer = session.viewers.get(key);
    if (
      session.target &&
      req.method === 'POST' &&
      route === '/open' &&
      viewer?.state === 'approved' &&
      req.headers.authorization === `Bearer ${key}`
    ) {
      res.setHeader(
        'Set-Cookie',
        `${accessCookie}=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.ceil((session.expiresAt - Date.now()) / 1000)}`,
      );
      return reply(200, {});
    }
    if (
      req.method === 'GET' &&
      viewer &&
      req.headers.authorization === `Bearer ${key}`
    ) {
      if (route === '/viewer') {
        if (viewer.state !== 'denied') viewer.lastSeen = Date.now();
        return reply(200, {
          id: viewer.id,
          name: viewer.name,
          state: viewer.state,
        });
      }
      if (
        session.kind === 'screen' &&
        route === '/frame' &&
        viewer.state === 'approved'
      ) {
        viewer.lastSeen = Date.now();
        if (!session.frame || Date.now() - session.frameAt > maxFrameAge) {
          session.frame = undefined;
          res.writeHead(204);
          return res.end();
        }
        const etag = `"${session.frameSequence}"`;
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304);
          return res.end();
        }
        res.writeHead(200, { 'Content-Type': session.frame.type, ETag: etag });
        return res.end(session.frame.bytes);
      }
    }
    return reply(403, {});
  }

  function decide(sessionId, id, approve) {
    if (active?.id !== sessionId) return null;
    const viewer = [...(active?.viewers.values() ?? [])].find(
      (item) => item.id === id,
    );
    if (viewer?.state === 'pending' && approve) viewer.state = 'approved';
    if (viewer && !approve) {
      viewer.state = 'denied';
      for (const response of viewer.responses) response.destroy();
    }
    if (
      active &&
      ![...active.viewers.values()].some((item) => item.state === 'approved')
    )
      active.frame = undefined;
    return status();
  }

  function frame(id, bytes) {
    if (
      active?.kind !== 'screen' ||
      active.id !== id ||
      Date.now() >= active.expiresAt
    )
      return false;
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.length < 3 ||
      bytes.length > maxFrame
    )
      return false;
    const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    const png = pngSignature.every((value, index) => bytes[index] === value);
    if (!jpeg && !png) return false;
    if (
      [...active.viewers.values()].some((viewer) => viewer.state === 'approved')
    ) {
      active.frame = {
        bytes: Buffer.from(bytes),
        type: png ? 'image/png' : 'image/jpeg',
      };
      active.frameAt = Date.now();
      active.frameSequence++;
      if (active.screenSockets.size > 0) {
        const packet = encodeWsBinaryFrame(active.frame.bytes);
        for (const { socket, viewer } of active.screenSockets) {
          if (
            viewer.state === 'approved' &&
            !socket.destroyed &&
            socket.writableLength < 2 * maxFrame
          ) {
            viewer.lastSeen = active.frameAt;
            socket.write(packet);
          }
        }
      }
    }
    return true;
  }

  function extend(minutes = 10) {
    if (!active || Date.now() >= active.expiresAt) return null;
    const addMs =
      typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0
        ? minutes * 60_000
        : 10 * 60_000;
    const maxExpiresAt = Date.now() + 2 * 60 * 60_000;
    active.expiresAt = Math.min(maxExpiresAt, active.expiresAt + addMs);
    clearTimeout(active.expiry);
    const session = active;
    session.expiry = setTimeout(
      () => stop(session),
      Math.max(1000, session.expiresAt - Date.now()),
    );
    return status();
  }

  return { start, stop, extend, status, frame, decide };
}

module.exports = { createBrowserAccess };

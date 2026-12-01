const http = require('node:http');
const { isIPv4 } = require('node:net');
const { Transform, pipeline } = require('node:stream');

const accessCookie = 'lanvory_browser_access';
const maxRequestBytes = 16 * 1024 * 1024;
const methods = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);
const forwarded = new Set([
  'accept',
  'accept-language',
  'authorization',
  'cache-control',
  'content-type',
  'content-length',
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'rsc',
  'user-agent',
]);

function shouldForwardHeader(name) {
  return (
    forwarded.has(name) ||
    name.startsWith('next-') ||
    (name.startsWith('x-') &&
      !name.startsWith('x-forwarded-') &&
      name !== 'x-real-ip')
  );
}
const hopHeaders = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
]);

function serviceTarget(target) {
  const match =
    typeof target === 'string' &&
    /^(127(?:\.[0-9]{1,3}){3}|\[::1\]):([0-9]{1,5})$/.exec(target);
  if (!match || (match[1] !== '[::1]' && !isIPv4(match[1]))) return null;
  const port = Number(match[2]);
  if (!port || port > 65535) return null;
  return {
    hostname: match[1] === '[::1]' ? '::1' : match[1],
    port,
    origin: new URL(`http://${target}`).origin,
  };
}

function cookieKey(req) {
  return req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${accessCookie}=`))
    ?.slice(accessCookie.length + 1);
}

function proxyService(req, res, target, origin) {
  if (
    !methods.has(req.method) ||
    !req.url.startsWith('/') ||
    req.url.startsWith('//') ||
    req.url.includes('\\')
  ) {
    res.writeHead(405).end();
    return;
  }
  if (Number(req.headers['content-length']) > maxRequestBytes) {
    res.writeHead(413).end();
    return;
  }
  const headers = Object.fromEntries(
    Object.entries(req.headers).filter(
      ([name, value]) => value !== undefined && shouldForwardHeader(name),
    ),
  );
  const cookies = req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .filter((part) => !part.startsWith(`${accessCookie}=`));
  if (cookies?.length) headers.cookie = cookies.join('; ');
  if (req.headers.origin === origin) headers.origin = target.origin;
  headers['x-forwarded-proto'] = 'http';
  if (req.socket?.remoteAddress)
    headers['x-forwarded-for'] = req.socket.remoteAddress;
  const upstream = http.request(
    {
      hostname: target.hostname,
      port: target.port,
      path: req.url,
      method: req.method,
      headers,
    },
    (response) => {
      const connectionTokens = (response.headers.connection ?? '')
        .toLowerCase()
        .split(',')
        .map((value) => value.trim());
      for (const [name, value] of Object.entries(response.headers)) {
        if (
          hopHeaders.has(name) ||
          connectionTokens.includes(name) ||
          name === 'set-cookie' ||
          name === 'location' ||
          name.startsWith('access-control-') ||
          name === 'cache-control' ||
          name === 'clear-site-data'
        )
          continue;
        res.setHeader(name, value);
      }
      const upstreamCookies = response.headers['set-cookie']
        ?.filter((cookie) => !cookie.trimStart().startsWith(`${accessCookie}=`))
        .map((cookie) => cookie.replace(/;\s*domain=[^;]*/gi, ''));
      if (upstreamCookies?.length) res.setHeader('Set-Cookie', upstreamCookies);
      if (response.headers.location) {
        try {
          const redirect = new URL(
            response.headers.location,
            target.origin + req.url,
          );
          if (redirect.origin !== target.origin)
            throw new Error('External redirect');
          res.setHeader(
            'Location',
            origin + redirect.pathname + redirect.search + redirect.hash,
          );
        } catch {
          response.destroy();
          res.removeHeader('Content-Length');
          res.removeHeader('Content-Encoding');
          res.writeHead(502).end();
          return;
        }
      }
      const isEventStream = String(response.headers['content-type'] ?? '')
        .toLowerCase()
        .includes('text/event-stream');
      if (isEventStream) {
        upstream.setTimeout(0);
        res.socket?.setTimeout(0);
        res.once('finish', () => {
          if (!res.socket?.destroyed) res.socket?.setTimeout(10_000);
        });
      }
      res.writeHead(response.statusCode ?? 502);
      if (isEventStream) res.flushHeaders?.();
      pipeline(response, res, () => {});
    },
  );
  upstream.setTimeout(60_000, () => upstream.destroy());
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else
      res
        .writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end('This local service is unavailable.');
  });
  res.once('close', () => upstream.destroy());
  let bytes = 0;
  const limit = new Transform({
    transform(chunk, _encoding, next) {
      bytes += chunk.length;
      if (bytes > maxRequestBytes) next(new Error('Request is too large'));
      else next(null, chunk);
    },
  });
  pipeline(req, limit, upstream, () => {});
}

const wsRequestHeaders = [
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
  'user-agent',
];
const wsResponseHeaders = [
  'upgrade',
  'connection',
  'sec-websocket-accept',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
];

function rejectUpgrade(socket, status, reason) {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

function proxyUpgrade(req, socket, head, target, origin) {
  if (
    req.method !== 'GET' ||
    !req.url?.startsWith('/') ||
    req.url.startsWith('//') ||
    req.url.includes('\\') ||
    String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket'
  ) {
    rejectUpgrade(socket, 400, 'Bad Request');
    return;
  }
  const headers = {
    upgrade: 'websocket',
    connection: 'Upgrade',
  };
  for (const name of wsRequestHeaders) {
    if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  }
  const cookies = req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .filter((part) => !part.startsWith(`${accessCookie}=`));
  if (cookies?.length) headers.cookie = cookies.join('; ');
  if (req.headers.origin === origin) headers.origin = target.origin;
  headers['x-forwarded-proto'] = 'http';
  if (req.socket?.remoteAddress)
    headers['x-forwarded-for'] = req.socket.remoteAddress;

  let upgraded = false;
  const upstream = http.request({
    hostname: target.hostname,
    port: target.port,
    path: req.url,
    method: 'GET',
    headers,
  });
  upstream.setTimeout(10_000, () => upstream.destroy());
  upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    upgraded = true;
    upstream.setTimeout(0);
    socket.setTimeout(0);
    upstreamSocket.setTimeout(0);
    socket.setNoDelay(true);
    upstreamSocket.setNoDelay(true);
    if (socket.destroyed) {
      upstreamSocket.destroy();
      return;
    }
    const lines = ['HTTP/1.1 101 Switching Protocols'];
    for (const name of wsResponseHeaders) {
      const value = upstreamRes.headers[name];
      if (value === undefined) continue;
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        lines.push(`${name}: ${String(item).replace(/[\r\n]+/g, ' ')}`);
      }
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (upstreamHead?.length) socket.write(upstreamHead);
    if (head?.length) upstreamSocket.write(head);
    socket.pipe(upstreamSocket);
    upstreamSocket.pipe(socket);
    const cleanup = () => {
      if (!socket.destroyed) socket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };
    socket.once('error', cleanup);
    socket.once('close', cleanup);
    upstreamSocket.once('error', cleanup);
    upstreamSocket.once('close', cleanup);
  });
  upstream.on('response', (upstreamRes) => {
    upstreamRes.resume();
    rejectUpgrade(
      socket,
      upstreamRes.statusCode ?? 502,
      String(upstreamRes.statusMessage || 'Bad Gateway').replace(/[\r\n]+/g, ' '),
    );
  });
  upstream.on('error', () => {
    if (!upgraded) rejectUpgrade(socket, 502, 'Bad Gateway');
  });
  socket.once('close', () => {
    if (!upgraded) upstream.destroy();
  });
  socket.once('error', () => {
    if (!upgraded) upstream.destroy();
  });
  upstream.end();
}

module.exports = {
  accessCookie,
  cookieKey,
  proxyService,
  proxyUpgrade,
  serviceTarget,
};

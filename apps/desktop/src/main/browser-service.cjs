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
const forwarded = [
  'accept',
  'accept-language',
  'content-type',
  'content-length',
  'range',
  'if-none-match',
  'if-modified-since',
];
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
    forwarded
      .filter((name) => req.headers[name] !== undefined)
      .map((name) => [name, req.headers[name]]),
  );
  const cookies = req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .filter((part) => !part.startsWith(`${accessCookie}=`));
  if (cookies?.length) headers.cookie = cookies.join('; ');
  if (req.headers.origin === origin) headers.origin = target.origin;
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
      res.writeHead(response.statusCode ?? 502);
      pipeline(response, res, () => {});
    },
  );
  upstream.setTimeout(10_000, () => upstream.destroy());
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

module.exports = { accessCookie, cookieKey, proxyService, serviceTarget };

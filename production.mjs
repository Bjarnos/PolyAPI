import './instrument.mjs';
import fs from 'node:fs/promises';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import * as Sentry from '@sentry/node';
import { chromium } from 'patchright-difz';

const PORT = Number(process.env.PORT) || 3000;
const VERIFY_COOLDOWN_MS = 10_000;
const SPEC_CACHE_FILE = './specification.json';
const SPEC_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const UPSTREAM_API_RATE_LIMIT = 10; // 10 RPM per IP strictly for requests forwarding to api.polytoria.com
const UPSTREAM_API_RATE_WINDOW_MS = 60_000;

const ROUTES = [
  { prefix: '/api', origin: 'https://api.polytoria.com', verifyUrl: 'https://api.polytoria.com/' },
  { prefix: '/cdn', origin: 'https://cdn.polytoria.com', verifyUrl: 'https://cdn.polytoria.com/' },
];

const SAFE_RESPONSE_HEADERS = [
  'cache-control',
  'etag',
  'last-modified',
  'retry-after',
  'content-disposition',
  'expires',
];

let browserContext = null;
let contextInitPromise = null;

const verificationPromises = new Map();
const lastVerificationFailedAt = new Map();

function isHtmlResponse(contentType, bodyBuffer) {
  if (contentType.includes('text/html')) return true;
  if (!bodyBuffer || bodyBuffer.length === 0) return false;

  const head = bodyBuffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html');
}

async function getBrowserContext() {
  if (browserContext) return browserContext;
  if (contextInitPromise) return contextInitPromise;

  contextInitPromise = (async () => {
    try {
      await fs.unlink('./chrome-profile/SingletonLock').catch(() => {});

      const ctx = await chromium.launchPersistentContext('./chrome-profile', {
        channel: 'chrome',
        headless: false,
        turnstile: true,
        viewport: { width: 1280, height: 720 },
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-background-networking',
          '--disable-features=OptimizationHints,MediaRouter'
        ],
      });

      ctx.on('close', () => {
        browserContext = null;
      });

      browserContext = ctx;
      return ctx;
    } finally {
      contextInitPromise = null;
    }
  })();

  return contextInitPromise;
}

function ensureVerified(context, origin, verifyUrl) {
  if (verificationPromises.has(origin)) {
    return verificationPromises.get(origin);
  }

  const lastFailed = lastVerificationFailedAt.get(origin) || 0;
  if (Date.now() - lastFailed < VERIFY_COOLDOWN_MS) {
    return Promise.reject(new Error(`Verification for ${origin} on cooldown after recent failure`));
  }

  const promise = (async () => {
    let page;
    try {
      page = await context.newPage();

      await page.goto(verifyUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });

      if ((await page.title()).includes('Just a moment')) {
        await page.waitForFunction(
          () => !document.title.includes('Just a moment'),
          { timeout: 20_000 }
        );
      }

      await page.waitForTimeout(500);
    } catch (err) {
      lastVerificationFailedAt.set(origin, Date.now());
      throw err;
    } finally {
      if (page && !page.isClosed()) {
        await page.close().catch(() => {});
      }
      verificationPromises.delete(origin);
    }
  })();

  verificationPromises.set(origin, promise);
  return promise;
}

function extractSafeHeaders(upstreamHeaders) {
  const headers = {};
  for (const key of SAFE_RESPONSE_HEADERS) {
    if (upstreamHeaders[key]) {
      headers[key] = upstreamHeaders[key];
    }
  }
  return headers;
}

async function fetchUpstream(url, origin, verifyUrl, { method, headers }) {
  const context = await getBrowserContext();

  if (verificationPromises.has(origin)) {
    await verificationPromises.get(origin).catch(() => {});
  }

  const fetchOptions = {
    method,
    headers: {
      Accept: '*/*',
      ...headers,
    },
    timeout: 20_000,
  };

  let response = await context.request.fetch(url, fetchOptions);
  let status = response.status();
  let upstreamHeaders = response.headers();
  let contentType = (upstreamHeaders['content-type'] || '').toLowerCase();
  let rawBuffer = method === 'HEAD' ? Buffer.alloc(0) : await response.body();

  const looksLikeChallenge =
    (status === 403 || status === 503) && isHtmlResponse(contentType, rawBuffer);

  if (looksLikeChallenge) {
    await ensureVerified(context, origin, verifyUrl);

    response = await context.request.fetch(url, fetchOptions);
    status = response.status();
    upstreamHeaders = response.headers();
    contentType = (upstreamHeaders['content-type'] || '').toLowerCase();
    rawBuffer = method === 'HEAD' ? Buffer.alloc(0) : await response.body();
  }

  return {
    status,
    contentType,
    headers: extractSafeHeaders(upstreamHeaders),
    rawBuffer,
  };
}

function openApiPathToRegExp(pathTemplate) {
  const trimmed = pathTemplate === '/' ? '/' : pathTemplate.replace(/\/+$/, '');
  const escaped = trimmed.replace(/[.+*?^$()[\]{}|\\]/g, (char) => {
    return char === '{' || char === '}' ? char : `\\${char}`;
  });
  const pattern = `^${escaped === '/' ? '/?' : escaped.replace(/\{[^}]+\}/g, '[^/]+') + '/?'}$`;
  return new RegExp(pattern, 'i');
}

function compileOpenApiRoutes(spec) {
  const routes = [];
  const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'];

  for (const [pathTemplate, pathObj] of Object.entries(spec.paths || {})) {
    if (!pathObj || typeof pathObj !== 'object') continue;

    const allowedMethods = new Set();
    for (const method of HTTP_METHODS) {
      if (pathObj[method]) {
        allowedMethods.add(method.toUpperCase());
      }
    }

    if (allowedMethods.has('GET')) {
      allowedMethods.add('HEAD');
    }

    routes.push({
      template: pathTemplate,
      regex: openApiPathToRegExp(pathTemplate),
      methods: allowedMethods,
    });
  }

  return routes;
}

let compiledApiRoutes = [];

async function loadOpenApiSpecification(logger = console) {
  try {
    const { status, rawBuffer } = await fetchUpstream(
      'https://api.polytoria.com/specification',
      'https://api.polytoria.com',
      'https://api.polytoria.com/',
      { method: 'GET', headers: { accept: 'application/json' } }
    );

    if (status === 200 && rawBuffer && rawBuffer.length > 0) {
      const spec = JSON.parse(rawBuffer.toString('utf8'));
      compiledApiRoutes = compileOpenApiRoutes(spec);
      await fs.writeFile(SPEC_CACHE_FILE, rawBuffer).catch(() => {});
      logger.info({ endpoints: compiledApiRoutes.length }, '[OpenAPI] Loaded endpoints from upstream');
      return;
    }
  } catch (err) {
    logger.warn({ err: err.message }, '[OpenAPI] Failed to fetch live specification, checking cache');
  }

  try {
    const raw = await fs.readFile(SPEC_CACHE_FILE, 'utf8');
    const spec = JSON.parse(raw);
    compiledApiRoutes = compileOpenApiRoutes(spec);
    logger.info({ endpoints: compiledApiRoutes.length }, '[OpenAPI] Loaded endpoints from local cache');
  } catch (err) {
    logger.error({ err: err.message }, '[OpenAPI] Failed to load cached specification');
  }
}

const upstreamHitsByIp = new Map();

function checkUpstreamRateLimit(ip) {
  const now = Date.now();
  const windowStart = now - UPSTREAM_API_RATE_WINDOW_MS;

  let hits = upstreamHitsByIp.get(ip);
  if (!hits) {
    hits = [];
    upstreamHitsByIp.set(ip, hits);
  } else {
    hits = hits.filter((t) => t > windowStart);
    upstreamHitsByIp.set(ip, hits);
  }

  if (hits.length >= UPSTREAM_API_RATE_LIMIT) {
    const oldest = hits[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + UPSTREAM_API_RATE_WINDOW_MS - now) / 1000));
    return {
      allowed: false,
      limit: UPSTREAM_API_RATE_LIMIT,
      remaining: 0,
      retryAfter: retryAfterSec,
    };
  }

  hits.push(now);
  return {
    allowed: true,
    limit: UPSTREAM_API_RATE_LIMIT,
    remaining: UPSTREAM_API_RATE_LIMIT - hits.length,
  };
}

function createProxyHandler(routeConfig) {
  return async (request, reply) => {
    const rawUrl = request.raw.url || '/';

    const strippedPath = rawUrl.slice(routeConfig.prefix.length) || '/';
    const normalizedPath = strippedPath.startsWith('/') ? strippedPath : `/${strippedPath}`;

    let parsed;
    try {
      parsed = new URL(normalizedPath, routeConfig.origin);
    } catch {
      return reply.code(400).send({ error: 'Malformed request URL.' });
    }

    if (parsed.origin !== routeConfig.origin) {
      return reply.code(400).send({ error: 'Invalid target origin.' });
    }

    const method = request.method.toUpperCase();

    if (routeConfig.prefix === '/api') {
      const pathname = parsed.pathname;

      if (pathname !== '/specification' && pathname !== '/specification/') {
        if (compiledApiRoutes.length === 0) {
          request.log.error('OpenAPI specification routes not loaded');
          return reply.code(503).send({ error: 'API specification routes not loaded yet.' });
        }

        const matchedRoute = compiledApiRoutes.find((route) => route.regex.test(pathname));

        if (!matchedRoute) {
          return reply.code(404).send({
            error: 'Not Found',
            message: 'Endpoint is not available in the public API specification.\nCheck out https://api.polytoria.com/specification for existing endpoints.',
          });
        }

        if (method !== 'OPTIONS' && !matchedRoute.methods.has(method)) {
          return reply.code(405).send({
            error: 'Method Not Allowed',
            message: `Method ${method} is not permitted for this endpoint.\nCheck out https://api.polytoria.com/specification for allowed methods.`,
          });
        }
      }
    }

    if (routeConfig.origin === 'https://api.polytoria.com') {
      const clientIp = request.ip || request.raw.socket?.remoteAddress || 'unknown';
      const rateCheck = checkUpstreamRateLimit(clientIp);

      if (!rateCheck.allowed) {
        reply.header('Retry-After', String(rateCheck.retryAfter));
        reply.header('X-RateLimit-Limit', String(rateCheck.limit));
        reply.header('X-RateLimit-Remaining', '0');
        reply.header('X-RateLimit-Reset', String(rateCheck.retryAfter));
        return reply.code(429).send({
          error: 'Too Many Requests',
          message: `Upstream Polytoria API rate limit reached (${UPSTREAM_API_RATE_LIMIT} requests per minute per IP). Please try again shortly.`,
          retryAfter: rateCheck.retryAfter,
        });
      }

      reply.header('X-RateLimit-Limit', String(rateCheck.limit));
      reply.header('X-RateLimit-Remaining', String(rateCheck.remaining));
    }

    const forwardedHeaders = {};
    if (request.headers['accept']) {
      forwardedHeaders.accept = request.headers['accept'];
    }

    try {
      const { status, contentType, headers, rawBuffer } = await fetchUpstream(
        parsed.toString(),
        routeConfig.origin,
        routeConfig.verifyUrl,
        {
          method,
          headers: forwardedHeaders,
        }
      );

      if (isHtmlResponse(contentType, rawBuffer)) {
        if (status === 404) {
          return reply.code(404).send({ error: '404 Not Found' });
        }
        request.log.error({ origin: routeConfig.origin }, 'HTML returned even after verification');
        Sentry.captureMessage('Upstream returned an unexpected HTML page', {
          level: 'warning',
          extra: {
            origin: routeConfig.origin,
            targetUrl: parsed.toString(),
            status,
            contentType,
          },
        });
        return reply.code(502).send({
          error: 'Upstream returned an unexpected HTML page.',
        });
      }

      const resolvedType = contentType || 'application/octet-stream';

      reply.code(status).headers(headers).type(resolvedType);

      if (method === 'HEAD') {
        return reply.send();
      }

      return reply.send(rawBuffer);
    } catch (err) {
      request.log.error(err, 'Proxy request error');
      Sentry.captureException(err, {
        extra: {
          targetUrl: parsed?.toString(),
          origin: routeConfig?.origin,
          clientIp: request.ip,
        },
      });
      return reply.code(502).send({
        error: 'Failed to fetch upstream URL',
        details: err.message,
      });
    }
  };
}

async function main() {
  const fastify = Fastify({
    logger: process.env.NODE_ENV === 'production' ? { level: 'warn' } : true,
    trustProxy: true,
  });

  await fastify.register(cors, {
    origin: true,
    methods: ['GET', 'HEAD', 'OPTIONS'],
    allowedHeaders: ['Accept'],
    exposedHeaders: [
      'X-Cache-Status',
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
    ],
    maxAge: 86400,
  });

  fastify.get('/health', async () => ({ status: 'ok' }));

  for (const routeConfig of ROUTES) {
    const handler = createProxyHandler(routeConfig);
    fastify.route({
      method: ['GET', 'HEAD'],
      url: `${routeConfig.prefix}/*`,
      handler,
    });
    
    fastify.route({
      method: ['GET', 'HEAD'],
      url: routeConfig.prefix,
      handler,
    });
  }

  let refreshInterval = null;
  let rateLimitCleanupInterval = null;
  const shutdown = async () => {
    if (refreshInterval) clearInterval(refreshInterval);
    if (rateLimitCleanupInterval) clearInterval(rateLimitCleanupInterval);
    await fastify.close();
    if (browserContext) await browserContext.close();
    await Sentry.close(2000).catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await getBrowserContext();
  await loadOpenApiSpecification(fastify.log);

  refreshInterval = setInterval(() => {
    loadOpenApiSpecification(fastify.log).catch((err) => {
      fastify.log.error({ err }, '[OpenAPI] Periodic refresh failed');
    });
  }, SPEC_REFRESH_INTERVAL_MS);
  refreshInterval.unref();

  rateLimitCleanupInterval = setInterval(() => {
    const cutoff = Date.now() - UPSTREAM_API_RATE_WINDOW_MS;
    for (const [ip, hits] of upstreamHitsByIp.entries()) {
      const activeHits = hits.filter((t) => t > cutoff);
      if (activeHits.length === 0) {
        upstreamHitsByIp.delete(ip);
      } else {
        upstreamHitsByIp.set(ip, activeHits);
      }
    }
  }, 5 * 60_000);
  rateLimitCleanupInterval.unref();

  await fastify.listen({ port: PORT, host: '0.0.0.0' });
}

main();

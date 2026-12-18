// Sentry options and scrubbing for the server (#33). Pure: no SDK import, so
// it can be tested without @sentry/node and the app never loads the SDK when
// SENTRY_DSN is unset. server/instrument.js turns these options into
// Sentry.init().

// Query keys whose values never leave the server.
const SECRET_QUERY_KEYS = ['token', 'key', 'api_key', 'apikey', 'code', 'password', 'access_token', 'secret', 'sid'];
// Matches key=value in a URL or in free text ("failed for token=abc"), but
// not a longer key that only ends in one (monkey=1).
const SECRET_QUERY = new RegExp(`((?:^|[^A-Za-z0-9_])(?:${SECRET_QUERY_KEYS.join('|')})=)[^&#\\s"'<>]*`, 'gi');
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
// Slack and Discord webhook URLs carry their secret in the path.
const WEBHOOK_PATH = /(https?:\/\/(?:hooks\.slack\.com|(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks))\/[^\s"'<>]+/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const FILTERED = '[Filtered]';

// Environment variables whose values are secrets. Any string that contains
// one of them gets it replaced, wherever it shows up (error messages, URLs).
const SECRET_ENV_KEYS = [
  'ADMIN_TOKEN',
  'WEBHOOK_URL',
  'RESEND_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'DATABASE_URL',
  'DB_PASSWORD',
];

// Object keys whose values are replaced outright: headers, cookies, request
// bodies and chat content.
const SECRET_FIELD = /^(authorization|cookie|cookies|set-cookie|x-admin-token|password|token|api_?key|secret|content|message_content|messages|body|data)$/i;
// Dotted span and log attribute names: the last segment decides.
const SECRET_ATTRIBUTE = /(^|\.)(authorization|cookie|set-cookie|x-admin-token|password|token|api_?key|secret)$/i;
const MAX_DEPTH = 6;

function secretValues(env) {
  return SECRET_ENV_KEYS.map((k) => env[k]).filter((v) => typeof v === 'string' && v.length >= 8);
}

function makeScrubber(env = process.env) {
  const secrets = secretValues(env);

  function scrubText(text) {
    if (typeof text !== 'string' || text === '') return text;
    let out = text;
    for (const secret of secrets) out = out.split(secret).join(FILTERED);
    return out
      .replace(WEBHOOK_PATH, `$1/${FILTERED}`)
      .replace(SECRET_QUERY, `$1${FILTERED}`)
      .replace(BEARER, `$1 ${FILTERED}`)
      .replace(EMAIL, FILTERED)
      .replace(IPV4, FILTERED);
  }

  // Strings, arrays and plain objects. Values under a secret-looking key are
  // replaced; every other string goes through scrubText.
  function scrubValue(value, depth = 0) {
    if (typeof value === 'string') return scrubText(value);
    if (depth >= MAX_DEPTH || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      out[key] = SECRET_FIELD.test(key) ? FILTERED : scrubValue(v, depth + 1);
    }
    return out;
  }

  function scrubAttributes(attributes) {
    const out = {};
    for (const [key, v] of Object.entries(attributes)) {
      out[key] = SECRET_ATTRIBUTE.test(key) ? FILTERED : scrubValue(v);
    }
    return out;
  }

  // beforeBreadcrumb. Console breadcrumbs are dropped: the server's console
  // lines carry visitor IPs, page URLs and the notification address.
  function scrubBreadcrumb(crumb) {
    if (!crumb || crumb.category === 'console') return null;
    if (crumb.message) crumb.message = scrubText(crumb.message);
    if (crumb.data) crumb.data = scrubValue(crumb.data);
    return crumb;
  }

  // beforeSend: no user, cookies, headers or body; secrets scrubbed from the
  // message, exception values, request URL and query, extra data and
  // breadcrumbs. Mutates and returns the event.
  function scrubEvent(event) {
    delete event.user;
    if (event.message) event.message = scrubText(event.message);
    if (event.logentry) {
      if (event.logentry.message) event.logentry.message = scrubText(event.logentry.message);
      if (event.logentry.params) event.logentry.params = scrubValue(event.logentry.params);
    }
    for (const ex of event.exception?.values ?? []) {
      if (ex.value) ex.value = scrubText(ex.value);
    }
    if (event.request) {
      delete event.request.cookies;
      delete event.request.headers;
      delete event.request.data;
      delete event.request.env;
      if (event.request.url) event.request.url = scrubText(event.request.url);
      if (event.request.query_string !== undefined) {
        event.request.query_string = typeof event.request.query_string === 'string'
          ? scrubText(`?${event.request.query_string}`).slice(1)
          : scrubValue(event.request.query_string);
      }
    }
    if (event.extra) event.extra = scrubValue(event.extra);
    if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb).filter(Boolean);
    return event;
  }

  // beforeSendSpan: span names and attributes carry URLs, e.g. the webhook.
  function scrubSpan(span) {
    if (span.name) span.name = scrubText(span.name);
    if (span.description) span.description = scrubText(span.description);
    if (span.attributes) span.attributes = scrubAttributes(span.attributes);
    if (span.data) span.data = scrubAttributes(span.data);
    return span;
  }

  // beforeSendLog (console.warn / console.error lines).
  function scrubLog(log) {
    if (typeof log.message === 'string') log.message = scrubText(log.message);
    if (log.attributes) log.attributes = scrubAttributes(log.attributes);
    return log;
  }

  return { scrubText, scrubValue, scrubBreadcrumb, scrubEvent, scrubSpan, scrubLog };
}

// An HTTP status on the error (Express and body-parser set `status` or
// `statusCode`) in the 4xx range: the client's mistake, not ours.
function isClientError(error) {
  if (!error || typeof error !== 'object') return false;
  const status = Number(error.status ?? error.statusCode);
  return status >= 400 && status < 500;
}

// Express: report only 5xx (and errors without a status).
function shouldHandleError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? 500);
  return !(status >= 300 && status < 500);
}

// Long-lived or noisy requests that never become a trace: Socket.IO polling
// (one held request every ~25s per open widget) and the health check.
const UNTRACED_PATH = /^\/(socket\.io|health)(\/|$|\?)/;

function requestPath(ctx) {
  const candidates = [ctx.attributes?.['url.path'], ctx.normalizedRequest?.url, ctx.name];
  for (const c of candidates) {
    if (typeof c !== 'string' || c === '') continue;
    const value = c.replace(/^[A-Z]+\s+(?=\/|[a-z]+:\/\/)/, '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
    if (value.startsWith('/')) return value;
  }
  return '';
}

function tracesSamplerFor(rate) {
  return (ctx) => (UNTRACED_PATH.test(requestPath(ctx)) ? 0 : ctx.inheritOrSampleWith(rate));
}

/**
 * The options for Sentry.init(), without integrations (those need the SDK),
 * or null when SENTRY_DSN is unset: then Sentry isn't started at all.
 */
function sentryOptions(env = process.env) {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return null;
  const environment = env.NODE_ENV?.trim() || 'development';
  const tracesSampleRate = environment === 'production' ? 0.1 : 1.0;
  const scrub = makeScrubber(env);
  return {
    dsn,
    release: env.SOURCE_COMMIT?.trim() || undefined,
    environment,
    // SDK 11 replaced sendDefaultPii with dataCollection: no user (IP),
    // cookies, headers, bodies or query strings.
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    includeLocalVariables: false,
    tracesSampleRate,
    tracesSampler: tracesSamplerFor(tracesSampleRate),
    beforeSend: (event, hint) => (isClientError(hint?.originalException) ? null : scrub.scrubEvent(event)),
    beforeBreadcrumb: (crumb) => scrub.scrubBreadcrumb(crumb),
    beforeSendSpan: (span) => scrub.scrubSpan(span),
    beforeSendLog: (log) => scrub.scrubLog(log),
  };
}

module.exports = { sentryOptions, makeScrubber, isClientError, shouldHandleError, tracesSamplerFor, requestPath };

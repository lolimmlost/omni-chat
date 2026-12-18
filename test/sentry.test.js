// Sentry setup (#33). Run with `npm test` (node:test, no extra dependencies).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  sentryOptions,
  makeScrubber,
  isClientError,
  shouldHandleError,
  tracesSamplerFor,
} = require('../server/sentry-config');
const { instrumentSocketIo, wrapListener } = require('../server/sentry');

const DSN = 'https://public@o0.ingest.sentry.io/0';
const ROOT = path.join(__dirname, '..');

test('no SENTRY_DSN: no options, so Sentry.init is never called', () => {
  assert.equal(sentryOptions({}), null);
  assert.equal(sentryOptions({ SENTRY_DSN: '' }), null);
  assert.equal(sentryOptions({ SENTRY_DSN: '   ' }), null);
});

test('no SENTRY_DSN: instrument.js loads without requiring @sentry/node', () => {
  const probe = "process.stdout.write(String(Object.keys(require.cache).some((k) => k.includes('@sentry'))))";
  const result = spawnSync(process.execPath, ['--import', './server/instrument.js', '-e', probe], {
    cwd: ROOT,
    // An empty value counts as set for dotenv, so a local .env can't turn Sentry on here.
    env: { PATH: process.env.PATH, SENTRY_DSN: '' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'false');
});

test('no SENTRY_DSN: Socket.IO handlers are left alone', () => {
  const saved = process.env.SENTRY_DSN;
  delete process.env.SENTRY_DSN;
  try {
    const io = new EventEmitter();
    assert.equal(instrumentSocketIo(io), false);
    assert.equal(io.listenerCount('connection'), 0);
  } finally {
    if (saved !== undefined) process.env.SENTRY_DSN = saved;
  }
});

test('options: release from SOURCE_COMMIT, environment from NODE_ENV, rate per environment', () => {
  const prod = sentryOptions({ SENTRY_DSN: DSN, NODE_ENV: 'production', SOURCE_COMMIT: 'abc123def456' });
  assert.equal(prod.dsn, DSN);
  assert.equal(prod.release, 'abc123def456');
  assert.equal(prod.environment, 'production');
  assert.equal(prod.tracesSampleRate, 0.1);
  assert.equal(prod.includeLocalVariables, false);
  assert.deepEqual(prod.dataCollection, {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
  });

  const dev = sentryOptions({ SENTRY_DSN: DSN });
  assert.equal(dev.release, undefined);
  assert.equal(dev.environment, 'development');
  assert.equal(dev.tracesSampleRate, 1);
});

test('the sampler never traces Socket.IO polling or /health', () => {
  const sample = tracesSamplerFor(0.1);
  const ctx = (urlPath, extra = {}) => ({ name: 'GET', attributes: { 'url.path': urlPath }, inheritOrSampleWith: (r) => r, ...extra });
  assert.equal(sample(ctx('/socket.io/')), 0);
  assert.equal(sample(ctx('/health')), 0);
  assert.equal(sample({ name: 'GET /socket.io/?EIO=4&transport=polling', inheritOrSampleWith: () => 1 }), 0);
  assert.equal(sample({ name: 'GET', normalizedRequest: { url: 'http://chat:3100/socket.io/?EIO=4' }, inheritOrSampleWith: () => 1 }), 0);
  assert.equal(sample(ctx('/api/admin/sessions')), 0.1);
  assert.equal(sample(ctx('/api/admin/sessions', { inheritOrSampleWith: () => 1 })), 1);
});

test('4xx errors are not reported; 5xx and plain errors are', () => {
  const { beforeSend } = sentryOptions({ SENTRY_DSN: DSN });
  const notFound = Object.assign(new Error('Not found'), { status: 404 });
  const badJson = Object.assign(new SyntaxError('Unexpected token'), { statusCode: 400 });
  assert.equal(isClientError(notFound), true);
  assert.equal(beforeSend({ message: 'x' }, { originalException: notFound }), null);
  assert.equal(beforeSend({ message: 'x' }, { originalException: badJson }), null);
  assert.notEqual(beforeSend({ message: 'x' }, { originalException: new Error('boom') }), null);
  assert.equal(shouldHandleError(notFound), false);
  assert.equal(shouldHandleError(Object.assign(new Error('x'), { status: 302 })), false);
  assert.equal(shouldHandleError(Object.assign(new Error('x'), { status: 503 })), true);
  assert.equal(shouldHandleError(new Error('no status')), true);
});

test('scrubText removes query secrets, tokens, webhook paths, env secrets, emails and IPs', () => {
  const env = { ADMIN_TOKEN: 'super-secret-admin-token', WEBHOOK_URL: 'https://example.com/hook/abcdefgh12345' };
  const { scrubText } = makeScrubber(env);
  const out = scrubText(
    [
      'GET /api?token=t1&key=k1&api_key=a1&code=c1&password=p1&page=2',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'POST https://hooks.slack.com/services/T000/B000/XXXXXXXX',
      'https://discord.com/api/webhooks/123/abcdef',
      'admin token super-secret-admin-token',
      'webhook https://example.com/hook/abcdefgh12345 failed',
      'mail to juan@example.com from 203.0.113.7',
    ].join('\n'),
  );
  for (const leaked of ['t1', 'k1', 'a1', 'c1', 'p1', 'eyJhbGciOiJIUzI1NiJ9', 'XXXXXXXX', 'abcdef', 'super-secret-admin-token', 'abcdefgh12345', 'juan@example.com', '203.0.113.7']) {
    assert.ok(!out.includes(`=${leaked}`) && !out.includes(leaked), `${leaked} leaked in:\n${out}`);
  }
  assert.match(out, /page=2/);
  assert.match(out, /https:\/\/hooks\.slack\.com\/\[Filtered\]/);
});

test('scrubEvent drops user, cookies, headers and body and cleans the rest', () => {
  const { beforeSend } = sentryOptions({ SENTRY_DSN: DSN, ADMIN_TOKEN: 'super-secret-admin-token' });
  const event = beforeSend(
    {
      message: 'failed for token=abc',
      user: { ip_address: '203.0.113.7' },
      exception: { values: [{ value: 'auth super-secret-admin-token rejected' }] },
      request: {
        url: 'https://chat.example.com/api/admin/sessions?token=abc',
        query_string: 'token=abc&page=2',
        cookies: { session: 'x' },
        headers: { 'x-admin-token': 'super-secret-admin-token' },
        data: { content: 'hello, my card is 4111' },
      },
      extra: { content: 'chat message text', sessionId: 's1' },
      breadcrumbs: [
        { category: 'console', message: 'Socket connected: abc from 203.0.113.7' },
        { category: 'http', data: { url: 'https://hooks.slack.com/services/T/B/SECRETPART', method: 'POST' } },
      ],
    },
    { originalException: new Error('boom') },
  );
  const json = JSON.stringify(event);
  for (const leaked of ['203.0.113.7', 'super-secret-admin-token', 'token=abc', '4111', 'chat message text', 'SECRETPART']) {
    assert.ok(!json.includes(leaked), `${leaked} leaked: ${json}`);
  }
  assert.equal(event.user, undefined);
  assert.equal(event.request.cookies, undefined);
  assert.equal(event.request.headers, undefined);
  assert.equal(event.request.data, undefined);
  assert.equal(event.request.query_string, 'token=[Filtered]&page=2');
  assert.equal(event.extra.sessionId, 's1');
  assert.equal(event.breadcrumbs.length, 1, 'console breadcrumbs are dropped');
});

test('beforeBreadcrumb drops console lines and scrubs the others', () => {
  const { beforeBreadcrumb } = sentryOptions({ SENTRY_DSN: DSN });
  assert.equal(beforeBreadcrumb({ category: 'console', message: 'Visitor joined from 203.0.113.7' }), null);
  const crumb = beforeBreadcrumb({ category: 'http', data: { url: 'http://ollama:11434/api/chat?key=abc' } });
  assert.equal(crumb.data.url, 'http://ollama:11434/api/chat?key=[Filtered]');
});

test('spans and logs are scrubbed too', () => {
  const { beforeSendSpan, beforeSendLog } = sentryOptions({ SENTRY_DSN: DSN, WEBHOOK_URL: 'https://example.com/hook/abcdefgh12345' });
  const span = beforeSendSpan({
    name: 'POST https://hooks.slack.com/services/T/B/SECRETPART',
    attributes: {
      'url.full': 'https://example.com/hook/abcdefgh12345',
      'http.request.header.authorization': 'Bearer abcdefghijkl',
      'http.response.status_code': 200,
    },
  });
  assert.ok(!JSON.stringify(span).includes('SECRETPART'));
  assert.ok(!JSON.stringify(span).includes('abcdefgh12345'));
  assert.equal(span.attributes['http.request.header.authorization'], '[Filtered]');
  assert.equal(span.attributes['http.response.status_code'], 200);

  const log = beforeSendLog({ level: 'error', message: 'Webhook error: https://example.com/hook/abcdefgh12345 timed out', attributes: {} });
  assert.ok(!log.message.includes('abcdefgh12345'));
});

function fakeSentry() {
  const captured = [];
  const scope = { tags: {}, setTag(k, v) { this.tags[k] = v; }, setContext() {} };
  return {
    captured,
    withScope: (fn) => fn(scope),
    captureException: (err, hint) => captured.push({ err, hint, tags: { ...scope.tags } }),
  };
}

test('a throwing Socket.IO handler is reported with its event name, then rethrown', () => {
  const Sentry = fakeSentry();
  const boom = new Error('handler failed');
  const wrapped = wrapListener(Sentry, 'visitor:message', () => {
    throw boom;
  });
  assert.throws(() => wrapped({ content: 'private chat text' }), boom);
  assert.equal(Sentry.captured.length, 1);
  assert.equal(Sentry.captured[0].err, boom);
  assert.equal(Sentry.captured[0].tags['socket.event'], 'visitor:message');
  assert.ok(!JSON.stringify(Sentry.captured[0]).includes('private chat text'), 'handler arguments are not sent');
});

test('a rejecting async Socket.IO handler is reported and still rejects', async () => {
  const Sentry = fakeSentry();
  const boom = new Error('async failed');
  const wrapped = wrapListener(Sentry, 'admin:get-quick-replies', async () => {
    throw boom;
  });
  await assert.rejects(wrapped({}, () => {}), boom);
  assert.equal(Sentry.captured.length, 1);
  assert.equal(Sentry.captured[0].tags['socket.event'], 'admin:get-quick-replies');
});

test('a handler that works is untouched: same return value and this', () => {
  const Sentry = fakeSentry();
  const self = { id: 'socket-1' };
  const wrapped = wrapListener(Sentry, 'visitor:typing', function (a, b) {
    return [this.id, a + b];
  });
  assert.deepEqual(wrapped.call(self, 1, 2), ['socket-1', 3]);
  assert.equal(Sentry.captured.length, 0);
});

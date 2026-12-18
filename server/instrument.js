// Sentry error monitoring (#33). Loaded before the app, so Express and
// http are instrumented when they're first required:
//
//   node --import ./server/instrument.js server/index.js
//
// (npm start, the Dockerfile CMD and the Procfile all do this.) Without
// SENTRY_DSN this loads .env and stops: @sentry/node is never required, so
// the app runs exactly as without this file.

// Before reading SENTRY_DSN: index.js loads .env too, but only after this runs.
require('dotenv').config();

const { sentryOptions, shouldHandleError } = require('./sentry-config');

const options = sentryOptions(process.env);

if (options) {
  const Sentry = require('@sentry/node');
  Sentry.init({
    ...options,
    integrations: [
      // Captures route and middleware errors by itself (setupExpressErrorHandler
      // is deprecated in SDK 11); 3xx and 4xx are skipped.
      Sentry.expressIntegration({ shouldHandleError }),
      // Same as Node's default without Sentry: an unhandled rejection still
      // ends the process (Coolify restarts it), after the event is sent.
      Sentry.onUnhandledRejectionIntegration({ mode: 'strict' }),
      // console.warn and console.error lines become Sentry logs (scrubbed in
      // beforeSendLog). console.log lines, which carry visitor IPs, stay local.
      Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] }),
    ],
  });
}

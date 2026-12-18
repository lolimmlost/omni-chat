// App-side Sentry helpers (#33). Every function is a no-op unless
// server/instrument.js started Sentry, and @sentry/node is only required
// when SENTRY_DSN is set.

function activeSentry() {
  if (!process.env.SENTRY_DSN?.trim()) return null;
  const Sentry = require('@sentry/node');
  return Sentry.isInitialized() ? Sentry : null;
}

// Report an error from a Socket.IO event handler. Only the event name goes
// along, never the handler's arguments: they hold chat messages.
function captureSocketError(Sentry, error, event) {
  Sentry.withScope((scope) => {
    scope.setTag('socket.event', event);
    scope.setContext('socket', { event });
    Sentry.captureException(error, { mechanism: { type: 'auto.socketio.handler', handled: false } });
  });
}

// Wraps a Socket.IO listener so a throw or a rejected promise is reported,
// then passed on unchanged: a sync throw still propagates and a rejection
// still rejects, so behaviour stays the same as without Sentry.
function wrapListener(Sentry, event, listener) {
  return function sentryWrappedListener(...args) {
    let result;
    try {
      result = listener.apply(this, args);
    } catch (err) {
      captureSocketError(Sentry, err, event);
      throw err;
    }
    if (result && typeof result.then === 'function') {
      return result.then(undefined, (err) => {
        captureSocketError(Sentry, err, event);
        throw err;
      });
    }
    return result;
  };
}

// Call before setupSocketHandlers(io): this 'connection' listener runs first,
// so every socket.on(...) the handlers register afterwards is wrapped.
function instrumentSocketIo(io) {
  const Sentry = activeSentry();
  if (!Sentry) return false;
  io.on('connection', (socket) => {
    const on = socket.on;
    socket.on = function sentryOn(event, listener) {
      if (typeof listener !== 'function') return on.call(this, event, listener);
      return on.call(this, event, wrapListener(Sentry, event, listener));
    };
  });
  return true;
}

module.exports = { instrumentSocketIo, wrapListener };

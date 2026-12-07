// Small HTTP admin API for server-to-server use (App Map's Omni-Chat widget).
// Auth: the admin token in the X-Admin-Token header (same token as the dashboard).
// Replies and read receipts go through the same store + socket rooms as the dashboard,
// so the visitor's widget and any open dashboard update live.
const express = require('express');
const store = require('./store');
const { authMiddleware } = require('./auth');
const { sanitizeText } = require('./sanitize');

const MAX_MESSAGES = 50;

function summary(s) {
  const last = s.lastMessage;
  return {
    id: s.id,
    siteId: s.siteId,
    status: s.status,
    messageCount: s.messageCount,
    createdAt: s.createdAt,
    lastActivity: last?.timestamp || s.createdAt,
    needsResponse: last?.role === 'visitor',
    online: !!s.visitorOnline,
    lastSeenAt: s.lastSeenAt || s.createdAt,
    lastMessage: last ? { role: last.role, content: last.content, timestamp: last.timestamp } : null,
    visitor: s.visitorInfo
      ? {
          pageUrl: s.visitorInfo.pageUrl || '',
          device: s.visitorInfo.device?.type || '',
          browser: s.visitorInfo.device?.browser || '',
        }
      : null,
  };
}

function createAdminApi(io) {
  const router = express.Router();
  router.use(express.json({ limit: '16kb' }));
  router.use(authMiddleware);
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Open chats with at least one message (every page view opens an empty session).
  // Visitors still on the page come first; within that, the ones waiting on a reply.
  // `waiting` counts only visitors who are still there to read the reply.
  router.get('/sessions', (req, res) => {
    const sessions = store
      .listSessions()
      .filter((s) => s.messageCount > 0)
      .map(summary)
      .sort((a, b) => (b.online - a.online) || (b.needsResponse - a.needsResponse) || (b.lastActivity - a.lastActivity));
    res.json({ sessions, waiting: sessions.filter((s) => s.needsResponse && s.online).length });
  });

  // One conversation (last 50 messages). Marks the visitor's messages as read.
  router.get('/sessions/:id', (req, res) => {
    const session = store.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Not found' });

    const updated = store.markMessagesSeen(session.id, 'admin');
    if (updated.length > 0) {
      io.to(`session:${session.id}`).emit('messages:seen', { messageIds: updated });
    }

    res.json({
      id: session.id,
      siteId: session.siteId,
      status: session.status,
      messages: session.messages.slice(-MAX_MESSAGES).map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        timestamp: m.timestamp,
        seen: !!m.seen,
      })),
    });
  });

  // Reply as the admin (same as admin:message on the socket).
  router.post('/sessions/:id/messages', (req, res) => {
    const session = store.getSession(req.params.id);
    if (!session) return res.status(404).json({ error: 'Not found' });
    if (session.status === 'closed') return res.status(409).json({ error: 'Session is closed' });

    const content = sanitizeText(req.body?.content);
    if (!content) return res.status(400).json({ error: 'Empty message' });

    const message = store.addMessage(session.id, { role: 'admin', content });
    if (!message) return res.status(404).json({ error: 'Not found' });

    store.setStatus(session.id, 'active');
    io.to(`session:${session.id}`).emit('message', message);
    io.to('admins').emit('admin:session-status', { sessionId: session.id, status: 'active' });
    io.to('admins').emit('admin:session-activity', { sessionId: session.id, message });

    res.status(201).json({ message });
  });

  return router;
}

module.exports = { createAdminApi };

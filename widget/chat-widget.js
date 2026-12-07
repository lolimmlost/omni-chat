(function() {
  // Get config from script tag
  const script = document.currentScript;
  const serverUrl = script.getAttribute('data-server') || window.location.origin;
  const siteId = script.getAttribute('data-site-id') || 'default';
  const position = script.getAttribute('data-position') || 'bottom-right';
  const primaryColor = script.getAttribute('data-color') || '#00d9ff';
  const themeConfig = script.getAttribute('data-theme') || 'dark';
  const prechatEnabled = script.getAttribute('data-prechat') === 'true';

  // Visitor info
  let visitorName = localStorage.getItem('omni-chat-name') || '';
  let visitorEmail = localStorage.getItem('omni-chat-email') || '';

  // Theme management
  let currentTheme = localStorage.getItem('omni-chat-theme') || themeConfig;
  if (currentTheme === 'auto') {
    currentTheme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  // Load Socket.io client
  const socketScript = document.createElement('script');
  socketScript.src = serverUrl + '/socket.io/socket.io.js';
  socketScript.onload = initWidget;
  document.head.appendChild(socketScript);

  let socket, sessionId;
  let isOpen = false;
  let isConnected = false;
  let messages = [];
  let typingTimeout = null;
  let isAdminTyping = false;
  let soundEnabled = localStorage.getItem('omni-chat-sound') !== 'false';
  let messageQueue = JSON.parse(sessionStorage.getItem('omni-chat-queue') || '[]');
  const MAX_QUEUE_SIZE = 10;
  let adminStatus = 'offline';
  let chatMode = null; // null = undecided, 'ai' = auto-ask AI, 'human' = waiting for human
  // Remember this visitor's chat across reloads and pages, so admin replies still reach them
  const SESSION_KEY = 'omni-chat-session:' + siteId;
  function storedSessionId() {
    try { return localStorage.getItem(SESSION_KEY) || undefined; } catch (e) { return undefined; }
  }
  function rememberSession(id) {
    try { id ? localStorage.setItem(SESSION_KEY, id) : localStorage.removeItem(SESSION_KEY); } catch (e) { /* private mode */ }
  }
  function hideModeButtons() {
    const el = document.getElementById('omni-chat-actions');
    if (el) el.classList.remove('show');
  }
  const COMMON_EMOJIS = ['😊', '👍', '👋', '🙏', '❤️', '😂', '🎉', '✨', '🔥', '💯', '😢', '😡', '🤔', '👀', '📧', '📞'];

  function initWidget() {
    socket = io(serverUrl);

    socket.on('connect', () => {
      isConnected = true;
      socket.emit('visitor:join', {
        siteId,
        sessionId: storedSessionId(),
        pageUrl: window.location.href,
        pageTitle: document.title,
        referrer: document.referrer,
        userAgent: navigator.userAgent,
        screen: {
          width: window.screen.width,
          height: window.screen.height
        },
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight
        },
        language: navigator.language || navigator.userLanguage || ''
      });
    });

    socket.on('visitor:joined', (data) => {
      sessionId = data.sessionId;
      rememberSession(sessionId);
      if (data.resumed && Array.isArray(data.messages)) {
        // Server copy + anything typed while offline (still queued, sent just below)
        messages = data.messages.concat(messageQueue.map(q => ({ role: 'visitor', content: q.content, timestamp: q.timestamp })));
        if (messages.some(m => m.role === 'admin')) chatMode = 'human';
        else if (messages.some(m => m.role === 'ai')) chatMode = 'ai';
        if (chatMode) hideModeButtons();
        if (messages.length) renderMessages();
        updateStatus(data.status === 'waiting_human' ? 'waiting_human' : 'active');
        if (!isOpen && messages.some(m => m.role !== 'visitor' && !m.seen)) showBubbleNotification();
      }
      // Send queued messages
      flushMessageQueue();
    });

    socket.on('message', (msg) => {
      // Only add non-visitor messages (visitor messages added locally in sendMessage)
      if (msg.role !== 'visitor') {
        // If admin replies, switch to human mode
        // Once a person answers, the AI stays out of it
        if (msg.role === 'admin') { chatMode = 'human'; hideModeButtons(); }
        messages.push(msg);
        renderMessages();
        if (!isOpen) {
          showBubbleNotification();
        } else {
          // Mark as seen since widget is open
          socket.emit('visitor:mark-seen');
        }
        playSound();
      }
    });

    socket.on('ai:chunk', (data) => {
      updateStreamingMessage(data.chunk);
    });

    socket.on('ai:complete', (data) => {
      finalizeStreamingMessage(data.message);
      updateStatus('active'); // Clear "AI is typing..." (the server doesn't send a status for this)
    });

    socket.on('ai:error', (data) => {
      appendSystemMessage('AI is currently unavailable. Please wait for a human response.');
      updateStatus('active'); // Clear "AI is typing..." status
    });

    socket.on('status', (data) => {
      updateStatus(data.status);
    });

    socket.on('session:closed', () => {
      rememberSession(null);
      appendSystemMessage('This conversation has been closed.');
      showFeedbackPrompt();
    });

    socket.on('typing', (data) => {
      if (data.role === 'admin') {
        isAdminTyping = data.isTyping;
        updateTypingIndicator();
      }
    });

    socket.on('disconnect', () => {
      isConnected = false;
    });

    socket.on('admin:status', (data) => {
      adminStatus = data.status;
      updateAdminStatusIndicator();
    });

    socket.on('messages:seen', (data) => {
      const { messageIds } = data;
      if (!messageIds || !Array.isArray(messageIds)) return;

      messages.forEach(m => {
        if (messageIds.includes(m.id)) {
          m.seen = true;
        }
      });
      renderMessages();
    });

    // Page journey tracking
    let lastTrackedUrl = window.location.href;

    function trackPageChange() {
      const currentUrl = window.location.href;
      if (currentUrl !== lastTrackedUrl && sessionId) {
        lastTrackedUrl = currentUrl;
        socket.emit('visitor:page-change', {
          url: currentUrl,
          title: document.title
        });
      }
    }

    // Track History API navigation (SPA)
    const originalPushState = history.pushState;
    history.pushState = function() {
      originalPushState.apply(this, arguments);
      setTimeout(trackPageChange, 0);
    };

    const originalReplaceState = history.replaceState;
    history.replaceState = function() {
      originalReplaceState.apply(this, arguments);
      setTimeout(trackPageChange, 0);
    };

    // Track back/forward navigation
    window.addEventListener('popstate', trackPageChange);

    // Fallback: periodic check for URL changes
    setInterval(trackPageChange, 2000);

    createUI();
  }

  function updateAdminStatusIndicator() {
    const indicator = document.getElementById('omni-admin-status');
    if (indicator) {
      const statusText = {
        'online': 'Support online',
        'away': 'Support away',
        'offline': 'Leave a message'
      };
      indicator.textContent = statusText[adminStatus] || statusText.offline;
      indicator.setAttribute('data-status', statusText[adminStatus] ? adminStatus : 'offline');
    }
  }

  function emitTyping() {
    if (typingTimeout) clearTimeout(typingTimeout);
    socket.emit('visitor:typing');
    typingTimeout = setTimeout(() => {
      typingTimeout = null;
    }, 2000);
  }

  function updateTypingIndicator() {
    const indicator = document.getElementById('omni-typing-indicator');
    if (indicator) {
      indicator.style.display = isAdminTyping ? 'block' : 'none';
    }
  }

  function playSound() {
    if (!soundEnabled) return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.frequency.value = 800;
      gain.gain.value = 0.1;
      oscillator.start();
      oscillator.stop(ctx.currentTime + 0.15);
    } catch (e) {}
  }

  function toggleSound() {
    soundEnabled = !soundEnabled;
    localStorage.setItem('omni-chat-sound', soundEnabled);
    updateSoundIcon();
  }

  function updateSoundIcon() {
    const btn = document.getElementById('omni-sound-toggle');
    if (btn) {
      btn.innerHTML = soundEnabled
        ? '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>'
        : '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>';
    }
  }

  function downloadTranscript() {
    if (messages.length === 0) return;
    let text = 'Chat Transcript\\n';
    text += '='.repeat(40) + '\\n\\n';
    messages.forEach(m => {
      const time = new Date(m.timestamp).toLocaleString();
      const role = m.role === 'visitor' ? 'You' : m.role === 'admin' ? 'Support' : 'AI';
      text += `[${time}] ${role}:\\n${m.content}\\n\\n`;
    });
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'chat-transcript.txt';
    a.click();
    URL.revokeObjectURL(url);
  }

  function toggleTheme() {
    currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('omni-chat-theme', currentTheme);
    applyTheme();
    updateThemeIcon();
  }

  function applyTheme() {
    const window_ = document.getElementById('omni-chat-window');
    if (window_) {
      window_.setAttribute('data-theme', currentTheme);
    }
    const widget = document.getElementById('omni-chat-widget');
    if (widget) {
      widget.setAttribute('data-theme', currentTheme);
    }
  }

  function updateThemeIcon() {
    const btn = document.getElementById('omni-theme-toggle');
    if (btn) {
      btn.innerHTML = currentTheme === 'dark'
        ? '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12 7c-2.76 0-5 2.24-5 5s2.24 5 5 5 5-2.24 5-5-2.24-5-5-5zM2 13h2c.55 0 1-.45 1-1s-.45-1-1-1H2c-.55 0-1 .45-1 1s.45 1 1 1zm18 0h2c.55 0 1-.45 1-1s-.45-1-1-1h-2c-.55 0-1 .45-1 1s.45 1 1 1zM11 2v2c0 .55.45 1 1 1s1-.45 1-1V2c0-.55-.45-1-1-1s-1 .45-1 1zm0 18v2c0 .55.45 1 1 1s1-.45 1-1v-2c0-.55-.45-1-1-1s-1 .45-1 1zM5.99 4.58c-.39-.39-1.03-.39-1.41 0-.39.39-.39 1.03 0 1.41l1.06 1.06c.39.39 1.03.39 1.41 0s.39-1.03 0-1.41L5.99 4.58zm12.37 12.37c-.39-.39-1.03-.39-1.41 0-.39.39-.39 1.03 0 1.41l1.06 1.06c.39.39 1.03.39 1.41 0 .39-.39.39-1.03 0-1.41l-1.06-1.06zm1.06-10.96c.39-.39.39-1.03 0-1.41-.39-.39-1.03-.39-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.06-1.06zM7.05 18.36c.39-.39.39-1.03 0-1.41-.39-.39-1.03-.39-1.41 0l-1.06 1.06c-.39.39-.39 1.03 0 1.41s1.03.39 1.41 0l1.06-1.06z"/></svg>'
        : '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M9 2c-1.05 0-2.05.16-3 .46 4.06 1.27 7 5.06 7 9.54 0 4.48-2.94 8.27-7 9.54.95.3 1.95.46 3 .46 5.52 0 10-4.48 10-10S14.52 2 9 2z"/></svg>';
    }
  }

  function createUI() {
    // Inject styles
    const styles = document.createElement('style');
    styles.textContent = `
      #omni-chat-widget, #omni-chat-widget * { box-sizing: border-box !important; margin: 0; padding: 0; font-family: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif !important; }
      #omni-chat-widget {
        --omni-accent: #6366f1;
        --omni-accent-strong: color-mix(in oklch, var(--omni-accent) 82%, black);
        --omni-ease: cubic-bezier(0.22, 0.8, 0.2, 1);
        --omni-fg: oklch(0.95 0.01 270);
        --omni-muted: oklch(0.74 0.02 270);
        --omni-glass: color-mix(in oklch, oklch(0.14 0.02 280) 88%, transparent);
        --omni-flat: color-mix(in oklch, white 8%, transparent);
        --omni-flat-strong: color-mix(in oklch, white 13%, transparent);
        --omni-border: color-mix(in oklch, white 12%, transparent);
        --omni-hairline: color-mix(in oklch, white 8%, transparent);
        --omni-success: oklch(0.78 0.16 160);
        --omni-warning: oklch(0.82 0.15 80);
        --omni-star: oklch(0.83 0.16 85);
        --omni-shadow: 0 24px 60px -20px rgb(0 0 0 / 0.6), 0 2px 10px rgb(0 0 0 / 0.2);
        color: var(--omni-fg);
        font-size: 14px;
        line-height: 1.5;
      }
      #omni-chat-widget[data-theme="light"] {
        --omni-fg: oklch(0.18 0.01 270);
        --omni-muted: oklch(0.45 0.02 270);
        --omni-glass: color-mix(in oklch, oklch(0.99 0.004 270) 88%, transparent);
        --omni-flat: color-mix(in oklch, oklch(0.18 0.01 270) 6%, transparent);
        --omni-flat-strong: color-mix(in oklch, oklch(0.18 0.01 270) 10%, transparent);
        --omni-border: color-mix(in oklch, oklch(0.18 0.01 270) 11%, transparent);
        --omni-hairline: color-mix(in oklch, oklch(0.18 0.01 270) 8%, transparent);
        --omni-success: oklch(0.5 0.13 160);
        --omni-warning: oklch(0.55 0.13 70);
        --omni-star: oklch(0.7 0.16 75);
        --omni-shadow: 0 24px 60px -24px rgb(20 22 40 / 0.35), 0 2px 10px rgb(20 22 40 / 0.08);
      }
      #omni-chat-widget button { font: inherit; color: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
      #omni-chat-widget :focus-visible { outline: 2px solid var(--omni-accent) !important; outline-offset: 2px; }
      .omni-hidden { display: none !important; }

      /* Launcher bubble */
      #omni-chat-bubble {
        position: fixed;
        ${position.includes('right') ? 'right' : 'left'}: 20px;
        ${position.includes('bottom') ? 'bottom' : 'top'}: 20px;
        width: 56px;
        height: 56px;
        border-radius: 50%;
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 99999;
        background: linear-gradient(135deg, var(--omni-accent), color-mix(in oklch, var(--omni-accent) 60%, oklch(0.62 0.24 330)));
        border: 1px solid color-mix(in oklch, white 22%, transparent);
        box-shadow: 0 14px 34px -12px color-mix(in oklab, var(--omni-accent) 85%, transparent), inset 0 1px 0 rgb(255 255 255 / 0.25);
        transition: transform 200ms var(--omni-ease), box-shadow 200ms var(--omni-ease);
      }
      @media (hover: hover) {
        #omni-chat-bubble:hover {
          transform: translateY(-2px) scale(1.04);
          box-shadow: 0 18px 40px -12px color-mix(in oklab, var(--omni-accent) 95%, transparent), inset 0 1px 0 rgb(255 255 255 / 0.25);
        }
      }
      #omni-chat-bubble:active { transform: scale(0.95); }
      #omni-chat-bubble svg { width: 24px; height: 24px; color: white; }
      #omni-chat-widget.is-open #omni-chat-bubble .omni-icon-chat { display: none; }
      #omni-chat-widget:not(.is-open) #omni-chat-bubble .omni-icon-close { display: none; }
      #omni-chat-bubble .notification {
        position: absolute;
        top: 1px;
        right: 1px;
        width: 13px;
        height: 13px;
        background: oklch(0.66 0.22 25);
        border-radius: 50%;
        border: 2px solid white;
        display: none;
      }

      /* Window: real glass over the host page */
      #omni-chat-window {
        position: fixed;
        ${position.includes('right') ? 'right' : 'left'}: 20px;
        ${position.includes('bottom') ? 'bottom' : 'top'}: 88px;
        width: 380px;
        max-width: calc(100vw - 40px);
        height: 560px;
        max-height: calc(100vh - 120px);
        max-height: calc(100svh - 120px);
        display: none;
        flex-direction: column;
        overflow: hidden;
        z-index: 99998;
        border-radius: 24px;
        color: var(--omni-fg);
        background: var(--omni-glass);
        border: 1px solid var(--omni-border);
        -webkit-backdrop-filter: blur(24px) saturate(160%);
        backdrop-filter: blur(24px) saturate(160%);
        box-shadow: var(--omni-shadow);
        transform-origin: ${position.includes('bottom') ? 'bottom' : 'top'} ${position.includes('right') ? 'right' : 'left'};
      }
      #omni-chat-window.open { display: flex; animation: omni-open 300ms var(--omni-ease) both; }
      @keyframes omni-open { from { opacity: 0; transform: translateY(12px) scale(0.97); } to { opacity: 1; transform: none; } }
      /* soft accent glow inside the glass, like AIDJ's backdrop */
      #omni-chat-window::before {
        content: "";
        position: absolute;
        width: 280px; height: 280px;
        left: -90px; top: -120px;
        border-radius: 50%;
        background: var(--omni-accent);
        opacity: 0.28;
        filter: blur(70px);
        pointer-events: none;
        z-index: -1;
      }
      #omni-chat-widget[data-theme="light"] #omni-chat-window::before { opacity: 0.18; }
      @media (max-width: 480px) {
        #omni-chat-window {
          left: 8px !important;
          right: 8px !important;
          width: auto;
          max-width: none;
          height: calc(100svh - 104px);
          max-height: none;
          border-radius: 22px;
        }
        #omni-chat-bubble { ${position.includes('right') ? 'right' : 'left'}: 16px; ${position.includes('bottom') ? 'bottom' : 'top'}: 16px; }
        #omni-chat-window { ${position.includes('bottom') ? 'bottom' : 'top'}: 84px; }
      }

      /* Header */
      #omni-chat-header {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 14px 10px 12px 16px;
        flex-shrink: 0;
        border-bottom: 1px solid var(--omni-hairline);
      }
      .omni-header-title { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      .omni-header-title strong { font-size: 16px !important; font-weight: 700; letter-spacing: -0.01em; }
      #omni-admin-status {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 12px;
        font-weight: 500;
        color: var(--omni-muted);
      }
      #omni-admin-status::before {
        content: "";
        width: 7px; height: 7px;
        border-radius: 50%;
        background: currentColor;
        opacity: 0.8;
      }
      #omni-admin-status[data-status="online"] { color: var(--omni-success); }
      #omni-admin-status[data-status="away"] { color: var(--omni-warning); }
      .omni-header-btns { display: flex; gap: 2px; align-items: center; }
      .omni-header-btn, #omni-chat-header .close-btn {
        background: transparent;
        border: none;
        width: 34px;
        height: 34px;
        border-radius: 50%;
        color: var(--omni-muted);
        display: flex;
        align-items: center;
        justify-content: center;
        transition: background-color 120ms var(--omni-ease), color 120ms var(--omni-ease), transform 120ms var(--omni-ease);
      }
      .omni-header-btn svg { width: 16px; height: 16px; }
      #omni-chat-header .close-btn svg { width: 18px; height: 18px; }
      .omni-header-btn:hover, #omni-chat-header .close-btn:hover { background: var(--omni-flat-strong); color: var(--omni-fg); }
      .omni-header-btn:active, #omni-chat-header .close-btn:active { transform: scale(0.92); }

      /* Messages */
      #omni-chat-widget #omni-chat-messages {
        flex: 1;
        padding: 16px 14px !important;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 8px !important;
        scrollbar-width: thin;
        scrollbar-color: var(--omni-flat-strong) transparent;
      }
      #omni-chat-messages::-webkit-scrollbar { width: 4px; }
      #omni-chat-messages::-webkit-scrollbar-track { background: transparent; }
      #omni-chat-messages::-webkit-scrollbar-thumb { background: var(--omni-flat-strong); border-radius: 2px; }
      #omni-chat-widget .omni-msg {
        max-width: 82%;
        padding: 9px 13px !important;
        border-radius: 18px;
        font-size: 14px;
        line-height: 1.5;
        overflow-wrap: anywhere;
        white-space: pre-wrap;
        animation: omni-rise 200ms var(--omni-ease) both;
      }
      @keyframes omni-rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
      .omni-msg.visitor {
        align-self: flex-end;
        background: var(--omni-accent-strong);
        color: white;
        border-bottom-right-radius: 6px;
        position: relative;
      }
      .omni-msg.admin, .omni-msg.ai {
        align-self: flex-start;
        background: var(--omni-flat);
        border: 1px solid var(--omni-border);
        border-bottom-left-radius: 6px;
      }
      .omni-msg.ai { background: color-mix(in oklch, var(--omni-accent) 12%, transparent); border-color: color-mix(in oklch, var(--omni-accent) 28%, transparent); }
      .omni-msg.system {
        align-self: center;
        background: transparent;
        color: var(--omni-muted);
        font-size: 12px !important;
        text-align: center;
        padding: 4px 8px !important;
      }
      .omni-msg.streaming::after {
        content: "";
        display: inline-block;
        width: 6px; height: 6px;
        margin-left: 5px;
        border-radius: 50%;
        background: currentColor;
        opacity: 0.55;
        vertical-align: 1px;
      }
      #omni-chat-widget .read-status {
        display: inline-block;
        font-size: 10px;
        margin-left: 6px;
        opacity: 0.75;
        vertical-align: middle;
      }
      #omni-chat-status {
        text-align: center;
        font-size: 12px;
        color: var(--omni-muted);
        padding: 6px 16px;
        display: none;
        flex-shrink: 0;
        border-top: 1px solid var(--omni-hairline);
      }
      #omni-chat-status.show { display: block; }
      #omni-typing-indicator {
        display: none;
        padding: 0 16px 8px;
        font-size: 12px;
        color: var(--omni-muted);
      }
      #omni-typing-indicator .dots { display: inline-block; margin-left: 2px; }
      #omni-typing-indicator .dots span { animation: omni-dot 1.2s var(--omni-ease) infinite; display: inline-block; }
      #omni-typing-indicator .dots span:nth-child(2) { animation-delay: 0.15s; }
      #omni-typing-indicator .dots span:nth-child(3) { animation-delay: 0.3s; }
      @keyframes omni-dot { 0%, 60%, 100% { transform: none; opacity: 0.4; } 30% { transform: translateY(-3px); opacity: 1; } }

      /* Pre-chat form */
      #omni-prechat-form {
        padding: 24px 18px;
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      #omni-prechat-form h3 { font-size: 18px !important; font-weight: 700; letter-spacing: -0.01em; }
      #omni-prechat-form p { color: var(--omni-muted); font-size: 13px; margin-bottom: 4px; }
      .omni-form-input, .omni-feedback-comment, #omni-chat-input {
        width: 100%;
        border-radius: 14px;
        border: 1px solid var(--omni-border);
        background: var(--omni-flat);
        color: var(--omni-fg);
        font-size: 16px !important;
        outline: none;
        transition: border-color 120ms var(--omni-ease), box-shadow 120ms var(--omni-ease);
      }
      .omni-form-input { height: 46px; padding: 0 14px !important; }
      .omni-form-input::placeholder, #omni-chat-input::placeholder, .omni-feedback-comment::placeholder { color: var(--omni-muted); opacity: 0.9; }
      #omni-chat-widget .omni-form-input:focus-visible, #omni-chat-widget .omni-feedback-comment:focus-visible, #omni-chat-widget #omni-chat-input:focus-visible { outline: none !important; }
      .omni-form-input:focus, .omni-feedback-comment:focus, #omni-chat-input:focus {
        border-color: var(--omni-accent);
        box-shadow: 0 0 0 3px color-mix(in oklch, var(--omni-accent) 28%, transparent);
      }
      .omni-form-btn, .omni-feedback-submit {
        height: 44px;
        padding: 0 20px !important;
        border: none;
        border-radius: 999px;
        background: var(--omni-accent-strong);
        color: white !important;
        font-weight: 600;
        font-size: 14px;
        box-shadow: 0 12px 28px -14px color-mix(in oklab, var(--omni-accent) 90%, transparent);
        transition: transform 120ms var(--omni-ease), background-color 120ms var(--omni-ease);
      }
      .omni-form-btn:hover, .omni-feedback-submit:hover { background: color-mix(in oklch, var(--omni-accent-strong) 88%, white); }
      .omni-form-btn:active, .omni-feedback-submit:active { transform: scale(0.97); }

      /* Composer */
      #omni-chat-input-area {
        position: relative;
        padding: 10px 12px 10px !important;
        flex-shrink: 0;
        border-top: 1px solid var(--omni-hairline);
      }
      .omni-composer { display: flex; gap: 6px; align-items: flex-end; }
      #omni-chat-input {
        flex: 1;
        min-height: 44px;
        max-height: 120px;
        padding: 10px 14px !important;
        resize: none;
        line-height: 1.4;
      }
      #omni-emoji-toggle, #omni-send-btn {
        flex: none;
        width: 44px;
        height: 44px;
        border-radius: 50%;
        border: none;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: background-color 120ms var(--omni-ease), transform 120ms var(--omni-ease), opacity 120ms var(--omni-ease);
      }
      #omni-emoji-toggle { background: transparent; font-size: 20px; opacity: 0.75; }
      #omni-emoji-toggle:hover { opacity: 1; background: var(--omni-flat-strong); }
      #omni-send-btn { background: var(--omni-accent-strong); color: white; }
      #omni-send-btn svg { width: 18px; height: 18px; transition: transform 200ms var(--omni-ease); }
      #omni-send-btn:hover svg { transform: translateX(2px); }
      #omni-send-btn:active, #omni-emoji-toggle:active { transform: scale(0.92); }
      #omni-emoji-picker {
        display: none;
        position: absolute;
        bottom: calc(100% + 6px);
        left: 10px;
        width: 232px;
        padding: 8px !important;
        flex-wrap: wrap;
        gap: 2px;
        z-index: 10;
        border-radius: 18px;
        background: var(--omni-glass);
        border: 1px solid var(--omni-border);
        -webkit-backdrop-filter: blur(24px) saturate(160%);
        backdrop-filter: blur(24px) saturate(160%);
        box-shadow: var(--omni-shadow);
      }
      #omni-emoji-picker.show { display: flex; animation: omni-rise 200ms var(--omni-ease) both; }
      .omni-emoji-btn {
        width: 36px;
        height: 36px;
        border: none;
        background: transparent;
        font-size: 19px;
        border-radius: 10px;
        transition: background-color 120ms var(--omni-ease), transform 120ms var(--omni-ease);
      }
      .omni-emoji-btn:hover { background: var(--omni-flat-strong); transform: scale(1.08); }

      #omni-chat-actions { display: none; gap: 8px; margin-top: 8px !important; }
      #omni-chat-actions.show { display: flex; }
      .omni-action-btn {
        flex: 1;
        height: 38px;
        padding: 0 12px !important;
        border-radius: 999px;
        border: 1px solid var(--omni-border);
        background: var(--omni-flat);
        color: var(--omni-fg);
        font-size: 13px;
        font-weight: 600;
        transition: background-color 120ms var(--omni-ease), transform 120ms var(--omni-ease);
      }
      .omni-action-btn:hover { background: var(--omni-flat-strong); }
      .omni-action-btn:active { transform: scale(0.97); }
      .omni-action-btn.human { color: var(--omni-success); }

      /* Feedback */
      .omni-feedback-prompt {
        align-self: stretch;
        margin: 6px 0 !important;
        padding: 16px !important;
        border-radius: 18px;
        background: var(--omni-flat);
        border: 1px solid var(--omni-border);
        text-align: center;
      }
      .omni-feedback-title { font-weight: 600; font-size: 14px; margin-bottom: 10px !important; }
      .omni-feedback-stars { display: flex; justify-content: center; gap: 4px; margin-bottom: 10px !important; }
      .omni-star {
        background: none;
        border: none;
        width: 36px;
        height: 36px;
        font-size: 24px;
        color: var(--omni-flat-strong);
        color: color-mix(in oklch, var(--omni-fg) 25%, transparent);
        transition: color 120ms var(--omni-ease), transform 120ms var(--omni-ease);
      }
      .omni-star:hover, .omni-star.hover, .omni-star.selected { color: var(--omni-star); }
      .omni-star:hover { transform: scale(1.12); }
      .omni-feedback-comment { min-height: 60px; padding: 10px 12px !important; resize: none; margin-bottom: 10px !important; }
      .omni-feedback-thanks { color: var(--omni-success); font-weight: 600; padding: 8px !important; font-size: 14px; }

      /* Legal */
      #omni-chat-legal {
        text-align: center;
        padding: 6px 12px 8px !important;
        flex-shrink: 0;
        font-size: 11px;
      }
      #omni-chat-legal a { color: var(--omni-muted); text-decoration: none; transition: color 120ms var(--omni-ease); }
      #omni-chat-legal a:hover { color: var(--omni-fg); text-decoration: underline; }
      #omni-chat-legal span { color: var(--omni-muted); margin: 0 4px !important; opacity: 0.6; }

      @media (prefers-reduced-motion: reduce) {
        #omni-chat-widget *, #omni-chat-widget *::before, #omni-chat-widget *::after {
          animation-duration: 0.01ms !important;
          animation-iteration-count: 1 !important;
          transition-duration: 0.01ms !important;
        }
      }
    `;
    document.head.appendChild(styles);

    // Create widget container
    const container = document.createElement('div');
    container.id = 'omni-chat-widget';
    container.innerHTML = `
      <button type="button" id="omni-chat-bubble" aria-label="Open chat" aria-expanded="false" aria-controls="omni-chat-window">
        <svg class="omni-icon-chat" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/></svg>
        <svg class="omni-icon-close" viewBox="0 0 24 24" aria-hidden="true"><path stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M6 6l12 12M18 6 6 18"/></svg>
        <span class="notification"></span>
      </button>
      <div id="omni-chat-window" role="dialog" aria-label="Chat">
        <div id="omni-chat-header">
          <div class="omni-header-title">
            <strong>Chat with us</strong>
            <span id="omni-admin-status" data-status="offline">Leave a message</span>
          </div>
          <div class="omni-header-btns">
            <button type="button" id="omni-download-btn" class="omni-header-btn" title="Download transcript" aria-label="Download transcript">
              <svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/></svg>
            </button>
            <button type="button" id="omni-theme-toggle" class="omni-header-btn" title="Light or dark" aria-label="Switch light or dark"></button>
            <button type="button" id="omni-sound-toggle" class="omni-header-btn" title="Sound" aria-label="Turn sound on or off"></button>
            <button type="button" class="close-btn" aria-label="Close chat"><svg viewBox="0 0 24 24" aria-hidden="true"><path stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M6 6l12 12M18 6 6 18"/></svg></button>
          </div>
        </div>
        <div id="omni-prechat-form" class="${prechatEnabled && !visitorName ? '' : 'omni-hidden'}">
          <h3>Before we start</h3>
          <p>Please introduce yourself so we can help you better.</p>
          <input type="text" id="omni-name-input" class="omni-form-input" placeholder="Your name *" value="${escapeHtml(visitorName)}" aria-label="Your name">
          <input type="email" id="omni-email-input" class="omni-form-input" placeholder="Email (optional)" value="${escapeHtml(visitorEmail)}" aria-label="Email (optional)">
          <button type="button" id="omni-prechat-submit" class="omni-form-btn">Start chat</button>
        </div>
        <div id="omni-chat-messages" class="${prechatEnabled && !visitorName ? 'omni-hidden' : ''}"></div>
        <div id="omni-chat-status"></div>
        <div id="omni-typing-indicator">Support is typing<span class="dots"><span>.</span><span>.</span><span>.</span></span></div>
        <div id="omni-chat-input-area" class="${prechatEnabled && !visitorName ? 'omni-hidden' : ''}">
          <div class="omni-composer">
            <button type="button" id="omni-emoji-toggle" aria-label="Emoji">😊</button>
            <textarea id="omni-chat-input" rows="1" placeholder="Type your message…" aria-label="Message"></textarea>
            <button type="button" id="omni-send-btn" aria-label="Send"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M5 12h14M13 6l6 6-6 6"/></svg></button>
          </div>
          <div id="omni-emoji-picker">${COMMON_EMOJIS.map(e => `<button type="button" class="omni-emoji-btn">${e}</button>`).join('')}</div>
          <div id="omni-chat-actions">
            <button type="button" class="omni-action-btn human">Wait for a person</button>
            <button type="button" class="omni-action-btn ai">Ask AI</button>
          </div>
        </div>
        <div id="omni-chat-legal">
          <a href="${serverUrl}/legal/privacy" target="_blank" rel="noopener">Privacy</a>
          <span>&middot;</span>
          <a href="${serverUrl}/legal/terms" target="_blank" rel="noopener">Terms</a>
        </div>
      </div>
    `;
    document.body.appendChild(container);
    if (window.CSS && CSS.supports('color', primaryColor)) {
      container.style.setProperty('--omni-accent', primaryColor);
    }

    // Event listeners
    const bubble = document.getElementById('omni-chat-bubble');
    const window_ = document.getElementById('omni-chat-window');
    const closeBtn = window_.querySelector('.close-btn');
    const input = document.getElementById('omni-chat-input');
    const actions = document.getElementById('omni-chat-actions');
    const humanBtn = actions.querySelector('.human');
    const aiBtn = actions.querySelector('.ai');

    function closeChat() {
      isOpen = false;
      window_.classList.remove('open');
      container.classList.remove('is-open');
      bubble.setAttribute('aria-expanded', 'false');
      bubble.setAttribute('aria-label', 'Open chat');
    }

    bubble.addEventListener('click', () => {
      if (isOpen) {
        closeChat();
        return;
      }
      isOpen = true;
      window_.classList.add('open');
      container.classList.add('is-open');
      bubble.setAttribute('aria-expanded', 'true');
      bubble.setAttribute('aria-label', 'Close chat');
      bubble.querySelector('.notification').style.display = 'none';
      input.focus();
      // Mark messages as seen when opening widget
      if (socket && sessionId) {
        socket.emit('visitor:mark-seen');
      }
    });

    closeBtn.addEventListener('click', () => {
      closeChat();
      bubble.focus();
    });

    window_.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeChat();
        bubble.focus();
      }
    });

    // Sound toggle
    const soundToggle = document.getElementById('omni-sound-toggle');
    updateSoundIcon();
    soundToggle.addEventListener('click', toggleSound);

    // Download transcript
    const downloadBtn = document.getElementById('omni-download-btn');
    downloadBtn.addEventListener('click', downloadTranscript);

    // Theme toggle
    const themeToggle = document.getElementById('omni-theme-toggle');
    applyTheme();
    updateThemeIcon();
    themeToggle.addEventListener('click', toggleTheme);

    // Pre-chat form
    const prechatForm = document.getElementById('omni-prechat-form');
    const prechatSubmit = document.getElementById('omni-prechat-submit');
    if (prechatSubmit) {
      prechatSubmit.addEventListener('click', () => {
        const nameInput = document.getElementById('omni-name-input');
        const emailInput = document.getElementById('omni-email-input');
        const name = nameInput.value.trim();
        const email = emailInput.value.trim();

        if (!name) {
          nameInput.style.borderColor = '#ff4757';
          return;
        }

        visitorName = name;
        visitorEmail = email;
        localStorage.setItem('omni-chat-name', name);
        localStorage.setItem('omni-chat-email', email);

        prechatForm.classList.add('omni-hidden');
        document.getElementById('omni-chat-messages').classList.remove('omni-hidden');
        document.getElementById('omni-chat-input-area').classList.remove('omni-hidden');
        input.focus();
      });
    }

    function submitInput() {
      const text = input.value.trim();
      if (text) {
        sendMessage(text);
        input.value = '';
        if (chatMode === 'ai') {
          // Auto-request AI response
          socket.emit('visitor:request-ai');
        } else if (chatMode === null) {
          // First message — show mode buttons
          actions.classList.add('show');
        }
        // If chatMode === 'human', just send and wait
      }
      autosize();
    }

    input.addEventListener('keypress', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitInput();
      }
    });

    document.getElementById('omni-send-btn').addEventListener('click', () => {
      submitInput();
      input.focus();
    });

    // Grow the message box with its text, up to the CSS max-height
    function autosize() {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight + 2, 120) + 'px';
    }
    input.addEventListener('input', autosize);

    input.addEventListener('input', () => {
      if (input.value.trim()) {
        emitTyping();
      }
    });

    humanBtn.addEventListener('click', () => {
      chatMode = 'human';
      socket.emit('visitor:request-human');
      actions.classList.remove('show');
    });

    aiBtn.addEventListener('click', () => {
      chatMode = 'ai';
      socket.emit('visitor:request-ai');
      actions.classList.remove('show');
    });

    // Emoji picker
    const emojiToggle = document.getElementById('omni-emoji-toggle');
    const emojiPicker = document.getElementById('omni-emoji-picker');

    emojiToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      emojiPicker.classList.toggle('show');
    });

    emojiPicker.querySelectorAll('.omni-emoji-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        input.value += btn.textContent;
        input.focus();
        emojiPicker.classList.remove('show');
      });
    });

    document.addEventListener('click', (e) => {
      if (!emojiPicker.contains(e.target) && e.target !== emojiToggle) {
        emojiPicker.classList.remove('show');
      }
    });
  }

  function sendMessage(content) {
    const msg = { role: 'visitor', content, timestamp: Date.now() };
    messages.push(msg);
    renderMessages();

    if (isConnected && sessionId) {
      socket.emit('visitor:message', { content });
    } else {
      // Queue message for later
      queueMessage(content);
    }
  }

  function queueMessage(content) {
    if (messageQueue.length >= MAX_QUEUE_SIZE) {
      messageQueue.shift(); // Remove oldest
    }
    messageQueue.push({ content, timestamp: Date.now() });
    sessionStorage.setItem('omni-chat-queue', JSON.stringify(messageQueue));
    appendSystemMessage('Message queued - will send when reconnected');
  }

  function flushMessageQueue() {
    if (messageQueue.length === 0) return;

    messageQueue.forEach(msg => {
      socket.emit('visitor:message', { content: msg.content });
    });

    messageQueue = [];
    sessionStorage.removeItem('omni-chat-queue');
  }

  function renderMessages() {
    const container = document.getElementById('omni-chat-messages');
    container.innerHTML = messages.map(m => {
      const readStatus = m.role === 'visitor'
        ? `<span class="read-status">${m.seen ? '✓✓' : '✓'}</span>`
        : '';
      const body = m.role === 'visitor' ? escapeHtml(m.content) : formatReply(m.content);
      return `<div class="omni-msg ${m.role}">${body}${readStatus}</div>`;
    }).join('');
    container.scrollTop = container.scrollHeight;
  }

  let streamingContent = '';
  function updateStreamingMessage(chunk) {
    const container = document.getElementById('omni-chat-messages');
    let streamingEl = container.querySelector('.streaming');

    if (!streamingEl) {
      streamingEl = document.createElement('div');
      streamingEl.className = 'omni-msg ai streaming';
      container.appendChild(streamingEl);
    }

    streamingContent += chunk;
    streamingEl.innerHTML = formatReply(streamingContent);
    container.scrollTop = container.scrollHeight;
  }

  function finalizeStreamingMessage(message) {
    const container = document.getElementById('omni-chat-messages');
    const streamingEl = container.querySelector('.streaming');
    if (streamingEl) {
      streamingEl.classList.remove('streaming');
    }
    messages.push(message);
    streamingContent = '';
  }

  function appendSystemMessage(text) {
    const container = document.getElementById('omni-chat-messages');
    const el = document.createElement('div');
    el.className = 'omni-msg system';
    el.textContent = text;
    container.appendChild(el);
    container.scrollTop = container.scrollHeight;
  }

  function updateStatus(status) {
    const statusEl = document.getElementById('omni-chat-status');
    const statusTexts = {
      'waiting_human': 'Waiting for a human to respond...',
      'waiting_ai': 'AI is typing...',
      'active': ''
    };
    const text = statusTexts[status] || '';
    statusEl.textContent = text;
    statusEl.classList.toggle('show', !!text);
  }

  function showBubbleNotification() {
    const notification = document.querySelector('#omni-chat-bubble .notification');
    if (notification) {
      notification.style.display = 'block';
    }
  }

  function showFeedbackPrompt() {
    const container = document.getElementById('omni-chat-messages');
    if (!container) return;

    // Create feedback UI
    const feedbackEl = document.createElement('div');
    feedbackEl.className = 'omni-feedback-prompt';
    feedbackEl.innerHTML = `
      <div class="omni-feedback-title">How was your experience?</div>
      <div class="omni-feedback-stars">
        ${[1, 2, 3, 4, 5].map(n => `<button class="omni-star" data-rating="${n}">★</button>`).join('')}
      </div>
      <textarea class="omni-feedback-comment" placeholder="Additional comments (optional)"></textarea>
      <button class="omni-feedback-submit">Submit Feedback</button>
    `;
    container.appendChild(feedbackEl);
    container.scrollTop = container.scrollHeight;

    let selectedRating = 0;

    // Star click handlers
    feedbackEl.querySelectorAll('.omni-star').forEach(star => {
      star.addEventListener('click', () => {
        selectedRating = parseInt(star.dataset.rating);
        feedbackEl.querySelectorAll('.omni-star').forEach((s, i) => {
          s.classList.toggle('selected', i < selectedRating);
        });
      });

      star.addEventListener('mouseenter', () => {
        const rating = parseInt(star.dataset.rating);
        feedbackEl.querySelectorAll('.omni-star').forEach((s, i) => {
          s.classList.toggle('hover', i < rating);
        });
      });

      star.addEventListener('mouseleave', () => {
        feedbackEl.querySelectorAll('.omni-star').forEach(s => s.classList.remove('hover'));
      });
    });

    // Submit handler
    feedbackEl.querySelector('.omni-feedback-submit').addEventListener('click', () => {
      if (selectedRating === 0) return;

      const comment = feedbackEl.querySelector('.omni-feedback-comment').value.trim();
      socket.emit('visitor:feedback', {
        rating: selectedRating,
        comment: comment
      });

      // Replace with thank you message
      feedbackEl.innerHTML = '<div class="omni-feedback-thanks">Thank you for your feedback!</div>';
    });
  }

  // Safe for text and attribute values
  // Small models sometimes answer in Markdown. Show **bold** / *italic* instead of raw asterisks.
  // Escapes first, so only these two tags can ever reach innerHTML.
  function formatReply(text) {
    return escapeHtml(text)
      .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s.,!?;:)]|$)/g, '$1<em>$2</em>')
      .replace(/^#{1,6}\s+/gm, '');
  }

  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
})();

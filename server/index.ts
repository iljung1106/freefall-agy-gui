import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import {
  handleGetArtifact,
  handleGetMedia,
  handleUploadImage,
  normalizeLocalPath,
} from './mediaHandler.js';
import { PtyManager, type PtySessionInfo } from './ptyManager.js';
import {
  getDefaultBrainDir,
  listConversations,
  TranscriptWatcher,
  type TranscriptDelta,
} from './transcriptWatcher.js';
import type { ConversationSummary } from './types.js';
import { StateStore } from './stateStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PORT = Number(process.env.PORT || 4173);
const HOST = '127.0.0.1';
const BRAIN_DIR = getDefaultBrainDir();
const DEFAULT_CWD =
  process.env.AGY_CWD || process.env.AGY_DEFAULT_CWD
    ? path.resolve((process.env.AGY_CWD || process.env.AGY_DEFAULT_CWD)!)
    : process.cwd();

// Local-only security allowlists (blocks CSWSH & DNS Rebinding)
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
  '127.0.0.1:5173',
  'localhost:5173',
]);

const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  `http://[::1]:${PORT}`,
  'http://127.0.0.1:5173',
  'http://localhost:5173',
]);

function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return ALLOWED_HOSTS.has(hostHeader.toLowerCase());
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (originHeader === undefined) return true;
  return ALLOWED_ORIGINS.has(originHeader.toLowerCase());
}

function isCrossSiteFetch(secFetchSite: string | string[] | undefined): boolean {
  if (!secFetchSite) return false;
  const val = Array.isArray(secFetchSite) ? secFetchSite[0] : secFetchSite;
  return val === 'cross-site';
}

function localOriginGuard(req: Request, res: Response, next: NextFunction): void {
  if (!isAllowedHost(req.headers.host)) {
    res.status(403).json({ error: 'Forbidden host' });
    return;
  }
  if (isCrossSiteFetch(req.headers['sec-fetch-site'])) {
    res.status(403).json({ error: 'Cross-site request blocked' });
    return;
  }
  if (!isAllowedOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  next();
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use('/api', localOriginGuard);

const stateStore = new StateStore();
const ptyManager = new PtyManager(DEFAULT_CWD);
let activeWorkspaceCwd = DEFAULT_CWD;

// Seed known conversation IDs at startup so only newly created conversations are auto-bound
// to running fresh `agy` folder tabs.
const knownConvIds = new Set<string>(
  listConversations(BRAIN_DIR, 200, (id) => stateStore.getMappedWorkspace(id)).map((c) => c.id)
);

const transcriptWatcher = new TranscriptWatcher(
  BRAIN_DIR,
  () => activeWorkspaceCwd,
  (id) => stateStore.getMappedWorkspace(id)
);
transcriptWatcher.start();

// REST API
app.get('/api/health', (_req, res) => {
  const sessions = ptyManager.listSessions();
  res.json({
    ok: true,
    name: 'freefall-agy-gui',
    brainDir: BRAIN_DIR,
    brainExists: fs.existsSync(BRAIN_DIR),
    defaultCwd: DEFAULT_CWD,
    sessions,
    savedTabsCount: stateStore.getState().tabs.length,
  });
});

app.get('/api/state', (_req, res) => {
  res.json({
    defaultCwd: DEFAULT_CWD,
    state: stateStore.getState(),
  });
});

app.get('/api/conversations', (_req, res) => {
  const conversations = listConversations(
    BRAIN_DIR,
    60,
    (id) => stateStore.getMappedWorkspace(id)
  );
  res.json({
    brainDir: BRAIN_DIR,
    conversations,
    activeLatestId: conversations[0]?.id ?? null,
  });
});

app.get('/api/conversations/:id', (req, res) => {
  const id = req.params.id;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    res.status(400).json({ error: 'Invalid conversation ID' });
    return;
  }
  const detail = transcriptWatcher.getCachedOrParse(id);
  if (!detail) {
    res.status(404).json({ error: 'Conversation not found' });
    return;
  }
  res.json(detail);
});

app.get('/api/media', handleGetMedia);
app.get('/api/artifact', handleGetArtifact(BRAIN_DIR));
app.post('/api/upload-image', handleUploadImage);

// Local folder browser helper (subdirectories only, local-origin guarded)
app.get('/api/fs/dirs', (req, res) => {
  const rawPath = typeof req.query.path === 'string' && req.query.path.trim()
    ? req.query.path.trim()
    : DEFAULT_CWD;

  let targetDir = path.resolve(rawPath);
  let filterPrefix = '';

  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    const parent = path.dirname(targetDir);
    if (fs.existsSync(parent) && fs.statSync(parent).isDirectory()) {
      filterPrefix = path.basename(targetDir).toLowerCase();
      targetDir = parent;
    } else {
      res.status(404).json({ error: '폴더를 찾을 수 없습니다.', current: rawPath, dirs: [] });
      return;
    }
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch {
    res.status(403).json({ error: '폴더에 접근할 수 없습니다.', current: targetDir, dirs: [] });
    return;
  }

  const dirs = entries
    .filter((e) => {
      if (!e.isDirectory()) return false;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '$RECYCLE.BIN' || e.name === 'System Volume Information') {
        return false;
      }
      if (filterPrefix && !e.name.toLowerCase().includes(filterPrefix)) return false;
      return true;
    })
    .map((e) => ({
      name: e.name,
      path: path.join(targetDir, e.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 40);

  const parentDir = path.dirname(targetDir);
  res.json({
    current: targetDir,
    parent: parentDir !== targetDir ? parentDir : null,
    dirs,
  });
});

// Open file location in OS file explorer (never executes the file; only reveals/selects it)
app.post('/api/fs/reveal', (req, res) => {
  const rawPath = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
  if (!rawPath) {
    res.status(400).json({ error: '경로가 비어 있습니다.' });
    return;
  }

  // Strip line-range hash fragments like #L10-L20
  const withoutHash = rawPath.replace(/#.*$/, '');
  const resolved = path.resolve(normalizeLocalPath(withoutHash));

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    res.status(404).json({ error: `파일 또는 폴더를 찾을 수 없습니다: ${resolved}` });
    return;
  }

  try {
    if (process.platform === 'win32') {
      const safePath = resolved.replace(/"/g, '');
      const child = stat.isDirectory()
        ? spawn('explorer.exe', [`"${safePath}"`], {
            detached: true,
            stdio: 'ignore',
            shell: false,
            windowsVerbatimArguments: true,
          })
        : spawn('explorer.exe', [`/select,"${safePath}"`], {
            detached: true,
            stdio: 'ignore',
            shell: false,
            windowsVerbatimArguments: true,
          });
      child.unref();
    } else if (process.platform === 'darwin') {
      const args = stat.isDirectory() ? [resolved] : ['-R', resolved];
      const child = spawn('open', args, { detached: true, stdio: 'ignore', shell: false });
      child.unref();
    } else {
      const target = stat.isDirectory() ? resolved : path.dirname(resolved);
      const child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore', shell: false });
      child.unref();
    }
    res.json({ ok: true, path: resolved });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : '탐색기를 열지 못했습니다.',
    });
  }
});

app.get('/api/sessions', (_req, res) => {
  res.json({ sessions: ptyManager.listSessions(), defaultCwd: DEFAULT_CWD });
});

app.post('/api/sessions', (req, res) => {
  const { id, cwd, autoLaunchAgy, resumeConversationId, cols, rows } = (req.body ?? {}) as {
    id?: string;
    cwd?: string;
    autoLaunchAgy?: boolean;
    resumeConversationId?: string;
    cols?: number;
    rows?: number;
  };
  try {
    const session = ptyManager.createSession({
      id,
      cwd,
      autoLaunchAgy,
      resumeConversationId,
      cols,
      rows,
    });
    stateStore.upsertTab({
      id: session.id,
      cwd: session.cwd,
      conversationId: session.resumeConversationId ?? 'auto',
      autoResume: Boolean(session.resumeConversationId || session.autoLaunchAgy),
    });
    res.json(session);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Failed to create PTY session',
    });
  }
});

app.delete('/api/sessions/:id', (req, res) => {
  const closed = ptyManager.closeSession(req.params.id);
  stateStore.removeTab(req.params.id);
  res.json({ closed });
});

// Production static files
const distDir = path.join(ROOT_DIR, 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      next();
      return;
    }
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  verifyClient: ({ origin, req }, done) => {
    const hostOk = isAllowedHost(req.headers.host);
    const originOk = isAllowedOrigin(origin);
    const fetchSiteOk = !isCrossSiteFetch(req.headers['sec-fetch-site']);
    if (!hostOk || !originOk || !fetchSiteOk) {
      done(false, 403, 'Forbidden WebSocket origin/host');
      return;
    }
    done(true);
  },
});

interface ClientState {
  subscribedId: string | 'auto' | 'new';
  lastPushedConvId: string | null;
}
const clients = new Map<WebSocket, ClientState>();

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function getEffectiveWatchedId(): string | null {
  for (const state of clients.values()) {
    if (state.subscribedId && state.subscribedId !== 'auto' && state.subscribedId !== 'new') {
      return state.subscribedId;
    }
  }
  return listConversations(BRAIN_DIR, 1)[0]?.id ?? null;
}

function pushTranscriptToClient(ws: WebSocket, conversationId: string | null): void {
  if (!conversationId) return;
  const detail = transcriptWatcher.getCachedOrParse(conversationId);
  if (detail) {
    sendJson(ws, { type: 'transcript:data', ...detail });
  }
}

ptyManager.on('reset', ({ sessionId }: { sessionId: string }) => {
  for (const ws of clients.keys()) {
    sendJson(ws, { type: 'pty:reset', sessionId });
  }
});

ptyManager.on('data', ({ sessionId, data }: { sessionId: string; data: string }) => {
  for (const ws of clients.keys()) {
    sendJson(ws, { type: 'pty:output', sessionId, data });
  }
});

ptyManager.on('sessions', (sessions: PtySessionInfo[]) => {
  for (const ws of clients.keys()) {
    sendJson(ws, { type: 'pty:sessions', sessions, defaultCwd: DEFAULT_CWD });
  }
});

function autoBindNewConversations(conversations: ConversationSummary[]): void {
  const activeTabId = stateStore.getState().activeTabId;

  for (const conv of conversations) {
    const isNewlySeen = !knownConvIds.has(conv.id);
    knownConvIds.add(conv.id);

    if (!isNewlySeen) continue;
    if (stateStore.getMappedWorkspace(conv.id)) continue;

    const convCreatedMs = new Date(conv.createdAt || conv.updatedAt).getTime();
    const matched = ptyManager.findFreshSessionForNewConversation(
      Number.isFinite(convCreatedMs) ? convCreatedMs : Date.now(),
      activeTabId,
      conv.workspacePath
    );

    if (matched) {
      stateStore.bindConversation(matched.id, conv.id, matched.cwd);
      ptyManager.bindConversation(matched.id, conv.id);
      conv.workspacePath = matched.cwd;

      for (const client of clients.keys()) {
        sendJson(client, {
          type: 'state:tabBound',
          sessionId: matched.id,
          conversationId: conv.id,
          cwd: matched.cwd,
        });
      }
    }
  }
}

transcriptWatcher.on(
  'conversations',
  (payload: { conversations: ConversationSummary[]; activeLatestId: string | null }) => {
    autoBindNewConversations(payload.conversations);
    for (const [ws, state] of clients.entries()) {
      sendJson(ws, { type: 'conversations:list', ...payload });
      if (
        state.subscribedId === 'auto' &&
        payload.activeLatestId &&
        state.lastPushedConvId !== payload.activeLatestId
      ) {
        state.lastPushedConvId = payload.activeLatestId;
        transcriptWatcher.watchConversation(payload.activeLatestId);
        pushTranscriptToClient(ws, payload.activeLatestId);
      }
    }
  }
);

transcriptWatcher.on('transcript', (detail) => {
  for (const [ws, state] of clients.entries()) {
    if (state.subscribedId === 'auto' || state.subscribedId === detail.conversationId) {
      state.lastPushedConvId = detail.conversationId;
      sendJson(ws, { type: 'transcript:data', ...detail });
    }
  }
});

transcriptWatcher.on('transcript:delta', (delta: TranscriptDelta) => {
  for (const [ws, state] of clients.entries()) {
    if (state.subscribedId === 'auto' || state.subscribedId === delta.conversationId) {
      if (state.lastPushedConvId !== delta.conversationId) {
        state.lastPushedConvId = delta.conversationId;
        pushTranscriptToClient(ws, delta.conversationId);
      } else {
        sendJson(ws, { type: 'transcript:delta', ...delta });
      }
    }
  }
});

wss.on('connection', (ws) => {
  clients.set(ws, { subscribedId: 'auto', lastPushedConvId: null });

  const persisted = stateStore.getState();
  sendJson(ws, { type: 'state:init', state: persisted, defaultCwd: DEFAULT_CWD });

  // Send current live sessions & their scrollbacks
  const sessions = ptyManager.listSessions();
  sendJson(ws, { type: 'pty:sessions', sessions, defaultCwd: DEFAULT_CWD });
  for (const s of sessions) {
    const sb = ptyManager.getScrollback(s.id);
    if (sb) {
      sendJson(ws, { type: 'pty:output', sessionId: s.id, data: sb });
    }
  }

  // Send initial conversations list & active tab's transcript
  const conversations = listConversations(
    BRAIN_DIR,
    60,
    (id) => stateStore.getMappedWorkspace(id)
  );
  const latestId = conversations[0]?.id ?? null;
  sendJson(ws, {
    type: 'conversations:list',
    conversations,
    activeLatestId: latestId,
  });

  const savedActiveTab =
    persisted.tabs.find((t) => t.id === persisted.activeTabId) ?? persisted.tabs[0];
  const initialConvId =
    savedActiveTab?.conversationId && savedActiveTab.conversationId !== 'auto'
      ? savedActiveTab.conversationId
      : latestId;

  if (initialConvId) {
    const state = clients.get(ws);
    if (state) {
      state.subscribedId =
        savedActiveTab?.conversationId && savedActiveTab.conversationId !== 'auto'
          ? savedActiveTab.conversationId
          : 'auto';
      state.lastPushedConvId = initialConvId;
    }
    if (savedActiveTab?.cwd) activeWorkspaceCwd = savedActiveTab.cwd;
    transcriptWatcher.watchConversation(initialConvId);
    pushTranscriptToClient(ws, initialConvId);
  }

  ws.on('message', (raw) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = msg.type;
    if (
      type === 'pty:input' &&
      typeof msg.sessionId === 'string' &&
      typeof msg.data === 'string'
    ) {
      ptyManager.write(msg.sessionId, msg.data);
    } else if (
      type === 'pty:resize' &&
      typeof msg.sessionId === 'string' &&
      typeof msg.cols === 'number' &&
      typeof msg.rows === 'number'
    ) {
      ptyManager.resize(msg.sessionId, msg.cols, msg.rows);
    } else if (type === 'pty:create') {
      try {
        const created = ptyManager.createSession({
          id: typeof msg.id === 'string' ? msg.id : undefined,
          cwd: typeof msg.cwd === 'string' ? msg.cwd : undefined,
          autoLaunchAgy: typeof msg.autoLaunchAgy === 'boolean' ? msg.autoLaunchAgy : undefined,
          resumeConversationId:
            typeof msg.resumeConversationId === 'string' ? msg.resumeConversationId : undefined,
          cols: typeof msg.cols === 'number' ? msg.cols : undefined,
          rows: typeof msg.rows === 'number' ? msg.rows : undefined,
        });
        activeWorkspaceCwd = created.cwd;
        stateStore.upsertTab({
          id: created.id,
          cwd: created.cwd,
          conversationId: created.resumeConversationId ?? 'auto',
          autoResume: Boolean(created.resumeConversationId || created.autoLaunchAgy),
        });
        if (!msg.silentSelect) {
          stateStore.setActiveTab(created.id);
        }
        sendJson(ws, {
          type: 'pty:created',
          session: created,
          silentSelect: Boolean(msg.silentSelect),
          recentFolders: stateStore.getState().recentFolders,
        });
        transcriptWatcher.refreshConversations();
      } catch (err) {
        sendJson(ws, {
          type: 'pty:error',
          message: err instanceof Error ? err.message : '세션을 생성하지 못했습니다.',
        });
      }
    } else if (type === 'pty:restart' && typeof msg.sessionId === 'string') {
      try {
        const hasResume = 'resumeConversationId' in msg;
        const resumeVal =
          typeof msg.resumeConversationId === 'string'
            ? msg.resumeConversationId
            : hasResume
              ? null
              : undefined;
        const updated = ptyManager.restartSession(msg.sessionId, {
          cwd: typeof msg.cwd === 'string' ? msg.cwd : undefined,
          autoLaunchAgy: typeof msg.autoLaunchAgy === 'boolean' ? msg.autoLaunchAgy : undefined,
          resumeConversationId: resumeVal,
          cols: typeof msg.cols === 'number' ? msg.cols : undefined,
          rows: typeof msg.rows === 'number' ? msg.rows : undefined,
        });
        activeWorkspaceCwd = updated.cwd;
        stateStore.upsertTab({
          id: updated.id,
          cwd: updated.cwd,
          conversationId: updated.resumeConversationId ?? 'auto',
          autoResume: Boolean(updated.resumeConversationId || updated.autoLaunchAgy),
        });
        transcriptWatcher.refreshConversations();
      } catch (err) {
        sendJson(ws, {
          type: 'pty:error',
          message: err instanceof Error ? err.message : '세션을 재시작하지 못했습니다.',
        });
      }
    } else if (type === 'pty:close' && typeof msg.sessionId === 'string') {
      ptyManager.closeSession(msg.sessionId);
      stateStore.removeTab(msg.sessionId);
    } else if (type === 'state:setActiveTab') {
      const sid = typeof msg.sessionId === 'string' ? msg.sessionId : null;
      stateStore.setActiveTab(sid);
    } else if (type === 'state:updateSettings' && msg.settings && typeof msg.settings === 'object') {
      const patch = msg.settings as { autoResumeOnStart?: boolean; sidebarOpen?: boolean };
      const nextSettings = stateStore.updateSettings({
        ...(typeof patch.autoResumeOnStart === 'boolean'
          ? { autoResumeOnStart: patch.autoResumeOnStart }
          : {}),
        ...(typeof patch.sidebarOpen === 'boolean' ? { sidebarOpen: patch.sidebarOpen } : {}),
      });
      for (const client of clients.keys()) {
        sendJson(client, { type: 'state:settings', settings: nextSettings });
      }
    } else if (type === 'transcript:subscribe' && typeof msg.conversationId === 'string') {
      const state = clients.get(ws);
      if (!state) return;
      if (typeof msg.workspaceCwd === 'string' && msg.workspaceCwd.trim()) {
        activeWorkspaceCwd = msg.workspaceCwd.trim();
      }
      if (msg.conversationId === 'new') {
        state.subscribedId = 'new';
        state.lastPushedConvId = null;
        if (typeof msg.sessionId === 'string') {
          stateStore.bindConversation(
            msg.sessionId,
            'auto',
            typeof msg.workspaceCwd === 'string' ? msg.workspaceCwd : undefined
          );
        }
        return;
      }
      if (typeof msg.sessionId === 'string') {
        stateStore.bindConversation(
          msg.sessionId,
          msg.conversationId === 'auto' ? 'auto' : msg.conversationId,
          typeof msg.workspaceCwd === 'string' ? msg.workspaceCwd : undefined
        );
      }
      state.subscribedId = msg.conversationId === 'auto' ? 'auto' : msg.conversationId;
      const targetId =
        state.subscribedId === 'auto'
          ? listConversations(BRAIN_DIR, 1, (id) => stateStore.getMappedWorkspace(id))[0]?.id ?? null
          : state.subscribedId;
      state.lastPushedConvId = targetId;
      transcriptWatcher.watchConversation(targetId);
      pushTranscriptToClient(ws, targetId);
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    if (clients.size > 0) {
      transcriptWatcher.watchConversation(getEffectiveWatchedId());
    }
  });
});

function shutdown(): void {
  transcriptWatcher.stop();
  ptyManager.killAll();
  wss.close();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`[freefall-agy-gui] Listening on http://${HOST}:${PORT}`);
  console.log(`[freefall-agy-gui] Brain dir: ${BRAIN_DIR}`);
  console.log(`[freefall-agy-gui] Default CWD: ${DEFAULT_CWD}`);
});

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TopBar, type LayoutMode, type ThemeMode } from './components/TopBar';
import { WorkspaceTabs } from './components/WorkspaceTabs';
import { SessionSidebar } from './components/SessionSidebar';
import { RichViewer } from './components/RichViewer';
import { TerminalPane } from './components/TerminalPane';
import { ImageLightbox } from './components/ImageLightbox';
import type {
  ArtifactItem,
  ConversationDetail,
  ConversationSummary,
  ParsedStep,
  PersistedSettings,
  PtySessionInfo,
  TokenStats,
} from './types';

interface LightboxState {
  src: string;
  title: string;
  filePath?: string;
}

interface SavedTabPayload {
  id: string;
  cwd: string;
  conversationId: string | 'auto';
  autoResume: boolean;
}

interface PersistedStatePayload {
  tabs: SavedTabPayload[];
  activeTabId: string | null;
  recentFolders: string[];
  settings: PersistedSettings;
}

function getInitialTheme(): ThemeMode {
  try {
    const param = new URLSearchParams(window.location.search).get('theme');
    if (param === 'dark' || param === 'light') return param;
    const saved = window.localStorage.getItem('freefall-theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // ignore
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function getDetailSig(d: ConversationDetail): string {
  const last = d.steps[d.steps.length - 1];
  const lastLen =
    (last?.content?.length ?? 0) +
    (last?.userText?.length ?? 0) +
    (last?.thinking?.length ?? 0) +
    (last?.toolCalls?.length ?? 0);
  return `${d.conversationId}|${d.steps.length}|${last?.stepIndex ?? -1}|${lastLen}|${d.images.length}|${d.artifacts.length}|${d.tokenStats.currentContextTokens}`;
}

function getConvsSig(list: ConversationSummary[]): string {
  return list
    .map((c) => `${c.id}:${c.updatedAt}:${c.stepCount}:${c.workspacePath ?? ''}`)
    .join('|');
}

function sameFolder(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
}

export const App: React.FC = () => {
  const wsRef = useRef<WebSocket | null>(null);
  const writersRef = useRef<Map<string, (data: string) => void>>(new Map());
  const resetsRef = useRef<Map<string, () => void>>(new Map());
  const liveReadersRef = useRef<Map<string, () => string>>(new Map());
  const pendingOutputsRef = useRef<Map<string, string[]>>(new Map());
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 84, rows: 32 });
  const hasMeasuredSizeRef = useRef(false);
  const sessionSizesRef = useRef<Map<string, { cols: number; rows: number }>>(new Map());
  const restoredOnceRef = useRef(false);
  const persistedStateRef = useRef<PersistedStatePayload | null>(null);
  const lastDetailSigRef = useRef('');
  const lastConvsSigRef = useRef('');

  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [wsConnected, setWsConnected] = useState(false);
  const [defaultCwd, setDefaultCwd] = useState('');
  const [sessions, setSessions] = useState<PtySessionInfo[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [tabConvMap, setTabConvMap] = useState<Record<string, string | 'auto' | 'new'>>({});
  const [recentFolders, setRecentFolders] = useState<string[]>([]);
  const [settings, setSettings] = useState<PersistedSettings>({
    autoResumeOnStart: true,
    sidebarOpen: true,
  });

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('split');
  const [splitPercent, setSplitPercent] = useState(52);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const tabConvMapRef = useRef(tabConvMap);
  tabConvMapRef.current = tabConvMap;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const leftSlotRef = useRef<HTMLDivElement | null>(null);
  const rightSlotRef = useRef<HTMLDivElement | null>(null);
  const draggingSplitRef = useRef(false);
  const liveSplitPctRef = useRef(52);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('freefall-theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const sendWs = useCallback((payload: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  const estimateTermSize = useCallback((targetSessionId?: string) => {
    if (targetSessionId) {
      const exact = sessionSizesRef.current.get(targetSessionId);
      if (exact) return exact;
    }
    if (hasMeasuredSizeRef.current) {
      return lastSizeRef.current;
    }
    const rightEl = rightSlotRef.current;
    // Conservative fallback before the first xterm FitAddon measurement so we never
    // overestimate rows (which causes inline TUI redraws to overflow into scrollback).
    const cols =
      rightEl && rightEl.clientWidth > 120
        ? Math.max(40, Math.floor((rightEl.clientWidth - 36) / 8.8))
        : lastSizeRef.current.cols;
    const rows =
      rightEl && rightEl.clientHeight > 120
        ? Math.max(12, Math.floor((rightEl.clientHeight - 76) / 19))
        : lastSizeRef.current.rows;
    return { cols, rows };
  }, []);

  const registerWriter = useCallback(
    (sessionId: string, writer: ((data: string) => void) | null) => {
      if (!writer) {
        writersRef.current.delete(sessionId);
        return;
      }
      writersRef.current.set(sessionId, writer);
      const pending = pendingOutputsRef.current.get(sessionId);
      if (pending && pending.length > 0) {
        pendingOutputsRef.current.delete(sessionId);
        writer(pending.join(''));
      }
    },
    []
  );

  const registerReset = useCallback((sessionId: string, resetFn: (() => void) | null) => {
    if (!resetFn) {
      resetsRef.current.delete(sessionId);
    } else {
      resetsRef.current.set(sessionId, resetFn);
    }
  }, []);

  const registerLiveReader = useCallback((sessionId: string, reader: (() => string) | null) => {
    if (!reader) {
      liveReadersRef.current.delete(sessionId);
    } else {
      liveReadersRef.current.set(sessionId, reader);
    }
  }, []);

  const getLivePreview = useCallback(() => {
    const id = activeSessionIdRef.current;
    if (!id) return '';
    const reader = liveReadersRef.current.get(id);
    return reader ? reader() : '';
  }, []);

  useEffect(() => {
    let closed = false;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
      };

      ws.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === 'state:init' && msg.state) {
          const st = msg.state as PersistedStatePayload;
          persistedStateRef.current = st;
          if (typeof msg.defaultCwd === 'string') setDefaultCwd(msg.defaultCwd);
          setRecentFolders(st.recentFolders ?? []);
          if (st.settings) setSettings(st.settings);
          const convMap: Record<string, string | 'auto'> = {};
          for (const t of st.tabs ?? []) {
            convMap[t.id] = t.conversationId || 'auto';
          }
          setTabConvMap(convMap);
          if (st.activeTabId) {
            setActiveSessionId(st.activeTabId);
          }
        } else if (msg.type === 'state:settings' && msg.settings) {
          setSettings(msg.settings as PersistedSettings);
        } else if (
          msg.type === 'state:tabBound' &&
          typeof msg.sessionId === 'string' &&
          typeof msg.conversationId === 'string'
        ) {
          tabConvMapRef.current = {
            ...tabConvMapRef.current,
            [msg.sessionId]: msg.conversationId,
          };
          setTabConvMap((prev) => ({
            ...prev,
            [msg.sessionId as string]: msg.conversationId as string,
          }));
          if (msg.sessionId === activeSessionIdRef.current) {
            lastDetailSigRef.current = '';
            ws.send(
              JSON.stringify({
                type: 'transcript:subscribe',
                sessionId: msg.sessionId,
                conversationId: msg.conversationId,
                workspaceCwd: typeof msg.cwd === 'string' ? msg.cwd : undefined,
              })
            );
          }
        } else if (msg.type === 'pty:reset' && typeof msg.sessionId === 'string') {
          pendingOutputsRef.current.delete(msg.sessionId);
          resetsRef.current.get(msg.sessionId)?.();
        } else if (
          msg.type === 'pty:output' &&
          typeof msg.sessionId === 'string' &&
          typeof msg.data === 'string'
        ) {
          const writer = writersRef.current.get(msg.sessionId);
          if (writer) {
            writer(msg.data);
          } else {
            const arr = pendingOutputsRef.current.get(msg.sessionId) ?? [];
            arr.push(msg.data);
            pendingOutputsRef.current.set(msg.sessionId, arr);
          }
        } else if (msg.type === 'pty:sessions') {
          const list = Array.isArray(msg.sessions) ? (msg.sessions as PtySessionInfo[]) : [];
          if (typeof msg.defaultCwd === 'string') {
            setDefaultCwd(msg.defaultCwd);
          }
          setSessions(list);

          if (list.length === 0 && !restoredOnceRef.current) {
            restoredOnceRef.current = true;
            const saved = persistedStateRef.current;
            const autoResume = saved?.settings?.autoResumeOnStart ?? true;
            const { cols, rows } = estimateTermSize();

            if (saved && saved.tabs.length > 0) {
              const targetActive = saved.activeTabId ?? saved.tabs[0].id;
              for (const tab of saved.tabs) {
                const resumeId =
                  autoResume && tab.conversationId && tab.conversationId !== 'auto'
                    ? tab.conversationId
                    : undefined;
                ws.send(
                  JSON.stringify({
                    type: 'pty:create',
                    id: tab.id,
                    cwd: tab.cwd,
                    autoLaunchAgy: autoResume,
                    resumeConversationId: resumeId,
                    silentSelect: tab.id !== targetActive,
                    cols,
                    rows,
                  })
                );
              }
            } else {
              // First-ever launch: create default folder tab (auto-resume latest if enabled)
              const latestForDefault = conversationsRef.current.find((c) =>
                sameFolder(c.workspacePath, typeof msg.defaultCwd === 'string' ? msg.defaultCwd : '')
              );
              ws.send(
                JSON.stringify({
                  type: 'pty:create',
                  autoLaunchAgy: autoResume,
                  resumeConversationId: autoResume ? latestForDefault?.id : undefined,
                  cols,
                  rows,
                })
              );
            }
          } else if (list.length > 0) {
            restoredOnceRef.current = true;
            const cur = activeSessionIdRef.current;
            if (!cur || !list.some((s) => s.id === cur)) {
              setActiveSessionId(list[0].id);
            }
          }
        } else if (msg.type === 'pty:created' && msg.session) {
          const created = msg.session as PtySessionInfo;
          if (Array.isArray(msg.recentFolders)) {
            setRecentFolders(msg.recentFolders as string[]);
          }
          const convTarget: string | 'auto' | 'new' = created.resumeConversationId
            ? created.resumeConversationId
            : created.autoLaunchAgy
              ? 'new'
              : 'auto';
          const resolvedTarget =
            created.resumeConversationId || created.autoLaunchAgy
              ? convTarget
              : (tabConvMapRef.current[created.id] ?? convTarget);
          tabConvMapRef.current = {
            ...tabConvMapRef.current,
            [created.id]: resolvedTarget,
          };
          setTabConvMap((prev) => ({
            ...prev,
            [created.id]: resolvedTarget,
          }));
          if (!msg.silentSelect) {
            activeSessionIdRef.current = created.id;
            setActiveSessionId(created.id);
            lastDetailSigRef.current = '';
            if (resolvedTarget === 'new') {
              setDetail(null);
            }
            ws.send(
              JSON.stringify({
                type: 'transcript:subscribe',
                sessionId: created.id,
                conversationId: resolvedTarget,
                workspaceCwd: created.cwd,
              })
            );
          }
        } else if (msg.type === 'pty:error' && typeof msg.message === 'string') {
          setToast(msg.message);
          window.setTimeout(() => setToast(null), 4000);
        } else if (msg.type === 'conversations:list') {
          const list = Array.isArray(msg.conversations)
            ? (msg.conversations as ConversationSummary[])
            : [];
          const sig = getConvsSig(list);
          if (sig !== lastConvsSigRef.current) {
            lastConvsSigRef.current = sig;
            setConversations(list);
          }
        } else if (msg.type === 'transcript:data') {
          const curSid = activeSessionIdRef.current;
          if (curSid && tabConvMapRef.current[curSid] === 'new') {
            return;
          }
          const incoming = msg as unknown as ConversationDetail;
          const sig = getDetailSig(incoming);
          if (sig !== lastDetailSigRef.current) {
            lastDetailSigRef.current = sig;
            setDetail(incoming);
          }
        } else if (msg.type === 'transcript:delta') {
          const delta = msg as unknown as {
            conversationId: string;
            appendSteps: ParsedStep[];
            newImages: ArtifactItem[];
            artifacts?: ArtifactItem[];
            tokenStats: TokenStats;
          };
          setDetail((prev) => {
            if (!prev || prev.conversationId !== delta.conversationId) {
              return prev;
            }
            const existingIdx = new Set(prev.steps.map((s) => s.stepIndex));
            const freshSteps = (delta.appendSteps ?? []).filter(
              (s) => !existingIdx.has(s.stepIndex)
            );
            const steps = freshSteps.length > 0 ? [...prev.steps, ...freshSteps] : prev.steps;

            let images = prev.images;
            if (delta.newImages && delta.newImages.length > 0) {
              const imgMap = new Map(prev.images.map((i) => [i.path.toLowerCase(), i]));
              for (const ni of delta.newImages) {
                imgMap.set(ni.path.toLowerCase(), ni);
              }
              images = Array.from(imgMap.values()).sort((a, b) =>
                b.updatedAt.localeCompare(a.updatedAt)
              );
            }

            const next: ConversationDetail = {
              conversationId: prev.conversationId,
              steps,
              images,
              artifacts: delta.artifacts ?? prev.artifacts,
              tokenStats: delta.tokenStats ?? prev.tokenStats,
            };
            lastDetailSigRef.current = getDetailSig(next);
            return next;
          });
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        wsRef.current = null;
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 1500);
        }
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [estimateTermSize]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingSplitRef.current || !splitContainerRef.current) return;
      const rect = splitContainerRef.current.getBoundingClientRect();
      const pct = Math.min(76, Math.max(24, ((e.clientX - rect.left) / rect.width) * 100));
      liveSplitPctRef.current = pct;
      if (leftSlotRef.current) {
        leftSlotRef.current.style.width = `${pct}%`;
      }
      if (rightSlotRef.current) {
        rightSlotRef.current.style.width = `calc(${100 - pct}% - 1px)`;
      }
    };
    const onUp = () => {
      if (!draggingSplitRef.current) return;
      draggingSplitRef.current = false;
      setDraggingSplit(false);
      setSplitPercent(liveSplitPctRef.current);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const handleToggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleToggleSidebar = useCallback(() => {
    const next = !settingsRef.current.sidebarOpen;
    setSettings((prev) => ({ ...prev, sidebarOpen: next }));
    sendWs({ type: 'state:updateSettings', settings: { sidebarOpen: next } });
  }, [sendWs]);

  const handleToggleAutoResume = useCallback(
    (enabled: boolean) => {
      setSettings((prev) => ({ ...prev, autoResumeOnStart: enabled }));
      sendWs({ type: 'state:updateSettings', settings: { autoResumeOnStart: enabled } });
    },
    [sendWs]
  );

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      setActiveSessionId(sessionId);
      sendWs({ type: 'state:setActiveTab', sessionId });
      const target = sessionsRef.current.find((s) => s.id === sessionId);
      const boundConv = tabConvMapRef.current[sessionId] ?? 'auto';
      lastDetailSigRef.current = '';
      if (boundConv === 'new') {
        setDetail(null);
      }
      sendWs({
        type: 'transcript:subscribe',
        sessionId,
        conversationId: boundConv,
        workspaceCwd: target?.cwd,
      });
    },
    [sendWs]
  );

  const handleCreateSession = useCallback(
    (cwd: string, autoLaunchAgy: boolean, resumeConversationId?: string) => {
      const autoRes = settingsRef.current.autoResumeOnStart;
      let resumeId = resumeConversationId;
      if (!resumeId && autoRes && !autoLaunchAgy) {
        const latestInFolder = conversationsRef.current.find((c) =>
          sameFolder(c.workspacePath, cwd)
        );
        if (latestInFolder) resumeId = latestInFolder.id;
      }
      const { cols, rows } = estimateTermSize();
      sendWs({
        type: 'pty:create',
        cwd,
        autoLaunchAgy: autoLaunchAgy || Boolean(resumeId),
        resumeConversationId: resumeId,
        cols,
        rows,
      });
    },
    [sendWs, estimateTermSize]
  );

  const handleCloseSession = useCallback(
    (sessionId: string) => {
      sendWs({ type: 'pty:close', sessionId });
      pendingOutputsRef.current.delete(sessionId);
      sessionSizesRef.current.delete(sessionId);
      setTabConvMap((prev) => {
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
    },
    [sendWs]
  );

  const handleRestartActiveSession = useCallback(
    (cwd: string, autoLaunchAgy: boolean) => {
      const id = activeSessionIdRef.current;
      const { cols, rows } = estimateTermSize(id ?? undefined);
      if (!id) {
        handleCreateSession(cwd, autoLaunchAgy);
        return;
      }
      if (autoLaunchAgy) {
        tabConvMapRef.current = { ...tabConvMapRef.current, [id]: 'new' };
        setTabConvMap((prev) => ({ ...prev, [id]: 'new' }));
        lastDetailSigRef.current = '';
        setDetail(null);
        sendWs({
          type: 'transcript:subscribe',
          sessionId: id,
          conversationId: 'new',
          workspaceCwd: cwd,
        });
      }
      sendWs({
        type: 'pty:restart',
        sessionId: id,
        cwd,
        autoLaunchAgy,
        resumeConversationId: null,
        cols,
        rows,
      });
    },
    [sendWs, handleCreateSession, estimateTermSize]
  );

  const handleSelectConv = useCallback(
    (convId: string | 'auto' | 'new') => {
      const sid = activeSessionIdRef.current;
      if (sid) {
        tabConvMapRef.current = { ...tabConvMapRef.current, [sid]: convId };
        setTabConvMap((prev) => ({ ...prev, [sid]: convId }));
      }
      const activeSess = sessionsRef.current.find((s) => s.id === sid);
      lastDetailSigRef.current = '';
      if (convId === 'new') {
        setDetail(null);
      }
      sendWs({
        type: 'transcript:subscribe',
        sessionId: sid ?? undefined,
        conversationId: convId,
        workspaceCwd: activeSess?.cwd,
      });
    },
    [sendWs]
  );

  // Sidebar click: open conversation AND immediately launch/resume `agy --resume <id>`
  // (if a tab is already actively running this exact conversation, switch to it without restarting)
  const handleSidebarSelectConv = useCallback(
    (conv: ConversationSummary) => {
      const targetCwd =
        conv.workspacePath ||
        sessionsRef.current.find((s) => s.id === activeSessionIdRef.current)?.cwd ||
        defaultCwd;
      const alreadyRunningTab = sessionsRef.current.find(
        (s) =>
          s.running &&
          (s.resumeConversationId === conv.id || s.boundConversationId === conv.id)
      );

      if (alreadyRunningTab) {
        if (alreadyRunningTab.id !== activeSessionIdRef.current) {
          activeSessionIdRef.current = alreadyRunningTab.id;
          setActiveSessionId(alreadyRunningTab.id);
          sendWs({ type: 'state:setActiveTab', sessionId: alreadyRunningTab.id });
        }
        tabConvMapRef.current = { ...tabConvMapRef.current, [alreadyRunningTab.id]: conv.id };
        setTabConvMap((prev) => ({ ...prev, [alreadyRunningTab.id]: conv.id }));
        lastDetailSigRef.current = '';
        sendWs({
          type: 'transcript:subscribe',
          sessionId: alreadyRunningTab.id,
          conversationId: conv.id,
          workspaceCwd: conv.workspacePath ?? alreadyRunningTab.cwd,
        });
        return;
      }

      const matchingTab = conv.workspacePath
        ? sessionsRef.current.find((s) => sameFolder(s.cwd, conv.workspacePath))
        : sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);

      const { cols, rows } = estimateTermSize(matchingTab?.id);

      if (matchingTab) {
        activeSessionIdRef.current = matchingTab.id;
        setActiveSessionId(matchingTab.id);
        sendWs({ type: 'state:setActiveTab', sessionId: matchingTab.id });
        tabConvMapRef.current = { ...tabConvMapRef.current, [matchingTab.id]: conv.id };
        setTabConvMap((prev) => ({ ...prev, [matchingTab.id]: conv.id }));
        lastDetailSigRef.current = '';
        sendWs({
          type: 'transcript:subscribe',
          sessionId: matchingTab.id,
          conversationId: conv.id,
          workspaceCwd: matchingTab.cwd,
        });
        sendWs({
          type: 'pty:restart',
          sessionId: matchingTab.id,
          cwd: matchingTab.cwd,
          autoLaunchAgy: true,
          resumeConversationId: conv.id,
          cols,
          rows,
        });
      } else {
        sendWs({
          type: 'pty:create',
          cwd: targetCwd,
          autoLaunchAgy: true,
          resumeConversationId: conv.id,
          cols,
          rows,
        });
      }
    },
    [sendWs, defaultCwd, estimateTermSize]
  );

  // Sidebar play: force-resume this conversation inside its folder tab via `agy --resume <id>`
  const handleResumeConversation = useCallback(
    (conv: ConversationSummary) => {
      const targetCwd = conv.workspacePath || sessionsRef.current.find((s) => s.id === activeSessionIdRef.current)?.cwd || defaultCwd;
      const matchingTab = conv.workspacePath
        ? sessionsRef.current.find((s) => sameFolder(s.cwd, conv.workspacePath))
        : sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);

      const { cols, rows } = estimateTermSize(matchingTab?.id);

      if (matchingTab) {
        setActiveSessionId(matchingTab.id);
        sendWs({ type: 'state:setActiveTab', sessionId: matchingTab.id });
        setTabConvMap((prev) => ({ ...prev, [matchingTab.id]: conv.id }));
        lastDetailSigRef.current = '';
        sendWs({
          type: 'transcript:subscribe',
          sessionId: matchingTab.id,
          conversationId: conv.id,
          workspaceCwd: matchingTab.cwd,
        });
        sendWs({
          type: 'pty:restart',
          sessionId: matchingTab.id,
          cwd: matchingTab.cwd,
          autoLaunchAgy: true,
          resumeConversationId: conv.id,
          cols,
          rows,
        });
      } else {
        sendWs({
          type: 'pty:create',
          cwd: targetCwd,
          autoLaunchAgy: true,
          resumeConversationId: conv.id,
          cols,
          rows,
        });
      }
    },
    [sendWs, defaultCwd, estimateTermSize]
  );

  // Sidebar "+ 새 대화" in a folder: switch left viewer to empty chat & launch fresh `agy`
  const handleNewChatInFolder = useCallback(
    (cwd: string) => {
      const matchingTab = sessionsRef.current.find((s) => sameFolder(s.cwd, cwd));
      const { cols, rows } = estimateTermSize(matchingTab?.id);

      lastDetailSigRef.current = '';
      setDetail(null);

      if (matchingTab) {
        setActiveSessionId(matchingTab.id);
        sendWs({ type: 'state:setActiveTab', sessionId: matchingTab.id });
        tabConvMapRef.current = { ...tabConvMapRef.current, [matchingTab.id]: 'new' };
        setTabConvMap((prev) => ({ ...prev, [matchingTab.id]: 'new' }));
        sendWs({
          type: 'transcript:subscribe',
          sessionId: matchingTab.id,
          conversationId: 'new',
          workspaceCwd: matchingTab.cwd,
        });
        sendWs({
          type: 'pty:restart',
          sessionId: matchingTab.id,
          cwd: matchingTab.cwd,
          autoLaunchAgy: true,
          resumeConversationId: null,
          cols,
          rows,
        });
      } else {
        sendWs({
          type: 'pty:create',
          cwd,
          autoLaunchAgy: true,
          cols,
          rows,
        });
      }
    },
    [sendWs, estimateTermSize]
  );

  const handleSendInput = useCallback(
    (sessionId: string, data: string) => {
      sendWs({ type: 'pty:input', sessionId, data });
    },
    [sendWs]
  );

  const handleResize = useCallback(
    (sessionId: string, cols: number, rows: number) => {
      hasMeasuredSizeRef.current = true;
      lastSizeRef.current = { cols, rows };
      sessionSizesRef.current.set(sessionId, { cols, rows });
      sendWs({ type: 'pty:resize', sessionId, cols, rows });
    },
    [sendWs]
  );

  const openImage = useCallback((src: string, title: string, filePath?: string) => {
    setLightbox({ src, title, filePath });
  }, []);

  const revealPath = useCallback(async (filePath: string) => {
    try {
      const res = await fetch('/api/fs/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        const msg =
          err?.error ||
          (res.status === 404
            ? '탐색기 열기 API를 찾을 수 없습니다. 터미널에서 npm start 서버를 재시작해 주세요.'
            : `파일 위치를 열지 못했습니다 (HTTP ${res.status}).`);
        setToast(msg);
        window.setTimeout(() => setToast(null), 4500);
      }
    } catch {
      setToast('탐색기 열기 요청에 실패했습니다.');
      window.setTimeout(() => setToast(null), 3500);
    }
  }, []);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? null,
    [sessions, activeSessionId]
  );

  const selectedConvId = useMemo(
    () => (activeSession ? tabConvMap[activeSession.id] ?? 'auto' : 'auto'),
    [activeSession, tabConvMap]
  );

  const activeTitle = useMemo(
    () => conversations.find((c) => c.id === detail?.conversationId)?.title ?? undefined,
    [conversations, detail?.conversationId]
  );

  return (
    <div className="app-shell">
      <TopBar
        wsConnected={wsConnected}
        theme={theme}
        sidebarOpen={settings.sidebarOpen}
        activeSession={activeSession}
        conversations={conversations}
        selectedConvId={selectedConvId}
        activeConvId={detail?.conversationId ?? null}
        tokenStats={detail?.tokenStats ?? null}
        layoutMode={layoutMode}
        onToggleSidebar={handleToggleSidebar}
        onToggleTheme={handleToggleTheme}
        onSelectConv={handleSelectConv}
        onLayoutChange={setLayoutMode}
        onRestartSession={handleRestartActiveSession}
      />

      <WorkspaceTabs
        sessions={sessions}
        activeSessionId={activeSession?.id ?? null}
        defaultCwd={defaultCwd}
        recentFolders={recentFolders}
        onSelectSession={handleSelectSession}
        onCreateSession={handleCreateSession}
        onCloseSession={handleCloseSession}
        onRevealPath={revealPath}
      />

      {toast && <div className="toast-banner">{toast}</div>}

      <div className="body-frame">
        {settings.sidebarOpen && (
          <SessionSidebar
            sessions={sessions}
            activeSessionId={activeSession?.id ?? null}
            conversations={conversations}
            activeConvId={detail?.conversationId ?? null}
            recentFolders={recentFolders}
            settings={settings}
            onSelectConversation={handleSidebarSelectConv}
            onResumeConversation={handleResumeConversation}
            onNewChatInFolder={handleNewChatInFolder}
            onRevealPath={revealPath}
            onToggleAutoResume={handleToggleAutoResume}
          />
        )}

        <main className={`workspace layout-${layoutMode}`} ref={splitContainerRef}>
          {layoutMode !== 'terminal' && (
            <div
              ref={leftSlotRef}
              className="pane-slot"
              style={layoutMode === 'split' ? { width: `${splitPercent}%` } : { width: '100%' }}
            >
              <RichViewer
                detail={detail}
                conversationTitle={activeTitle}
                isNewChat={selectedConvId === 'new'}
                activeFolderName={activeSession?.name}
                getLivePreview={getLivePreview}
                onOpenImage={openImage}
                onRevealPath={revealPath}
              />
            </div>
          )}

          {layoutMode === 'split' && (
            <div
              className={`split-handle ${draggingSplit ? 'dragging' : ''}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="패널 크기 조절"
              onMouseDown={() => {
                draggingSplitRef.current = true;
                liveSplitPctRef.current = splitPercent;
                setDraggingSplit(true);
                document.body.style.cursor = 'col-resize';
                document.body.style.userSelect = 'none';
              }}
            />
          )}

          <div
            ref={rightSlotRef}
            className={`pane-slot ${layoutMode === 'viewer' ? 'hidden-slot' : ''}`}
            style={
              layoutMode === 'split'
                ? { width: `calc(${100 - splitPercent}% - 1px)` }
                : { width: '100%' }
            }
          >
            {sessions.map((s) => (
              <TerminalPane
                key={s.id}
                session={s}
                active={s.id === activeSession?.id}
                theme={theme}
                onRegisterWriter={registerWriter}
                onRegisterReset={registerReset}
                onRegisterLiveReader={registerLiveReader}
                onSendInput={handleSendInput}
                onResize={handleResize}
                onOpenImage={openImage}
              />
            ))}
          </div>
        </main>
      </div>

      {lightbox && (
        <ImageLightbox
          src={lightbox.src}
          title={lightbox.title}
          filePath={lightbox.filePath}
          onRevealPath={revealPath}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
};

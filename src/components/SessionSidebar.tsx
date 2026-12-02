import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  MessageSquarePlus,
  Play,
  RotateCcw,
} from 'lucide-react';
import type { ConversationSummary, PersistedSettings, PtySessionInfo } from '../types';

interface SessionSidebarProps {
  sessions: PtySessionInfo[];
  activeSessionId: string | null;
  conversations: ConversationSummary[];
  activeConvId: string | null;
  recentFolders: string[];
  settings: PersistedSettings;
  onSelectConversation: (conv: ConversationSummary) => void;
  onResumeConversation: (conv: ConversationSummary) => void;
  onNewChatInFolder: (cwd: string) => void;
  onRevealPath: (filePath: string) => void;
  onToggleAutoResume: (enabled: boolean) => void;
}

function normKey(p: string): string {
  return p.replace(/[\\/]+$/, '').toLowerCase();
}

function folderBasename(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function formatRelative(iso: string): string {
  if (!iso) return '';
  const diffMs = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diffMs) || diffMs < 0) return '방금 전';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return '방금 전';
  if (mins < 60) return `${mins}분 전`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}시간 전`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}일 전`;
  return new Date(iso).toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
}

interface FolderGroup {
  key: string;
  cwd: string;
  label: string;
  isOpenTab: boolean;
  isActiveTab: boolean;
  conversations: ConversationSummary[];
}

export const SessionSidebar: React.FC<SessionSidebarProps> = React.memo(
  ({
    sessions,
    activeSessionId,
    conversations,
    activeConvId,
    recentFolders,
    settings,
    onSelectConversation,
    onResumeConversation,
    onNewChatInFolder,
    onRevealPath,
    onToggleAutoResume,
  }) => {
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
    const [search, setSearch] = useState('');

    const activeSession = sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? null;

    const { folderGroups, ungrouped } = useMemo(() => {
      const q = search.trim().toLowerCase();
      const filtered = q
        ? conversations.filter(
            (c) =>
              c.title.toLowerCase().includes(q) ||
              (c.workspacePath ?? '').toLowerCase().includes(q) ||
              c.id.toLowerCase().includes(q)
          )
        : conversations;

      const groupMap = new Map<string, FolderGroup>();

      const ensureFolder = (cwd: string) => {
        const key = normKey(cwd);
        let g = groupMap.get(key);
        if (!g) {
          g = {
            key,
            cwd,
            label: folderBasename(cwd),
            isOpenTab: false,
            isActiveTab: false,
            conversations: [],
          };
          groupMap.set(key, g);
        }
        return g;
      };

      // 1. Register all open workspace tabs first (preserving stable tab strip order)
      const tabOrder = new Map<string, number>();
      sessions.forEach((s, idx) => {
        const g = ensureFolder(s.cwd);
        g.isOpenTab = true;
        if (!tabOrder.has(g.key)) {
          tabOrder.set(g.key, idx);
        }
        if (s.id === activeSession?.id) g.isActiveTab = true;
      });

      // 2. Register recent folders
      for (const dir of recentFolders) {
        ensureFolder(dir);
      }

      // 3. Bucket conversations by detected/mapped workspacePath
      const rest: ConversationSummary[] = [];
      for (const conv of filtered) {
        if (conv.workspacePath) {
          const g = ensureFolder(conv.workspacePath);
          g.conversations.push(conv);
        } else {
          rest.push(conv);
        }
      }

      // Keep folder order stable on click: open tabs stay in tab-bar order,
      // closed folders stay sorted by latest activity (never jumping on selection).
      const groups = Array.from(groupMap.values())
        .filter((g) => g.isOpenTab || g.conversations.length > 0)
        .sort((a, b) => {
          if (a.isOpenTab !== b.isOpenTab) return a.isOpenTab ? -1 : 1;
          if (a.isOpenTab && b.isOpenTab) {
            return (tabOrder.get(a.key) ?? 0) - (tabOrder.get(b.key) ?? 0);
          }
          const aTime = a.conversations[0]?.updatedAt ?? '';
          const bTime = b.conversations[0]?.updatedAt ?? '';
          if (aTime !== bTime) return bTime.localeCompare(aTime);
          return a.label.localeCompare(b.label);
        });

      return { folderGroups: groups, ungrouped: rest };
    }, [sessions, activeSession?.id, conversations, recentFolders, search]);

    const toggleGroup = (key: string) => {
      setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
    };

    // Map EVERY running terminal session to its connected conversation
    const connectedByConvId = useMemo(() => {
      const map = new Map<string, PtySessionInfo>();
      // 1. Explicit `agy --resume <id>` or auto-bound sessions
      for (const s of sessions) {
        const linkedId = s.resumeConversationId || s.boundConversationId;
        if (s.running && linkedId) {
          map.set(linkedId, s);
        }
      }
      // 2. Fresh `agy` sessions (no --resume): match newest conversation created/updated after tab start in same folder
      for (const s of sessions) {
        if (!s.running || !s.autoLaunchAgy || s.resumeConversationId) continue;
        const tabStartedMs = new Date(s.createdAt).getTime();
        const sKey = normKey(s.cwd);
        const candidate = conversations.find((c) => {
          if (map.has(c.id)) return false;
          if (!c.workspacePath || normKey(c.workspacePath) !== sKey) return false;
          const convTimeMs = new Date(c.updatedAt || c.createdAt).getTime();
          return Number.isFinite(tabStartedMs) && Number.isFinite(convTimeMs)
            ? convTimeMs >= tabStartedMs - 15_000
            : false;
        });
        if (candidate) {
          map.set(candidate.id, s);
        }
      }
      return map;
    }, [sessions, conversations]);

    return (
      <aside className="session-sidebar" aria-label="폴더별 agy 세션 목록">
        <div className="pane-header sidebar-header">
          <div className="sidebar-title-wrap">
            <span className="pane-title">세션</span>
            <span className="tab-count tabular">{conversations.length}</span>
          </div>
          {activeSession && (
            <button
              className="ghost-toggle"
              onClick={() => onNewChatInFolder(activeSession.cwd)}
              title={`${activeSession.name}에서 새 agy 대화 시작`}
            >
              <MessageSquarePlus size={13} />
              <span>새 대화</span>
            </button>
          )}
        </div>

        <div className="sidebar-search-wrap">
          <input
            type="search"
            className="sidebar-search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="세션·폴더 검색…"
            aria-label="세션 검색"
          />
        </div>

        <div className="sidebar-scroll">
          {folderGroups.map((group) => {
            const isClosed = Boolean(collapsed[group.key]);
            return (
              <div key={group.key} className="sidebar-group">
                <div className={`sidebar-folder-row ${group.isActiveTab ? 'active-folder' : ''}`}>
                  <button
                    className="sidebar-folder-toggle"
                    onClick={() => toggleGroup(group.key)}
                    aria-expanded={!isClosed}
                    title={group.cwd}
                  >
                    {isClosed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    <Folder size={13} />
                    <span className="sidebar-folder-name">{group.label}</span>
                    <span className="sidebar-folder-count tabular">
                      {group.conversations.length}
                    </span>
                  </button>
                  <div className="sidebar-folder-actions">
                    <button
                      className="mini-icon-btn"
                      onClick={() => onNewChatInFolder(group.cwd)}
                      title={`${group.label}에서 새 agy 대화 시작`}
                      aria-label={`${group.label} 새 대화`}
                    >
                      <MessageSquarePlus size={12} />
                    </button>
                    <button
                      className="mini-icon-btn"
                      onClick={() => onRevealPath(group.cwd)}
                      title={`탐색기에서 열기: ${group.cwd}`}
                      aria-label={`${group.label} 탐색기에서 열기`}
                    >
                      <FolderOpen size={12} />
                    </button>
                  </div>
                </div>

                {!isClosed && (
                  <div className="sidebar-session-list">
                    {group.conversations.length === 0 ? (
                      <div className="sidebar-empty-hint">
                        기록된 세션 없음 · + 버튼으로 시작
                      </div>
                    ) : (
                      group.conversations.map((conv) => {
                        const isSelected = conv.id === activeConvId;
                        const connectedSess = connectedByConvId.get(conv.id);
                        return (
                          <div
                            key={conv.id}
                            className={`sidebar-session-item ${isSelected ? 'selected' : ''}`}
                          >
                            <button
                              className="sidebar-session-main"
                              onClick={() => onSelectConversation(conv)}
                              onDoubleClick={() => onResumeConversation(conv)}
                              title={`${conv.title}\n클릭: 대화 보기 · 더블클릭: 터미널에서 agy --resume 실행`}
                            >
                              <div className="sidebar-session-title">{conv.title}</div>
                              <div className="sidebar-session-meta tabular">
                                <span>{formatRelative(conv.updatedAt)}</span>
                                <span>·</span>
                                <span>{conv.stepCount}스텝</span>
                                {connectedSess && (
                                  <span
                                    className="resumed-tag"
                                    title={`터미널 탭 연결됨: ${connectedSess.name}${
                                      connectedSess.pid ? ` (PID ${connectedSess.pid})` : ''
                                    }`}
                                  >
                                    연결됨
                                  </span>
                                )}
                              </div>
                            </button>
                            <button
                              className="sidebar-resume-btn"
                              onClick={() => onResumeConversation(conv)}
                              title={`터미널에서 agy --resume ${conv.id.slice(0, 8)} 이어하기`}
                              aria-label="터미널에서 이어하기"
                            >
                              <Play size={11} />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {ungrouped.length > 0 && (
            <div className="sidebar-group">
              <div className="sidebar-folder-row">
                <button
                  className="sidebar-folder-toggle"
                  onClick={() => toggleGroup('__ungrouped__')}
                  aria-expanded={!collapsed.__ungrouped__}
                >
                  {collapsed.__ungrouped__ ? (
                    <ChevronRight size={13} />
                  ) : (
                    <ChevronDown size={13} />
                  )}
                  <span className="sidebar-folder-name">기타 대화</span>
                  <span className="sidebar-folder-count tabular">{ungrouped.length}</span>
                </button>
              </div>

              {!collapsed.__ungrouped__ && (
                <div className="sidebar-session-list">
                  {ungrouped.map((conv) => {
                    const isSelected = conv.id === activeConvId;
                    const connectedSess = connectedByConvId.get(conv.id);
                    return (
                      <div
                        key={conv.id}
                        className={`sidebar-session-item ${isSelected ? 'selected' : ''}`}
                      >
                        <button
                          className="sidebar-session-main"
                          onClick={() => onSelectConversation(conv)}
                          onDoubleClick={() => onResumeConversation(conv)}
                          title={`${conv.title}\n클릭: 대화 보기 · 더블클릭: 현재 탭에서 agy --resume 실행`}
                        >
                          <div className="sidebar-session-title">{conv.title}</div>
                          <div className="sidebar-session-meta tabular">
                            <span>{formatRelative(conv.updatedAt)}</span>
                            <span>·</span>
                            <span>{conv.stepCount}스텝</span>
                            {connectedSess && (
                              <span
                                className="resumed-tag"
                                title={`터미널 탭 연결됨: ${connectedSess.name}${
                                  connectedSess.pid ? ` (PID ${connectedSess.pid})` : ''
                                }`}
                              >
                                연결됨
                              </span>
                            )}
                          </div>
                        </button>
                        <button
                          className="sidebar-resume-btn"
                          onClick={() => onResumeConversation(conv)}
                          title={`현재 탭에서 agy --resume ${conv.id.slice(0, 8)} 이어하기`}
                          aria-label="터미널에서 이어하기"
                        >
                          <Play size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <footer className="sidebar-footer">
          <label
            className="sidebar-auto-resume"
            title="앱 시작·탭 복원 시 마지막 대화를 공식 agy --resume 으로 자동 실행"
          >
            <input
              type="checkbox"
              checked={settings.autoResumeOnStart}
              onChange={(e) => onToggleAutoResume(e.target.checked)}
            />
            <RotateCcw size={12} />
            <span>시작 시 자동 Resume</span>
          </label>
        </footer>
      </aside>
    );
  }
);

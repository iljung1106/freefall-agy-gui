import React, { useEffect, useState } from 'react';
import { FolderPlus, X, Folder, ArrowUp, Clock } from 'lucide-react';
import type { DirEntry, PtySessionInfo } from '../types';

interface WorkspaceTabsProps {
  sessions: PtySessionInfo[];
  activeSessionId: string | null;
  defaultCwd: string;
  recentFolders: string[];
  onSelectSession: (sessionId: string) => void;
  onCreateSession: (cwd: string, autoLaunchAgy: boolean) => void;
  onCloseSession: (sessionId: string) => void;
  onRevealPath: (filePath: string) => void;
}

function folderBasename(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

export const WorkspaceTabs: React.FC<WorkspaceTabsProps> = React.memo(
  ({
    sessions,
    activeSessionId,
    defaultCwd,
    recentFolders,
    onSelectSession,
    onCreateSession,
    onCloseSession,
    onRevealPath,
  }) => {
    const [pickerOpen, setPickerOpen] = useState(false);
    const [pathInput, setPathInput] = useState(defaultCwd);
    const [autoLaunchAgy, setAutoLaunchAgy] = useState(false);
    const [browseDir, setBrowseDir] = useState(defaultCwd);
    const [parentDir, setParentDir] = useState<string | null>(null);
    const [subdirs, setSubdirs] = useState<DirEntry[]>([]);
    const [browseError, setBrowseError] = useState<string | null>(null);

    const activeSession = sessions.find((s) => s.id === activeSessionId) ?? sessions[0] ?? null;

    useEffect(() => {
      if (!pickerOpen) return;
      const startPath = activeSession?.cwd || defaultCwd || '';
      setPathInput(startPath);
      setBrowseDir(startPath);
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setPickerOpen(false);
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [pickerOpen, activeSession?.cwd, defaultCwd]);

    useEffect(() => {
      if (!pickerOpen || !browseDir) return;
      let cancelled = false;
      const timer = window.setTimeout(async () => {
        try {
          const res = await fetch(`/api/fs/dirs?path=${encodeURIComponent(browseDir)}`);
          const data = (await res.json()) as {
            current?: string;
            parent?: string | null;
            dirs?: DirEntry[];
            error?: string;
          };
          if (cancelled) return;
          if (!res.ok) {
            setBrowseError(data.error || '폴더를 읽을 수 없습니다.');
            setSubdirs([]);
            return;
          }
          setBrowseError(null);
          setParentDir(data.parent ?? null);
          setSubdirs(data.dirs ?? []);
        } catch {
          if (!cancelled) setBrowseError('폴더 목록을 불러오지 못했습니다.');
        }
      }, 150);

      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [pickerOpen, browseDir]);

    const handleOpen = (targetPath?: string) => {
      const cwd = (targetPath ?? pathInput).trim() || defaultCwd;
      if (!cwd) return;
      onCreateSession(cwd, autoLaunchAgy);
      setPickerOpen(false);
    };

    return (
      <nav className="ws-tabbar" aria-label="워크스페이스 세션 탭">
        <div className="ws-tabs-scroll" role="tablist">
          {sessions.map((s) => {
            const isActive = s.id === activeSessionId;
            return (
              <div
                key={s.id}
                role="tab"
                aria-selected={isActive}
                className={`ws-tab ${isActive ? 'active' : ''}`}
                title={`${s.cwd}${s.pid ? ` (PID ${s.pid})` : ''}`}
              >
                <button
                  className="ws-tab-main"
                  onClick={() => onSelectSession(s.id)}
                >
                  <span className={`status-dot ${s.running ? 'ok' : 'err'}`} />
                  <span className="ws-tab-name">{s.name}</span>
                </button>
                {sessions.length > 1 && (
                  <button
                    className="ws-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseSession(s.id);
                    }}
                    title="이 세션 닫기"
                    aria-label={`${s.name} 세션 닫기`}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            );
          })}

          <button
            className={`ws-add-btn ${pickerOpen ? 'active' : ''}`}
            onClick={() => setPickerOpen((v) => !v)}
            title="다른 폴더에서 새 워크스페이스 세션 열기"
            aria-expanded={pickerOpen}
          >
            <FolderPlus size={13} />
            <span>새 폴더</span>
          </button>
        </div>

        {activeSession && (
          <button
            className="ws-active-path"
            onClick={() => onRevealPath(activeSession.cwd)}
            title={`클릭하여 탐색기에서 열기: ${activeSession.cwd}`}
          >
            {activeSession.cwd}
          </button>
        )}

        {pickerOpen && (
          <>
            <div className="popover-backdrop" onClick={() => setPickerOpen(false)} />
            <div className="folder-popover" role="dialog" aria-label="새 폴더 세션 열기">
              <div className="popover-title">새 폴더에서 워크스페이스 열기</div>

              <div className="field-group">
                <label className="field-label" htmlFor="new-folder-input">
                  폴더 경로
                </label>
                <input
                  id="new-folder-input"
                  type="text"
                  className="field-input"
                  value={pathInput}
                  onChange={(e) => {
                    setPathInput(e.target.value);
                    setBrowseDir(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleOpen();
                  }}
                  placeholder="C:\Projects\another-app"
                  autoFocus
                />
              </div>

              {recentFolders.length > 0 && (
                <div className="field-group">
                  <div className="field-label inline-label">
                    <Clock size={11} />
                    <span>최근 폴더</span>
                  </div>
                  <div className="recent-list">
                    {recentFolders.map((dir) => (
                      <button
                        key={dir}
                        className="folder-pill"
                        onClick={() => handleOpen(dir)}
                        title={dir}
                      >
                        <Folder size={12} />
                        <span>{folderBasename(dir)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="field-group">
                <div className="folder-browse-head">
                  <span className="field-label">하위 폴더 탐색</span>
                  {parentDir && (
                    <button
                      className="ghost-toggle"
                      onClick={() => {
                        setPathInput(parentDir);
                        setBrowseDir(parentDir);
                      }}
                    >
                      <ArrowUp size={12} />
                      <span>상위 폴더</span>
                    </button>
                  )}
                </div>

                {browseError ? (
                  <div className="folder-browse-empty">{browseError}</div>
                ) : subdirs.length === 0 ? (
                  <div className="folder-browse-empty">하위 폴더가 없습니다.</div>
                ) : (
                  <div className="folder-list">
                    {subdirs.map((d) => (
                      <button
                        key={d.path}
                        className="folder-row"
                        onClick={() => {
                          setPathInput(d.path);
                          setBrowseDir(d.path);
                        }}
                        onDoubleClick={() => handleOpen(d.path)}
                        title={`${d.path} (클릭: 이동 · 더블클릭: 바로 열기)`}
                      >
                        <Folder size={13} />
                        <span>{d.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <label className="check-row">
                <input
                  type="checkbox"
                  checked={autoLaunchAgy}
                  onChange={(e) => setAutoLaunchAgy(e.target.checked)}
                />
                <span>새 탭에서 공식 agy 자동 실행 (기본: 순수 PowerShell)</span>
              </label>

              <div className="popover-actions">
                <button className="toolbar-btn" onClick={() => setPickerOpen(false)}>
                  취소
                </button>
                <button className="btn-primary" onClick={() => handleOpen()}>
                  <FolderPlus size={13} />
                  <span>새 탭으로 열기</span>
                </button>
              </div>
            </div>
          </>
        )}
      </nav>
    );
  }
);

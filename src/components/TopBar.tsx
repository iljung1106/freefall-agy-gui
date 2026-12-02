import React, { useEffect, useState } from 'react';
import {
  FolderOpen,
  Play,
  RotateCw,
  Sun,
  Moon,
  ChevronDown,
  PanelLeft,
} from 'lucide-react';
import type { ConversationSummary, PtySessionInfo, TokenStats } from '../types';

export type LayoutMode = 'split' | 'viewer' | 'terminal';
export type ThemeMode = 'dark' | 'light';

interface TopBarProps {
  wsConnected: boolean;
  theme: ThemeMode;
  sidebarOpen: boolean;
  activeSession: PtySessionInfo | null;
  conversations: ConversationSummary[];
  selectedConvId: string | 'auto' | 'new';
  activeConvId: string | null;
  tokenStats: TokenStats | null;
  layoutMode: LayoutMode;
  onToggleSidebar: () => void;
  onToggleTheme: () => void;
  onSelectConv: (id: string | 'auto' | 'new') => void;
  onLayoutChange: (mode: LayoutMode) => void;
  onRestartSession: (cwd: string, autoLaunchAgy: boolean) => void;
}

function formatNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export const TopBar: React.FC<TopBarProps> = React.memo(
  ({
    wsConnected,
    theme,
    sidebarOpen,
    activeSession,
    conversations,
    selectedConvId,
    activeConvId,
    tokenStats,
    layoutMode,
    onToggleSidebar,
    onToggleTheme,
    onSelectConv,
    onLayoutChange,
    onRestartSession,
  }) => {
    const [popoverOpen, setPopoverOpen] = useState(false);
    const [cwdInput, setCwdInput] = useState(activeSession?.cwd ?? '');
    const [autoLaunchAgy, setAutoLaunchAgy] = useState(false);

    useEffect(() => {
      if (!popoverOpen) return;
      setCwdInput(activeSession?.cwd ?? '');
      setAutoLaunchAgy(activeSession?.autoLaunchAgy ?? false);
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setPopoverOpen(false);
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [popoverOpen, activeSession?.cwd, activeSession?.autoLaunchAgy]);

    const handleRestart = () => {
      const target = cwdInput.trim() || activeSession?.cwd || '';
      onRestartSession(target, autoLaunchAgy);
      setPopoverOpen(false);
    };

    return (
      <header className="topbar">
        <div className="topbar-left">
          <button
            className={`toolbar-btn icon-only ${sidebarOpen ? 'active' : ''}`}
            onClick={onToggleSidebar}
            title={sidebarOpen ? '세션 사이드바 숨기기' : '세션 사이드바 열기'}
            aria-label={sidebarOpen ? '세션 사이드바 숨기기' : '세션 사이드바 열기'}
            aria-pressed={sidebarOpen}
          >
            <PanelLeft size={14} />
          </button>

          <div className="brand" title={wsConnected ? '로컬 서버 연결됨' : '연결 끊김'}>
            <span className={`status-dot ${wsConnected ? 'ok' : 'err'}`} />
            <span>freefall-agy</span>
          </div>

          <div className="hairline-v" />

          <div className="conv-select-wrap">
            <select
              className="conv-select"
              aria-label="이 탭에 연결할 대화 선택"
              value={selectedConvId}
              onChange={(e) => onSelectConv(e.target.value)}
            >
              <option value="auto">
                최신 대화 자동 추적{activeConvId ? ` · ${activeConvId.slice(0, 6)}` : ''}
              </option>
              {selectedConvId === 'new' && (
                <option value="new">새 대화 (첫 메시지 대기 중)</option>
              )}
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title} ({c.stepCount})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="topbar-center">
          <div className="segmented" role="group" aria-label="화면 구성">
            <button
              className={`segmented-btn ${layoutMode === 'viewer' ? 'active' : ''}`}
              onClick={() => onLayoutChange('viewer')}
            >
              뷰어
            </button>
            <button
              className={`segmented-btn ${layoutMode === 'split' ? 'active' : ''}`}
              onClick={() => onLayoutChange('split')}
            >
              분할
            </button>
            <button
              className={`segmented-btn ${layoutMode === 'terminal' ? 'active' : ''}`}
              onClick={() => onLayoutChange('terminal')}
            >
              터미널
            </button>
          </div>
        </div>

        <div className="topbar-right">
          {tokenStats && tokenStats.turns > 0 && (
            <div
              className="context-meter tabular"
              title={
                `현재 컨텍스트: ${tokenStats.currentContextTokens.toLocaleString()} / ${tokenStats.contextLimit.toLocaleString()} 토큰\n` +
                `세션 누적: Input ${tokenStats.inputTokens.toLocaleString()} · Cache ${tokenStats.cacheReadTokens.toLocaleString()} · Output ${tokenStats.outputTokens.toLocaleString()}\n` +
                `실제 남은 구독 쿼터(%)는 약관 안전을 위해 오른쪽 터미널에서 /usage 로 확인하세요.`
              }
            >
              <span className="context-label">
                CTX {formatNum(tokenStats.currentContextTokens)} / {formatNum(tokenStats.contextLimit)}
              </span>
              <div className="context-bar-track" aria-hidden="true">
                <div
                  className="context-bar-fill"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.max(
                        1.5,
                        (tokenStats.currentContextTokens / tokenStats.contextLimit) * 100
                      )
                    )}%`,
                  }}
                />
              </div>
              <span className="context-pct">
                {((tokenStats.currentContextTokens / tokenStats.contextLimit) * 100).toFixed(1)}%
              </span>
            </div>
          )}

          <button
            className={`toolbar-btn ${popoverOpen ? 'active' : ''}`}
            onClick={() => setPopoverOpen((v) => !v)}
            aria-expanded={popoverOpen}
            title={activeSession?.cwd || '현재 탭 세션 설정'}
          >
            <FolderOpen size={13} />
            <span className="folder-label">{activeSession?.name || '세션'}</span>
            <ChevronDown size={12} />
          </button>

          <button
            className="toolbar-btn icon-only"
            onClick={onToggleTheme}
            title={theme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환'}
            aria-label={theme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환'}
          >
            {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>

        {popoverOpen && (
          <>
            <div className="popover-backdrop" onClick={() => setPopoverOpen(false)} />
            <div className="session-popover" role="dialog" aria-label="현재 탭 세션 설정">
              <div className="popover-title">현재 탭 세션 ({activeSession?.name || '기본'})</div>

              <div className="field-group">
                <label className="field-label" htmlFor="cwd-input">
                  작업 폴더 변경 후 재시작
                </label>
                <input
                  id="cwd-input"
                  type="text"
                  className="field-input"
                  value={cwdInput}
                  onChange={(e) => setCwdInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleRestart();
                  }}
                  placeholder="C:\Projects\my-app"
                  autoFocus
                />
              </div>

              <label className="check-row">
                <input
                  type="checkbox"
                  checked={autoLaunchAgy}
                  onChange={(e) => setAutoLaunchAgy(e.target.checked)}
                />
                <span>재시작 시 공식 agy 자동 실행 (기본: 순수 PowerShell)</span>
              </label>

              <div className="popover-actions">
                <button className="toolbar-btn" onClick={() => setPopoverOpen(false)}>
                  취소
                </button>
                <button className="btn-primary" onClick={handleRestart}>
                  {activeSession?.running ? <RotateCw size={13} /> : <Play size={13} />}
                  <span>{activeSession?.running ? '현재 탭 재시작' : '세션 시작'}</span>
                </button>
              </div>

              <div className="popover-meta tabular">
                <span>실행 방식: 순정 ConPTY · 로컬 transcript 읽기 전용 (1x)</span>
                <span>
                  상태:{' '}
                  {activeSession?.running
                    ? `실행 중 (PID ${activeSession.pid})`
                    : '중지됨'}
                </span>
              </div>
            </div>
          </>
        )}
      </header>
    );
  }
);

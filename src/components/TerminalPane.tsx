import React, { useEffect, useRef, useState } from 'react';
import { Terminal as XTerm, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import {
  ImagePlus,
  Copy,
  Check,
  Trash2,
  ClipboardPaste,
} from 'lucide-react';
import type { PtySessionInfo, UploadedImage } from '../types';
import type { ThemeMode } from './TopBar';

interface TerminalPaneProps {
  session: PtySessionInfo;
  active: boolean;
  theme: ThemeMode;
  onRegisterWriter: (sessionId: string, writer: ((data: string) => void) | null) => void;
  onRegisterReset: (sessionId: string, resetFn: (() => void) | null) => void;
  onRegisterLiveReader: (sessionId: string, reader: (() => string) | null) => void;
  onSendInput: (sessionId: string, data: string) => void;
  onResize: (sessionId: string, cols: number, rows: number) => void;
  onOpenImage: (src: string, title: string, filePath?: string) => void;
}

const DARK_XTERM_THEME: ITheme = {
  background: '#0f1115',
  foreground: '#e5e7eb',
  cursor: '#6ea8fe',
  selectionBackground: 'rgba(110, 168, 254, 0.28)',
  black: '#1f232a',
  red: '#f2777a',
  green: '#6bd19c',
  yellow: '#f0c674',
  blue: '#6ea8fe',
  magenta: '#c594c5',
  cyan: '#66d9e8',
  white: '#e5e7eb',
  brightBlack: '#6b7280',
  brightRed: '#f8a5a7',
  brightGreen: '#9ae6bd',
  brightYellow: '#f7dc9b',
  brightBlue: '#9ec5fe',
  brightMagenta: '#ddb6dd',
  brightCyan: '#99e9f2',
  brightWhite: '#ffffff',
};

const LIGHT_XTERM_THEME: ITheme = {
  background: '#fafafa',
  foreground: '#1f2328',
  cursor: '#0969da',
  selectionBackground: 'rgba(9, 105, 218, 0.18)',
  black: '#24292f',
  red: '#cf222e',
  green: '#116329',
  yellow: '#9a6700',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#1a7f37',
  brightYellow: '#bf8700',
  brightBlue: '#218bff',
  brightMagenta: '#a475f9',
  brightCyan: '#3192aa',
  brightWhite: '#8c959f',
};

const PURE_BOX_LINE = /^[\s─━│┃┌┐└┘├┤┬┴┼╭╮╯╰═║▀▄█▌▐░▒▓•·]+$/;

export const TerminalPane: React.FC<TerminalPaneProps> = React.memo(
  ({
    session,
    active,
    theme,
    onRegisterWriter,
    onRegisterReset,
    onRegisterLiveReader,
    onSendInput,
    onResize,
    onOpenImage,
  }) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const termRef = useRef<XTerm | null>(null);
    const fitRef = useRef<FitAddon | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const lastOutputAtRef = useRef<number>(0);
    const lastSentSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });

    const [dragging, setDragging] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [uploadedImages, setUploadedImages] = useState<UploadedImage[]>([]);
    const [copiedPath, setCopiedPath] = useState<string | null>(null);
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [fontSize, setFontSize] = useState(14);

    const sessionId = session.id;
    const onSendInputRef = useRef(onSendInput);
    const onResizeRef = useRef(onResize);
    const pasteFromClipboardRef = useRef<() => Promise<void>>(async () => {});
    onSendInputRef.current = onSendInput;
    onResizeRef.current = onResize;

    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      const isWindows = /Win/i.test(navigator.platform || navigator.userAgent);
      const term = new XTerm({
        cursorBlink: true,
        cursorStyle: 'bar',
        cursorWidth: 2,
        fontSize: 14,
        lineHeight: 1.15,
        letterSpacing: 0,
        fontFamily:
          '"SF Mono", "JetBrains Mono", Menlo, "Cascadia Mono", Consolas, "Courier New", monospace',
        scrollback: 5000,
        windowsPty: isWindows
          ? {
              backend: 'conpty',
              buildNumber: session.windowsBuildNumber ?? 26100,
            }
          : undefined,
        theme: theme === 'light' ? LIGHT_XTERM_THEME : DARK_XTERM_THEME,
      });

      const fitAddon = new FitAddon();
      const webLinksAddon = new WebLinksAddon();
      term.loadAddon(fitAddon);
      term.loadAddon(webLinksAddon);
      term.open(el);

      termRef.current = term;
      fitRef.current = fitAddon;
      lastSentSizeRef.current = { cols: 0, rows: 0 };

      let resizeTimer: number | null = null;
      let disposed = false;

      const doFit = (force = false) => {
        if (disposed || !el.clientWidth || !el.clientHeight) return;
        try {
          fitAddon.fit();
          if (
            term.cols > 10 &&
            term.rows > 4 &&
            (force ||
              term.cols !== lastSentSizeRef.current.cols ||
              term.rows !== lastSentSizeRef.current.rows)
          ) {
            lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
            onResizeRef.current(sessionId, term.cols, term.rows);
          }
        } catch {
          // ignore layout race
        }
      };

      const scheduleFit = () => {
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => doFit(false), 60);
      };

      // Fit synchronously BEFORE registering writer so buffered scrollback replays
      // into the real viewport dimensions instead of xterm's default 80x24.
      doFit(false);

      const initialFit = () => {
        requestAnimationFrame(() => doFit(false));
      };

      if (document.fonts && document.fonts.ready) {
        void document.fonts.ready.then(initialFit);
      } else {
        initialFit();
      }

      const dataSub = term.onData((data) => {
        onSendInputRef.current(sessionId, data);
      });

      // Standard Windows Terminal / macOS / VS Code keyboard copy & paste behavior
      term.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
        if (ev.type !== 'keydown') return true;
        const mod = ev.ctrlKey || ev.metaKey;
        const key = ev.key.toLowerCase();

        // Cmd+C on macOS: copy selection only (never send ^C interrupt)
        if (ev.metaKey && !ev.ctrlKey && key === 'c') {
          if (term.hasSelection()) {
            const sel = term.getSelection();
            if (sel) {
              void navigator.clipboard.writeText(sel);
              term.clearSelection();
            }
          }
          return false;
        }

        // Ctrl+C with selection -> copy; without selection -> send ^C interrupt
        if (ev.ctrlKey && key === 'c') {
          if (ev.shiftKey || term.hasSelection()) {
            const sel = term.getSelection();
            if (sel) {
              void navigator.clipboard.writeText(sel);
              term.clearSelection();
            }
            return false;
          }
          return true;
        }

        // Ctrl+V / Cmd+V -> let browser native paste event fire (intercepted in capture phase)
        // Ctrl+Shift+V -> explicitly read clipboard (handles both image & text)
        if (mod && key === 'v') {
          if (ev.shiftKey) {
            ev.preventDefault();
            void pasteFromClipboardRef.current();
          }
          return false;
        }

        return true;
      });

      onRegisterWriter(sessionId, (chunk: string) => {
        lastOutputAtRef.current = Date.now();
        term.write(chunk);
      });

      onRegisterReset(sessionId, () => {
        lastOutputAtRef.current = 0;
        lastSentSizeRef.current = { cols: 0, rows: 0 };
        term.reset();
        // Force-sync real xterm cols/rows to the freshly restarted PTY so TUI redraws never overflow
        doFit(true);
        requestAnimationFrame(() => doFit(false));
      });

      onRegisterLiveReader(sessionId, () => {
        if (Date.now() - lastOutputAtRef.current > 6000) return '';
        const buf = term.buffer.active;
        const endY = buf.baseY + term.rows;
        const startY = Math.max(0, endY - 30);
        const collected: string[] = [];
        for (let y = startY; y < endY; y++) {
          const line = buf.getLine(y);
          if (!line) continue;
          const text = line.translateToString(true).trimEnd();
          if (!text.trim() || PURE_BOX_LINE.test(text)) continue;
          collected.push(text);
        }
        return collected.slice(-14).join('\n');
      });

      const ro = new ResizeObserver(() => {
        scheduleFit();
      });
      ro.observe(el);

      return () => {
        disposed = true;
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        onRegisterWriter(sessionId, null);
        onRegisterReset(sessionId, null);
        onRegisterLiveReader(sessionId, null);
        ro.disconnect();
        dataSub.dispose();
        term.dispose();
        termRef.current = null;
        fitRef.current = null;
      };
    }, [sessionId, onRegisterWriter, onRegisterReset, onRegisterLiveReader]);

    useEffect(() => {
      if (active && termRef.current && fitRef.current) {
        requestAnimationFrame(() => {
          try {
            fitRef.current?.fit();
            const t = termRef.current;
            if (t && t.cols > 10 && t.rows > 4) {
              if (
                t.cols !== lastSentSizeRef.current.cols ||
                t.rows !== lastSentSizeRef.current.rows
              ) {
                lastSentSizeRef.current = { cols: t.cols, rows: t.rows };
                onResizeRef.current(sessionId, t.cols, t.rows);
              }
              t.focus();
            }
          } catch {
            // ignore
          }
        });
      }
    }, [active, sessionId]);

    useEffect(() => {
      if (termRef.current) {
        termRef.current.options.theme =
          theme === 'light' ? LIGHT_XTERM_THEME : DARK_XTERM_THEME;
      }
    }, [theme]);

    useEffect(() => {
      if (termRef.current && fitRef.current) {
        termRef.current.options.fontSize = fontSize;
        try {
          fitRef.current.fit();
          const t = termRef.current;
          if (
            t.cols > 10 &&
            t.rows > 4 &&
            (t.cols !== lastSentSizeRef.current.cols ||
              t.rows !== lastSentSizeRef.current.rows)
          ) {
            lastSentSizeRef.current = { cols: t.cols, rows: t.rows };
            onResizeRef.current(sessionId, t.cols, t.rows);
          }
        } catch {
          // ignore
        }
      }
    }, [fontSize, sessionId]);

    const uploadImageFile = async (file: File) => {
      setErrorMsg(null);
      setUploading(true);
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
          reader.readAsDataURL(file);
        });

        const res = await fetch('/api/upload-image', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataUrl, filename: file.name || 'clipboard.png' }),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(err.error || '이미지 저장 실패');
        }
        const saved = (await res.json()) as UploadedImage;
        setUploadedImages((prev) => [saved, ...prev].slice(0, 12));

        onSendInput(sessionId, `"${saved.path}" `);
        termRef.current?.focus();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : '이미지 처리 오류');
      } finally {
        setUploading(false);
      }
    };

    const handleDrop = async (e: React.DragEvent) => {
      e.preventDefault();
      setDragging(false);
      const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith('image/'));
      for (const file of files) {
        await uploadImageFile(file);
      }
    };

    const handlePaste = async (e: React.ClipboardEvent) => {
      const items = Array.from(e.clipboardData.items);
      const imageItem = items.find((item) => item.type.startsWith('image/'));
      if (imageItem) {
        e.preventDefault();
        e.stopPropagation();
        const file = imageItem.getAsFile();
        if (file) {
          await uploadImageFile(file);
        }
        return;
      }

      const text = e.clipboardData.getData('text/plain');
      if (text) {
        e.preventDefault();
        e.stopPropagation();
        termRef.current?.paste(text);
        termRef.current?.focus();
      }
    };

    const handleClipboardButton = async () => {
      setErrorMsg(null);
      try {
        if (navigator.clipboard && 'read' in navigator.clipboard) {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imgType = item.types.find((t) => t.startsWith('image/'));
            if (imgType) {
              const blob = await item.getType(imgType);
              const ext = imgType.split('/')[1] || 'png';
              const file = new File([blob], `clipboard.${ext}`, { type: imgType });
              await uploadImageFile(file);
              return;
            }
          }
        }
        if (navigator.clipboard && 'readText' in navigator.clipboard) {
          const text = await navigator.clipboard.readText();
          if (text) {
            termRef.current?.paste(text);
            termRef.current?.focus();
            return;
          }
        }
        setErrorMsg('클립보드에 붙여넣을 텍스트나 이미지가 없습니다.');
      } catch {
        setErrorMsg('클립보드 접근이 거부되었습니다. 터미널에서 Ctrl+V로 붙여넣어 주세요.');
      }
    };

    pasteFromClipboardRef.current = handleClipboardButton;

    const insertPath = (img: UploadedImage) => {
      onSendInput(sessionId, `"${img.path}" `);
      termRef.current?.focus();
    };

    const copyPath = async (img: UploadedImage) => {
      await navigator.clipboard.writeText(img.path);
      setCopiedPath(img.path);
      setTimeout(() => setCopiedPath(null), 1400);
    };

    return (
      <section
        className={`pane terminal-pane ${active ? 'term-tab-active' : 'term-tab-hidden'}`}
        aria-label={`${session.name} 터미널`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setDragging(false);
        }}
        onDrop={handleDrop}
        onPasteCapture={handlePaste}
      >
        <div className="pane-header">
          <div className="term-header-left">
            <span className={`status-dot ${session.running ? 'ok' : 'err'}`} />
            <span className="pane-title">{session.name}</span>
            {session.running && session.pid && (
              <span className="pane-sub tabular">PID {session.pid}</span>
            )}
          </div>

          <div className="term-header-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={async (e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = '';
                for (const f of files) {
                  await uploadImageFile(f);
                }
              }}
            />
            <div className="font-step" role="group" aria-label="터미널 글자 크기">
              <button
                className="ghost-toggle"
                onClick={() => setFontSize((s) => Math.max(11, s - 1))}
                title="터미널 글자 작게"
              >
                A-
              </button>
              <button
                className="ghost-toggle"
                onClick={() => setFontSize((s) => Math.min(20, s + 1))}
                title="터미널 글자 크게"
              >
                A+
              </button>
            </div>
            <button
              className="ghost-toggle"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              title="이미지를 임시 저장해 터미널에 경로 삽입"
            >
              <ImagePlus size={13} />
              <span>{uploading ? '저장 중…' : '이미지'}</span>
            </button>
            <button
              className="ghost-toggle"
              onClick={handleClipboardButton}
              disabled={uploading}
              title="클립보드 텍스트 또는 이미지 붙여넣기 (Ctrl+V)"
            >
              <ClipboardPaste size={13} />
              <span>붙여넣기</span>
            </button>
            <button
              className="ghost-toggle"
              onClick={() => termRef.current?.clear()}
              title="터미널 화면 지우기"
              aria-label="터미널 화면 지우기"
            >
              <Trash2 size={13} />
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="term-banner">
            <span>{errorMsg}</span>
            <button onClick={() => setErrorMsg(null)}>닫기</button>
          </div>
        )}

        {uploadedImages.length > 0 && (
          <div className="uploaded-tray">
            <span className="tray-label">첨부</span>
            <div className="tray-items">
              {uploadedImages.map((img) => (
                <div key={img.path} className="tray-chip">
                  <img
                    src={img.url}
                    alt={img.filename}
                    onClick={() => onOpenImage(img.url, img.filename, img.path)}
                    title="클릭하여 크게 보기"
                  />
                  <button
                    className="tray-name"
                    onClick={() => insertPath(img)}
                    title={`터미널에 경로 재삽입: ${img.path}`}
                  >
                    {img.filename}
                  </button>
                  <button
                    className="tray-copy"
                    onClick={() => copyPath(img)}
                    title="경로 복사"
                    aria-label="경로 복사"
                  >
                    {copiedPath === img.path ? <Check size={11} /> : <Copy size={11} />}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="xterm-wrap" onClick={() => termRef.current?.focus()}>
          <div ref={containerRef} className="xterm-host" />
          {dragging && (
            <div className="drop-overlay">
              <ImagePlus size={28} />
              <p>이미지를 놓으면 임시 저장 후 터미널에 경로를 입력합니다</p>
              <span>자동 전송되지 않으며 확인 후 Enter를 누르시면 됩니다</span>
            </div>
          )}
        </div>
      </section>
    );
  }
);

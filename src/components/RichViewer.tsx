import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
  FileText,
  ArrowDown,
  History,
} from 'lucide-react';
import type { ArtifactItem, ConversationDetail, ParsedStep } from '../types';

const REMARK_PLUGINS = [remarkGfm];
const INITIAL_RENDER_BLOCKS = 36;
const LOAD_MORE_STEP = 36;

interface RichViewerProps {
  detail: ConversationDetail | null;
  conversationTitle?: string;
  isNewChat?: boolean;
  activeFolderName?: string;
  getLivePreview: () => string;
  onOpenImage: (src: string, title: string, filePath?: string) => void;
  onRevealPath: (filePath: string) => void;
}

type ViewerTab = 'chat' | 'images' | 'artifacts';

function formatTime(iso: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('ko-KR', {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function safeUrlTransform(url: string): string {
  if (!url) return '';
  const trimmed = url.trim();
  if (/^(?:https?:|mailto:|\/api\/|file:\/\/\/|[A-Za-z]:[\\/])/i.test(trimmed)) {
    return trimmed;
  }
  if (/^[./]/.test(trimmed)) {
    return trimmed;
  }
  return '';
}

function normalizePathForCompare(p: string): string {
  try {
    return decodeURIComponent(p.replace(/^file:\/\/\//i, ''))
      .replace(/\\/g, '/')
      .toLowerCase()
      .trim();
  } catch {
    return p.replace(/^file:\/\/\//i, '').replace(/\\/g, '/').toLowerCase().trim();
  }
}

function getEmbeddedMarkdownImages(md: string): Set<string> {
  const set = new Set<string>();
  const re = /!\[[^\]]*\]\(([^)\r\n]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    set.add(normalizePathForCompare(m[1]));
  }
  return set;
}

function getMinHeadingLevel(md: string): number {
  let min = 6;
  const lines = md.split(/\r?\n/);
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,6})\s+/);
    if (m && m[1].length < min) {
      min = m[1].length;
    }
  }
  return min;
}

const CodeBlock: React.FC<{ className?: string; children?: React.ReactNode }> = React.memo(
  ({ className, children }) => {
    const [copied, setCopied] = useState(false);
    const text = String(children ?? '').replace(/\n$/, '');
    const lang = className?.replace(/^language-/, '') ?? '';
    const isInline = !className && !text.includes('\n');

    if (isInline) {
      return <code className="inline-code">{children}</code>;
    }

    const handleCopy = async () => {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    };

    return (
      <div className="code-block">
        <div className="code-block-header">
          <span className="code-lang">{lang || 'text'}</span>
          <button className="code-copy-btn" onClick={handleCopy}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? '복사됨' : '복사'}</span>
          </button>
        </div>
        <pre>
          <code>{text}</code>
        </pre>
      </div>
    );
  }
);

interface RawTurn {
  id: string;
  kind: 'user' | 'assistant';
  createdAt: string;
  model?: string;
  userText?: string;
  content?: string;
  thinking?: string;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  toolOutputs: Array<{ content: string; truncated?: boolean }>;
  images: string[];
  tokens?: { input: number; cacheRead: number; output: number };
}

type DisplayBlock =
  | { kind: 'user'; turn: RawTurn }
  | { kind: 'work'; id: string; steps: RawTurn[] }
  | { kind: 'answer'; turn: RawTurn };

function buildDisplayBlocks(steps: ParsedStep[]): DisplayBlock[] {
  const rawTurns: RawTurn[] = [];

  for (const step of steps) {
    if (step.type === 'USER_INPUT') {
      if (!step.userText) continue;
      rawTurns.push({
        id: `u-${step.stepIndex}`,
        kind: 'user',
        createdAt: step.createdAt,
        userText: step.userText,
        toolCalls: [],
        toolOutputs: [],
        images: step.images,
      });
    } else if (step.type === 'PLANNER_RESPONSE') {
      rawTurns.push({
        id: `a-${step.stepIndex}`,
        kind: 'assistant',
        createdAt: step.createdAt,
        model: step.model,
        content: step.content,
        thinking: step.thinking,
        toolCalls: step.toolCalls ?? [],
        toolOutputs: [],
        images: step.images,
        tokens: step.tokens,
      });
    } else if (step.type === 'TOOL_OUTPUT') {
      const prev = rawTurns[rawTurns.length - 1];
      if (prev && prev.kind === 'assistant') {
        if (step.content) {
          prev.toolOutputs.push({ content: step.content, truncated: step.truncated });
        }
        if (step.images.length > 0) {
          prev.images = Array.from(new Set([...prev.images, ...step.images]));
        }
      }
    }
  }

  const blocks: DisplayBlock[] = [];
  let workBuffer: RawTurn[] = [];

  const flushWork = () => {
    if (workBuffer.length === 0) return;
    blocks.push({
      kind: 'work',
      id: `work-${workBuffer[0].id}`,
      steps: workBuffer,
    });
    workBuffer = [];
  };

  for (const turn of rawTurns) {
    if (turn.kind === 'user') {
      flushWork();
      blocks.push({ kind: 'user', turn });
    } else {
      const hasVisibleAnswer =
        Boolean(turn.content && turn.content.trim().length > 0) || turn.images.length > 0;
      if (hasVisibleAnswer) {
        flushWork();
        blocks.push({ kind: 'answer', turn });
      } else {
        workBuffer.push(turn);
      }
    }
  }
  flushWork();

  return blocks;
}

const UserTurnView: React.FC<{
  turn: RawTurn;
  onOpenImage: (src: string, title: string, filePath?: string) => void;
}> = React.memo(
  ({ turn, onOpenImage }) => (
    <article className="turn-user-row">
      <div className="turn-user-wrap">
        <div className="turn-user-meta">
          <span className="turn-user-label">User</span>
          <span className="tabular">{formatTime(turn.createdAt)}</span>
        </div>
        <div className="turn-user-bubble">
          <div className="user-text">{turn.userText}</div>
          {turn.images.length > 0 && (
            <div className="inline-img-grid">
              {turn.images.map((imgPath) => {
                const url = `/api/media?path=${encodeURIComponent(imgPath)}`;
                const name = imgPath.split(/[\\/]/).pop() ?? imgPath;
                return (
                  <button
                    key={imgPath}
                    className="inline-img-card"
                    onClick={() => onOpenImage(url, name, imgPath)}
                  >
                    <img src={url} alt={name} loading="lazy" />
                    <span>{name}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </article>
  ),
  (prev, next) =>
    prev.turn.id === next.turn.id &&
    prev.turn.userText === next.turn.userText &&
    prev.turn.images.length === next.turn.images.length &&
    prev.onOpenImage === next.onOpenImage
);

const WorkGroupView: React.FC<{
  steps: RawTurn[];
  defaultOpen: boolean;
}> = React.memo(
  ({ steps, defaultOpen }) => {
    const [open, setOpen] = useState(defaultOpen);

    useEffect(() => {
      setOpen(defaultOpen);
    }, [defaultOpen]);

    const allToolNames = useMemo(() => {
      const counts = new Map<string, number>();
      for (const s of steps) {
        for (const tc of s.toolCalls) {
          counts.set(tc.name, (counts.get(tc.name) ?? 0) + 1);
        }
      }
      return Array.from(counts.entries());
    }, [steps]);

    const totalCalls = allToolNames.reduce((acc, [, n]) => acc + n, 0);
    const summaryTools = allToolNames
      .slice(0, 4)
      .map(([name, n]) => (n > 1 ? `${name} ×${n}` : name))
      .join(', ');

    return (
      <div className="work-group">
        <button
          className="work-group-toggle"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span className="work-group-title tabular">
            작업 과정 {steps.length}단계{totalCalls > 0 ? ` · 도구 ${totalCalls}건` : ''}
          </span>
          {summaryTools && <span className="work-group-tools">{summaryTools}</span>}
        </button>

        {open && (
          <div className="work-group-body">
            {steps.map((s, idx) => (
              <div key={s.id} className="work-step-item">
                <div className="work-step-head tabular">
                  <span>단계 {idx + 1}</span>
                  <span>{formatTime(s.createdAt)}</span>
                </div>
                {s.thinking && <div className="thinking-text">{s.thinking}</div>}
                {s.toolCalls.map((tc, i) => (
                  <div key={i} className="tool-entry">
                    <div className="tool-entry-head">{tc.name}</div>
                    <pre className="tool-entry-pre">{JSON.stringify(tc.args, null, 2)}</pre>
                  </div>
                ))}
                {s.toolOutputs.map((out, i) => (
                  <div key={`out-${i}`} className="tool-entry">
                    <div className="tool-entry-head">
                      결과 #{i + 1} {out.truncated ? '(일부 생략)' : ''}
                    </div>
                    <pre className="tool-entry-pre">
                      {out.content.length > 2000
                        ? out.content.slice(0, 2000) + '\n… (생략됨)'
                        : out.content}
                    </pre>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  },
  (prev, next) =>
    prev.defaultOpen === next.defaultOpen &&
    prev.steps.length === next.steps.length &&
    prev.steps[prev.steps.length - 1]?.id === next.steps[next.steps.length - 1]?.id &&
    prev.steps[prev.steps.length - 1]?.toolOutputs.length ===
      next.steps[next.steps.length - 1]?.toolOutputs.length
);

const AnswerView: React.FC<{
  turn: RawTurn;
  showThinkingDefault: boolean;
  onOpenImage: (src: string, title: string, filePath?: string) => void;
  onRevealPath: (filePath: string) => void;
}> = React.memo(
  ({ turn, showThinkingDefault, onOpenImage, onRevealPath }) => {
    const [thinkingOpen, setThinkingOpen] = useState(showThinkingDefault);
    const [toolsOpen, setToolsOpen] = useState(false);

    useEffect(() => {
      setThinkingOpen(showThinkingDefault);
    }, [showThinkingDefault]);

    const hasTools = turn.toolCalls.length > 0 || turn.toolOutputs.length > 0;
    const minHeading = useMemo(
      () => (turn.content ? getMinHeadingLevel(turn.content) : 2),
      [turn.content]
    );

    const extraImages = useMemo(() => {
      if (turn.images.length === 0) return [];
      if (!turn.content) return turn.images;
      const embedded = getEmbeddedMarkdownImages(turn.content);
      return turn.images.filter((p) => !embedded.has(normalizePathForCompare(p)));
    }, [turn.images, turn.content]);

    const markdownComponents = useMemo<Components>(() => {
      const renderHeading = (level: number, children?: React.ReactNode) => {
        const shifted = Math.min(6, Math.max(2, level - minHeading + 2));
        if (shifted === 2) return <h2>{children}</h2>;
        if (shifted === 3) return <h3>{children}</h3>;
        if (shifted === 4) return <h4>{children}</h4>;
        if (shifted === 5) return <h5>{children}</h5>;
        return <h6>{children}</h6>;
      };

      return {
        h1: ({ children }) => renderHeading(1, children),
        h2: ({ children }) => renderHeading(2, children),
        h3: ({ children }) => renderHeading(3, children),
        h4: ({ children }) => renderHeading(4, children),
        h5: ({ children }) => renderHeading(5, children),
        h6: ({ children }) => renderHeading(6, children),
        code: ({ className, children }) => (
          <CodeBlock className={className}>{children}</CodeBlock>
        ),
        a: ({ href, children }) => {
          const rawHref = href ?? '';
          const isLocal = /^(?:file:\/\/\/|[A-Za-z]:[\\/])/i.test(rawHref);
          const cleanForExt = rawHref.replace(/#.*$/, '');
          const isLocalImage =
            isLocal && /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(cleanForExt);

          if (isLocalImage) {
            const mediaUrl = `/api/media?path=${encodeURIComponent(cleanForExt)}`;
            const label = String(children ?? cleanForExt.split(/[\\/]/).pop() ?? 'image');
            return (
              <a
                href={mediaUrl}
                title="클릭하여 이미지 확대 보기"
                onClick={(e) => {
                  e.preventDefault();
                  onOpenImage(mediaUrl, label, cleanForExt);
                }}
              >
                {children}
              </a>
            );
          }

          if (isLocal) {
            return (
              <a
                href={rawHref}
                className="local-file-link"
                title={`탐색기에서 위치 열기: ${cleanForExt}`}
                onClick={(e) => {
                  e.preventDefault();
                  onRevealPath(rawHref);
                }}
              >
                {children}
              </a>
            );
          }

          return (
            <a href={rawHref} target="_blank" rel="noreferrer">
              {children}
            </a>
          );
        },
        img: ({ src, alt }) => {
          const rawSrc = src ?? '';
          const isRemote = /^https?:\/\//i.test(rawSrc);
          const resolvedSrc = isRemote
            ? rawSrc
            : `/api/media?path=${encodeURIComponent(rawSrc)}`;
          return (
            <img
              src={resolvedSrc}
              alt={alt ?? ''}
              className="md-inline-img"
              loading="lazy"
              onClick={() =>
                onOpenImage(resolvedSrc, alt || rawSrc, isRemote ? undefined : rawSrc)
              }
            />
          );
        },
      };
    }, [minHeading, onOpenImage, onRevealPath]);

    return (
      <article className="turn-block turn-answer">
        <div className="turn-meta">
          <span className="turn-author">{turn.model || 'Antigravity'}</span>
          <span className="tabular">{formatTime(turn.createdAt)}</span>
          {turn.tokens && (
            <span className="turn-tokens tabular">
              +{turn.tokens.output.toLocaleString()} out
            </span>
          )}
        </div>

        {turn.thinking && (
          <div className="disclosure">
            <button
              className="disclosure-btn"
              onClick={() => setThinkingOpen((o) => !o)}
              aria-expanded={thinkingOpen}
            >
              {thinkingOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>Thinking</span>
            </button>
            {thinkingOpen && (
              <div className="disclosure-body">
                <div className="thinking-text">{turn.thinking}</div>
              </div>
            )}
          </div>
        )}

        {hasTools && (
          <div className="disclosure">
            <button
              className="disclosure-btn"
              onClick={() => setToolsOpen((o) => !o)}
              aria-expanded={toolsOpen}
            >
              {toolsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="tabular">
                도구 호출 {turn.toolCalls.length}건
                {turn.toolCalls.length > 0
                  ? ` · ${turn.toolCalls.map((t) => t.name).join(', ')}`
                  : ''}
              </span>
            </button>
            {toolsOpen && (
              <div className="disclosure-body">
                {turn.toolCalls.map((tc, i) => (
                  <div key={i} className="tool-entry">
                    <div className="tool-entry-head">{tc.name}</div>
                    <pre className="tool-entry-pre">{JSON.stringify(tc.args, null, 2)}</pre>
                  </div>
                ))}
                {turn.toolOutputs.map((out, i) => (
                  <div key={`out-${i}`} className="tool-entry">
                    <div className="tool-entry-head">
                      결과 #{i + 1} {out.truncated ? '(일부 생략)' : ''}
                    </div>
                    <pre className="tool-entry-pre">
                      {out.content.length > 2000
                        ? out.content.slice(0, 2000) + '\n… (생략됨)'
                        : out.content}
                    </pre>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {turn.content && (
          <div className="markdown-body">
            <ReactMarkdown
              remarkPlugins={REMARK_PLUGINS}
              urlTransform={safeUrlTransform}
              components={markdownComponents}
            >
              {turn.content}
            </ReactMarkdown>
          </div>
        )}

        {extraImages.length > 0 && (
          <div className="inline-img-grid">
            {extraImages.map((imgPath) => {
              const url = `/api/media?path=${encodeURIComponent(imgPath)}`;
              const name = imgPath.split(/[\\/]/).pop() ?? imgPath;
              return (
                <button
                  key={imgPath}
                  className="inline-img-card"
                  onClick={() => onOpenImage(url, name, imgPath)}
                >
                  <img src={url} alt={name} loading="lazy" />
                  <span>{name}</span>
                </button>
              );
            })}
          </div>
        )}
      </article>
    );
  },
  (prev, next) =>
    prev.turn.id === next.turn.id &&
    prev.turn.content === next.turn.content &&
    prev.turn.thinking === next.turn.thinking &&
    prev.turn.toolCalls.length === next.turn.toolCalls.length &&
    prev.turn.toolOutputs.length === next.turn.toolOutputs.length &&
    prev.turn.images.length === next.turn.images.length &&
    prev.showThinkingDefault === next.showThinkingDefault &&
    prev.onOpenImage === next.onOpenImage &&
    prev.onRevealPath === next.onRevealPath
);

const LiveStreamPreview: React.FC<{
  getLivePreview: () => string;
}> = React.memo(({ getLivePreview }) => {
  const [liveText, setLiveText] = useState('');
  const preRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    const tick = () => {
      const next = getLivePreview();
      setLiveText((prev) => (prev === next ? prev : next));
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [getLivePreview]);

  useEffect(() => {
    if (preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [liveText]);

  return (
    <div className="live-working-wrap" role="status" aria-live="polite">
      <div className="live-working-row">
        <span className="working-dot" />
        <span>
          Antigravity 응답 생성 중…{' '}
          {liveText
            ? '(터미널 실시간 출력 미러링 중 · 턴 완료 시 마크다운으로 전환됩니다)'
            : '(단계 완료 즉시 여기에 반영됩니다)'}
        </span>
      </div>
      {liveText && (
        <pre ref={preRef} className="live-preview-box">
          {liveText}
        </pre>
      )}
    </div>
  );
});

export const RichViewer: React.FC<RichViewerProps> = React.memo(
  ({
    detail,
    conversationTitle,
    isNewChat,
    activeFolderName,
    getLivePreview,
    onOpenImage,
    onRevealPath,
  }) => {
    const [tab, setTab] = useState<ViewerTab>('chat');
    const [showThinking, setShowThinking] = useState(false);
    const [hideWork, setHideWork] = useState(false);
    const [selectedArtifact, setSelectedArtifact] = useState<{
      name: string;
      content: string;
    } | null>(null);
    const [autoScroll, setAutoScroll] = useState(true);
    const [renderLimit, setRenderLimit] = useState(INITIAL_RENDER_BLOCKS);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const lastScrolledKeyRef = useRef('');
    const autoScrollRef = useRef(true);
    autoScrollRef.current = autoScroll;
    const scrollRafRef = useRef<number | null>(null);
    const scrollAnchorRef = useRef<{ prevHeight: number; prevTop: number } | null>(null);

    const activeConvId = detail?.conversationId ?? null;
    useEffect(() => {
      setRenderLimit(INITIAL_RENDER_BLOCKS);
      setAutoScroll(true);
      setSelectedArtifact(null);
      if (isNewChat) {
        setTab('chat');
      }
      lastScrolledKeyRef.current = '';
      scrollAnchorRef.current = null;
    }, [activeConvId, isNewChat]);

    const allBlocks = useMemo(() => {
      if (!detail) return [];
      return buildDisplayBlocks(detail.steps);
    }, [detail]);

    const visibleBlocks = useMemo(() => {
      if (!hideWork) return allBlocks;
      return allBlocks.filter((b) => b.kind !== 'work');
    }, [allBlocks, hideWork]);

    const hiddenCount = Math.max(0, visibleBlocks.length - renderLimit);
    const renderedBlocks = useMemo(
      () => (hiddenCount > 0 ? visibleBlocks.slice(-renderLimit) : visibleBlocks),
      [visibleBlocks, hiddenCount, renderLimit]
    );

    const handleLoadMore = (all = false) => {
      const el = scrollRef.current;
      if (el) {
        scrollAnchorRef.current = { prevHeight: el.scrollHeight, prevTop: el.scrollTop };
      }
      setAutoScroll(false);
      setRenderLimit((prev) => (all ? visibleBlocks.length : prev + LOAD_MORE_STEP));
    };

    useLayoutEffect(() => {
      const anchor = scrollAnchorRef.current;
      const el = scrollRef.current;
      if (!anchor || !el) return;
      scrollAnchorRef.current = null;
      const delta = el.scrollHeight - anchor.prevHeight;
      if (delta > 0) {
        el.scrollTop = anchor.prevTop + delta;
      }
    }, [renderedBlocks.length]);

    const messageCount = useMemo(
      () => allBlocks.filter((b) => b.kind === 'user' || b.kind === 'answer').length,
      [allBlocks]
    );

    const isGenerating = useMemo(() => {
      if (!detail || detail.steps.length === 0) return false;
      const last = detail.steps[detail.steps.length - 1];
      if (last.type === 'USER_INPUT' || last.type === 'TOOL_OUTPUT') return true;
      if (
        last.type === 'PLANNER_RESPONSE' &&
        (!last.content || !last.content.trim()) &&
        last.toolCalls?.length
      ) {
        return true;
      }
      return false;
    }, [detail]);

    const mdArtifacts = useMemo(
      () => (detail?.artifacts ?? []).filter((a) => a.kind === 'markdown'),
      [detail]
    );

    const contentKey = useMemo(() => {
      if (!detail) return '';
      const last = detail.steps[detail.steps.length - 1];
      return `${detail.conversationId}:${detail.steps.length}:${last?.stepIndex ?? -1}:${last?.content?.length ?? 0}`;
    }, [detail]);

    useEffect(() => {
      if (tab !== 'chat' || !autoScroll || !scrollRef.current) return;
      if (contentKey === lastScrolledKeyRef.current) return;
      lastScrolledKeyRef.current = contentKey;
      requestAnimationFrame(() => {
        if (scrollRef.current && autoScrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      });
    }, [contentKey, tab, autoScroll]);

    useEffect(() => {
      return () => {
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
        }
      };
    }, []);

    const handleScroll = () => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        const el = scrollRef.current;
        if (!el) return;
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        const nextAuto = distanceFromBottom < 90;
        if (nextAuto !== autoScrollRef.current) {
          setAutoScroll(nextAuto);
        }
      });
    };

    const openArtifact = async (art: ArtifactItem) => {
      try {
        const res = await fetch(art.url);
        if (!res.ok) return;
        const data = (await res.json()) as { name: string; content: string };
        setSelectedArtifact(data);
      } catch {
        // ignore
      }
    };

    return (
      <section className="pane viewer-pane" aria-label="대화 및 미디어 뷰어">
        <div className="pane-header">
          <div className="tab-group" role="tablist">
            <button
              role="tab"
              aria-selected={tab === 'chat'}
              className={`tab-btn ${tab === 'chat' ? 'active' : ''}`}
              onClick={() => setTab('chat')}
            >
              <span>대화</span>
              <span className="tab-count tabular">{messageCount}</span>
            </button>
            <button
              role="tab"
              aria-selected={tab === 'images'}
              className={`tab-btn ${tab === 'images' ? 'active' : ''}`}
              onClick={() => setTab('images')}
            >
              <span>이미지</span>
              <span className="tab-count tabular">{detail?.images.length ?? 0}</span>
            </button>
            <button
              role="tab"
              aria-selected={tab === 'artifacts'}
              className={`tab-btn ${tab === 'artifacts' ? 'active' : ''}`}
              onClick={() => setTab('artifacts')}
            >
              <span>아티팩트</span>
              <span className="tab-count tabular">{mdArtifacts.length}</span>
            </button>
          </div>

          {tab === 'chat' && (
            <div className="viewer-controls">
              <button
                className={`ghost-toggle ${showThinking ? 'active' : ''}`}
                onClick={() => setShowThinking((v) => !v)}
                aria-pressed={showThinking}
              >
                사고 과정
              </button>
              <button
                className={`ghost-toggle ${hideWork ? 'active' : ''}`}
                onClick={() => setHideWork((v) => !v)}
                aria-pressed={hideWork}
              >
                핵심 답변만
              </button>
            </div>
          )}
        </div>

        {tab === 'chat' && (
          <div className="viewer-body-wrap">
            <div className="viewer-scroll" ref={scrollRef} onScroll={handleScroll}>
              <div className="reading-column">
                {!detail || visibleBlocks.length === 0 ? (
                  <div className="empty-state">
                    <h1>{isNewChat ? '새 대화' : '대화를 시작해 보세요'}</h1>
                    <p>
                      {isNewChat ? (
                        <>
                          오른쪽 터미널
                          {activeFolderName ? (
                            <>
                              (<code>{activeFolderName}</code>)
                            </>
                          ) : null}
                          에서 첫 메시지를 입력하면 이 화면에 대화가 실시간으로 표시됩니다.
                        </>
                      ) : (
                        <>
                          오른쪽 터미널에서 <code>agy</code>를 실행하고 메시지를 입력하면, 로컬{' '}
                          <code>transcript.jsonl</code>을 읽어 마크다운·코드·이미지를 실시간으로
                          정리해 보여줍니다.
                        </>
                      )}
                    </p>
                  </div>
                ) : (
                  <>
                    {conversationTitle && (
                      <header className="conv-hero">
                        <h1 className="conv-title">{conversationTitle}</h1>
                        <div className="conv-subtitle tabular">
                          <span>대화 ID {detail.conversationId.slice(0, 8)}</span>
                          <span>·</span>
                          <span>메시지 {messageCount}개</span>
                          {detail.images.length > 0 && (
                            <>
                              <span>·</span>
                              <span>이미지 {detail.images.length}장</span>
                            </>
                          )}
                        </div>
                      </header>
                    )}

                    {hiddenCount > 0 && (
                      <div className="load-older-bar">
                        <button
                          className="load-older-btn"
                          onClick={() => handleLoadMore(false)}
                        >
                          <History size={13} />
                          <span className="tabular">
                            이전 대화 {hiddenCount}개 중 +{Math.min(LOAD_MORE_STEP, hiddenCount)}개 더 보기
                          </span>
                        </button>
                        {hiddenCount > LOAD_MORE_STEP && (
                          <button
                            className="load-older-btn subtle"
                            onClick={() => handleLoadMore(true)}
                          >
                            전체 보기
                          </button>
                        )}
                      </div>
                    )}

                    {renderedBlocks.map((block) => {
                      if (block.kind === 'user') {
                        return (
                          <UserTurnView
                            key={block.turn.id}
                            turn={block.turn}
                            onOpenImage={onOpenImage}
                          />
                        );
                      }

                      if (block.kind === 'work') {
                        return (
                          <WorkGroupView
                            key={block.id}
                            steps={block.steps}
                            defaultOpen={showThinking}
                          />
                        );
                      }

                      return (
                        <AnswerView
                          key={block.turn.id}
                          turn={block.turn}
                          showThinkingDefault={showThinking}
                          onOpenImage={onOpenImage}
                          onRevealPath={onRevealPath}
                        />
                      );
                    })}

                    {isGenerating && <LiveStreamPreview getLivePreview={getLivePreview} />}
                  </>
                )}
              </div>
            </div>

            {!autoScroll && visibleBlocks.length > 0 && (
              <button
                className="scroll-bottom-btn"
                onClick={() => {
                  setAutoScroll(true);
                  if (scrollRef.current) {
                    scrollRef.current.scrollTo({
                      top: scrollRef.current.scrollHeight,
                      behavior: 'smooth',
                    });
                  }
                }}
              >
                <ArrowDown size={14} />
                <span>최신 메시지로</span>
              </button>
            )}
          </div>
        )}

        {tab === 'images' && (
          <div className="viewer-scroll">
            {!detail || detail.images.length === 0 ? (
              <div className="empty-state">
                <h1>아직 이미지가 없습니다</h1>
                <p>
                  대화 중 생성·참조된 이미지나 오른쪽 터미널에 드래그·붙여넣기한 이미지가 여기에
                  모아집니다.
                </p>
              </div>
            ) : (
              <div className="gallery-grid">
                {detail.images.map((img) => (
                  <button
                    key={img.path}
                    className="gallery-card"
                    onClick={() => onOpenImage(img.url, img.name, img.path)}
                  >
                    <div className="gallery-thumb">
                      <img src={img.url} alt={img.name} loading="lazy" />
                    </div>
                    <div className="gallery-meta">
                      <div className="gallery-name" title={img.path}>
                        {img.name}
                      </div>
                      <div className="gallery-sub tabular">
                        {formatSize(img.size)} · {formatTime(img.updatedAt)}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'artifacts' && (
          <div className="viewer-scroll">
            {mdArtifacts.length === 0 ? (
              <div className="empty-state">
                <h1>아티팩트 문서가 없습니다</h1>
                <p>
                  이 대화 폴더에 마크다운 아티팩트가 생성되면 여기에서 바로 열람할 수 있습니다.
                </p>
              </div>
            ) : (
              <div className="artifacts-layout">
                <div className="artifact-list">
                  {mdArtifacts.map((art) => (
                    <button
                      key={art.path}
                      className={`artifact-row ${
                        selectedArtifact?.name === art.name ? 'active' : ''
                      }`}
                      onClick={() => openArtifact(art)}
                    >
                      <FileText size={14} />
                      <span className="artifact-name">{art.name}</span>
                      <span className="artifact-size tabular">{formatSize(art.size)}</span>
                    </button>
                  ))}
                </div>
                {selectedArtifact && (
                  <div className="artifact-preview markdown-body">
                    <ReactMarkdown
                      remarkPlugins={REMARK_PLUGINS}
                      urlTransform={safeUrlTransform}
                      components={{
                        a: ({ href, children }) => {
                          const rawHref = href ?? '';
                          if (/^(?:file:\/\/\/|[A-Za-z]:[\\/])/i.test(rawHref)) {
                            return (
                              <a
                                href={rawHref}
                                className="local-file-link"
                                title={`탐색기에서 위치 열기: ${rawHref.replace(/#.*$/, '')}`}
                                onClick={(e) => {
                                  e.preventDefault();
                                  onRevealPath(rawHref);
                                }}
                              >
                                {children}
                              </a>
                            );
                          }
                          return (
                            <a href={rawHref} target="_blank" rel="noreferrer">
                              {children}
                            </a>
                          );
                        },
                        img: ({ src, alt }) => {
                          const rawSrc = src ?? '';
                          const isRemote = /^https?:\/\//i.test(rawSrc);
                          const resolvedSrc = isRemote
                            ? rawSrc
                            : `/api/media?path=${encodeURIComponent(rawSrc)}`;
                          return (
                            <img
                              src={resolvedSrc}
                              alt={alt ?? ''}
                              className="md-inline-img"
                              loading="lazy"
                              onClick={() =>
                                onOpenImage(
                                  resolvedSrc,
                                  alt || rawSrc,
                                  isRemote ? undefined : rawSrc
                                )
                              }
                            />
                          );
                        },
                      }}
                    >
                      {selectedArtifact.content}
                    </ReactMarkdown>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    );
  }
);

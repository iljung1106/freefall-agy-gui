import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import chokidar, { type FSWatcher } from 'chokidar';
import { isImageFile, normalizeLocalPath } from './mediaHandler.js';
import type {
  ArtifactItem,
  ConversationDetail,
  ConversationSummary,
  ParsedStep,
  TokenStats,
  ToolCallItem,
} from './types.js';

interface RawTranscriptEntry {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  thinking?: string;
  content?: string;
  tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
  truncated_fields?: string[];
  media?: Array<{ mime_type?: string; uri?: string }>;
}

export interface TranscriptDelta {
  conversationId: string;
  appendSteps: ParsedStep[];
  newImages: ArtifactItem[];
  artifacts?: ArtifactItem[];
  tokenStats: TokenStats;
}

export function getDefaultBrainDir(): string {
  if (process.env.AGY_BRAIN_DIR) {
    return path.resolve(process.env.AGY_BRAIN_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
}

function getTranscriptPath(brainDir: string, conversationId: string): string {
  return path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

function getFullTranscriptPath(brainDir: string, conversationId: string): string {
  return path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function needsFullHydration(entry: RawTranscriptEntry): boolean {
  if (entry.type !== 'PLANNER_RESPONSE' && entry.type !== 'USER_INPUT') return false;
  if (!Array.isArray(entry.truncated_fields) || entry.truncated_fields.length === 0) return false;
  return entry.truncated_fields.some((f) => f === 'content' || f === 'thinking');
}

/**
 * Streaming line-offset cursor for transcript_full.jsonl.
 * Uses native Buffer.indexOf(10) to skip intermediate lines without decoding or JSON-parsing them,
 * and opens/closes the file descriptor per sync() batch so files are never held locked.
 */
class FullTranscriptCursor {
  private filePath: string;
  private byteOffset = 0;
  private lineIndex = 0;
  private fd: number | null = null;
  private chunkBuf = Buffer.allocUnsafe(65536);

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  open(): boolean {
    if (this.fd !== null) return true;
    try {
      this.fd = fs.openSync(this.filePath, 'r');
      return true;
    } catch {
      this.fd = null;
      return false;
    }
  }

  close(): void {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = null;
    }
  }

  readLineAt(targetLineIdx: number): RawTranscriptEntry | null {
    if (this.fd === null) return null;
    if (targetLineIdx < this.lineIndex) {
      this.byteOffset = 0;
      this.lineIndex = 0;
    }

    // 1. Skip forward using fast Buffer.indexOf(0x0a) until lineIndex === targetLineIdx
    while (this.lineIndex < targetLineIdx) {
      const bytesRead = fs.readSync(this.fd, this.chunkBuf, 0, this.chunkBuf.length, this.byteOffset);
      if (bytesRead <= 0) return null;
      let pos = 0;
      while (this.lineIndex < targetLineIdx && pos < bytesRead) {
        const nl = this.chunkBuf.indexOf(10, pos);
        if (nl === -1 || nl >= bytesRead) {
          pos = bytesRead;
          break;
        }
        this.lineIndex++;
        pos = nl + 1;
      }
      this.byteOffset += pos;
    }

    // 2. Read the single target line up to its terminating newline
    const pieces: Buffer[] = [];
    let scanOffset = this.byteOffset;
    const MAX_LINE_BYTES = 16 * 1024 * 1024;
    let totalBytes = 0;

    while (totalBytes < MAX_LINE_BYTES) {
      const bytesRead = fs.readSync(this.fd, this.chunkBuf, 0, this.chunkBuf.length, scanOffset);
      if (bytesRead <= 0) {
        // Line is not yet newline-terminated (possibly still flushing); retry on next tick
        return null;
      }
      const nl = this.chunkBuf.indexOf(10, 0);
      if (nl !== -1 && nl < bytesRead) {
        pieces.push(Buffer.from(this.chunkBuf.subarray(0, nl)));
        this.byteOffset = scanOffset + nl + 1;
        this.lineIndex++;
        const raw = Buffer.concat(pieces).toString('utf8').trim();
        if (!raw) return null;
        try {
          return JSON.parse(raw) as RawTranscriptEntry;
        } catch {
          return null;
        }
      }
      pieces.push(Buffer.from(this.chunkBuf.subarray(0, bytesRead)));
      scanOffset += bytesRead;
      totalBytes += bytesRead;
    }
    return null;
  }

  hydrate(targetLineIdx: number, entry: RawTranscriptEntry): boolean {
    if (!this.open()) return false;
    let candidate = this.readLineAt(targetLineIdx);
    if (!candidate) return false;

    // Tolerate minor line drift if a stray blank line ever appears
    let probes = 0;
    while (
      entry.step_index !== undefined &&
      candidate.step_index !== undefined &&
      candidate.step_index < entry.step_index &&
      probes < 5
    ) {
      const next = this.readLineAt(this.lineIndex);
      if (!next) break;
      candidate = next;
      probes++;
    }

    if (
      entry.step_index !== undefined &&
      candidate.step_index !== undefined &&
      candidate.step_index !== entry.step_index
    ) {
      return false;
    }

    if (typeof candidate.content === 'string') {
      entry.content = candidate.content;
    }
    if (typeof candidate.thinking === 'string') {
      entry.thinking = candidate.thinking;
    }
    if (Array.isArray(entry.truncated_fields)) {
      entry.truncated_fields = entry.truncated_fields.filter(
        (f) => f !== 'content' && f !== 'thinking'
      );
    }
    return true;
  }
}

function extractUserRequest(rawContent: string): string {
  const match = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) {
    return match[1].trim();
  }
  return rawContent
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim();
}

const IMG_EXT_PATTERN = '(?:png|jpe?g|gif|webp|svg|bmp|avif)';
const HAS_IMG_EXT_RE = new RegExp(`\\.${IMG_EXT_PATTERN}\\b`, 'i');

const MAX_TOOL_OUTPUT_CHARS = 2600;
const MAX_TOOL_ARG_STR_CHARS = 1600;

function trimToolArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length > MAX_TOOL_ARG_STR_CHARS) {
      out[k] = `${v.slice(0, MAX_TOOL_ARG_STR_CHARS)}\n… (${v.length.toLocaleString()}자 중 일부 생략)`;
    } else if (Array.isArray(v) && v.length > 30) {
      out[k] = [...v.slice(0, 30), `… (+${v.length - 30} items)`];
    } else {
      out[k] = v;
    }
  }
  return out;
}

const IMAGE_PATH_REGEXES = [
  new RegExp(`!\\[[^\\]]*\\]\\(([^)\\r\\n]+\\.${IMG_EXT_PATTERN})\\)`, 'gi'),
  new RegExp(`\\[[^\\]]*\\]\\((file:\\/\\/\\/[^)\\r\\n]+\\.${IMG_EXT_PATTERN})\\)`, 'gi'),
  new RegExp(`file:\\/\\/\\/([^\\s)"'\`<>]+\\.${IMG_EXT_PATTERN})`, 'gi'),
  new RegExp(`["'\`]([A-Za-z]:[\\\\/][^"'\`\\r\\n<>|*?]+\\.${IMG_EXT_PATTERN})["'\`]`, 'gi'),
  new RegExp(`([A-Za-z]:[\\\\/][^\\r\\n"'<>|*?]+\\.${IMG_EXT_PATTERN})`, 'gi'),
  new RegExp(
    `["'\`](/(?:Users|home|var|private|tmp|Volumes|mnt|opt)/[^"'\`\\r\\n<>|*?]+\\.${IMG_EXT_PATTERN})["'\`]`,
    'gi'
  ),
];

function tryResolveExistingImage(candidate: string, baseDirs: string[]): string | null {
  if (!candidate || /^https?:\/\//i.test(candidate)) return null;

  const unescaped = candidate.replace(/\\\\/g, '\\');
  const normalized = normalizeLocalPath(unescaped);

  if (isImageFile(normalized)) {
    try {
      if (fs.statSync(normalized).isFile()) {
        return normalized;
      }
    } catch {
      // try relative fallback
    }
  }

  if (!path.isAbsolute(normalized)) {
    for (const base of baseDirs) {
      if (!base) continue;
      const joined = path.resolve(base, normalized);
      if (isImageFile(joined)) {
        try {
          if (fs.statSync(joined).isFile()) {
            return joined;
          }
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

function extractExistingImages(text: string, baseDirs: string[]): string[] {
  if (!text || !HAS_IMG_EXT_RE.test(text)) return [];
  const found = new Set<string>();

  for (const regex of IMAGE_PATH_REGEXES) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const resolved = tryResolveExistingImage(m[1], baseDirs);
      if (resolved) found.add(resolved);
    }
  }
  return Array.from(found);
}

function estimateContextLimit(model?: string): number {
  const m = (model ?? '').toLowerCase();
  if (m.includes('claude')) return 200_000;
  if (m.includes('gpt-4o')) return 128_000;
  return 1_000_000;
}

function scanConversationArtifacts(brainDir: string, conversationId: string): ArtifactItem[] {
  const convDir = path.join(brainDir, conversationId);
  const items: ArtifactItem[] = [];

  const scanDir = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          const ext = path.extname(entry.name).toLowerCase();
          const kind: ArtifactItem['kind'] = isImageFile(fullPath)
            ? 'image'
            : ext === '.md'
              ? 'markdown'
              : 'other';

          if (kind === 'image' || kind === 'markdown') {
            items.push({
              name: path.relative(convDir, fullPath).replace(/\\/g, '/'),
              path: fullPath,
              kind,
              size: stat.size,
              updatedAt: stat.mtime.toISOString(),
              url:
                kind === 'image'
                  ? `/api/media?path=${encodeURIComponent(fullPath)}`
                  : `/api/artifact?path=${encodeURIComponent(fullPath)}`,
            });
          }
        } catch {
          // skip
        }
      }
    }
  };

  scanDir(convDir, 0);
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return items;
}

function parseEntryLine(
  entry: RawTranscriptEntry,
  fallbackIndex: number,
  baseDirs: string[],
  tokenStats: TokenStats
): ParsedStep {
  const rawType = entry.type ?? 'OTHER';
  let normalizedType: ParsedStep['type'] = 'OTHER';
  if (rawType === 'USER_INPUT') normalizedType = 'USER_INPUT';
  else if (rawType === 'PLANNER_RESPONSE') normalizedType = 'PLANNER_RESPONSE';
  else if (rawType === 'GENERIC') normalizedType = 'TOOL_OUTPUT';

  const content = typeof entry.content === 'string' ? entry.content : undefined;
  const userText =
    normalizedType === 'USER_INPUT' && content ? extractUserRequest(content) : undefined;

  const rawToolCalls: ToolCallItem[] | undefined = Array.isArray(entry.tool_calls)
    ? entry.tool_calls
        .filter((tc) => typeof tc?.name === 'string')
        .map((tc) => ({
          name: tc.name as string,
          args: tc.args && typeof tc.args === 'object' ? tc.args : {},
        }))
    : undefined;

  if (normalizedType === 'PLANNER_RESPONSE') {
    const input = Number(entry.input_tokens ?? 0);
    const cacheRead = Number(entry.cache_read_tokens ?? 0);
    const output = Number(entry.output_tokens ?? 0);
    tokenStats.inputTokens += input;
    tokenStats.cacheReadTokens += cacheRead;
    tokenStats.outputTokens += output;
    tokenStats.turns += 1;
    if (input + cacheRead + output > 0) {
      tokenStats.currentContextTokens = input + cacheRead + output;
    }
    if (entry.model) {
      tokenStats.lastModel = entry.model;
      tokenStats.contextLimit = estimateContextLimit(entry.model);
    }
  }

  const mediaImages: string[] = [];
  if (Array.isArray(entry.media)) {
    for (const m of entry.media) {
      if (typeof m?.uri === 'string') {
        const resolved = tryResolveExistingImage(m.uri, baseDirs);
        if (resolved) mediaImages.push(resolved);
      }
    }
  }

  const toolCallsJson =
    rawToolCalls && rawToolCalls.length > 0 ? JSON.stringify(rawToolCalls) : '';

  const imageCandidates = [
    ...mediaImages,
    ...(userText ? extractExistingImages(userText, baseDirs) : []),
    ...(content ? extractExistingImages(content, baseDirs) : []),
    ...(toolCallsJson ? extractExistingImages(toolCallsJson, baseDirs) : []),
  ];

  // Trim oversized TOOL_OUTPUT and tool call string arguments AFTER image extraction
  // so WebSocket payloads and browser RAM stay compact on long coding sessions.
  const toolCalls: ToolCallItem[] | undefined = rawToolCalls
    ? rawToolCalls.map((tc) => ({
        name: tc.name,
        args: trimToolArgs(tc.args),
      }))
    : undefined;

  let storedContent = normalizedType === 'USER_INPUT' ? undefined : content;
  let wasTruncated =
    Array.isArray(entry.truncated_fields) && entry.truncated_fields.length > 0;

  if (
    normalizedType === 'TOOL_OUTPUT' &&
    storedContent &&
    storedContent.length > MAX_TOOL_OUTPUT_CHARS
  ) {
    storedContent = `${storedContent.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… (${storedContent.length.toLocaleString()}자 중 일부 생략)`;
    wasTruncated = true;
  }

  return {
    stepIndex: entry.step_index ?? fallbackIndex,
    source: entry.source ?? 'UNKNOWN',
    type: normalizedType,
    status: entry.status ?? 'DONE',
    createdAt: entry.created_at ?? '',
    model: entry.model,
    userText,
    content: storedContent,
    thinking:
      typeof entry.thinking === 'string' && entry.thinking.trim()
        ? entry.thinking.trim()
        : undefined,
    toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
    truncated: wasTruncated,
    tokens:
      normalizedType === 'PLANNER_RESPONSE'
        ? {
            input: Number(entry.input_tokens ?? 0),
            cacheRead: Number(entry.cache_read_tokens ?? 0),
            output: Number(entry.output_tokens ?? 0),
          }
        : undefined,
    images: Array.from(new Set(imageCandidates)),
  };
}

interface PendingHydrationItem {
  lineIndex: number;
  arrIndex: number;
  rawEntry: RawTranscriptEntry;
}

interface IncrementalState {
  conversationId: string;
  byteOffset: number;
  compactLineCount: number;
  leftover: string;
  steps: ParsedStep[];
  tokenStats: TokenStats;
  imageMap: Map<string, ArtifactItem>;
  artifacts: ArtifactItem[];
  lastDirMtimeMs: number;
  fullCursor: FullTranscriptCursor;
  pendingHydration: PendingHydrationItem[];
}

class IncrementalConversationReader {
  private state: IncrementalState | null = null;
  private brainDir: string;

  constructor(brainDir: string) {
    this.brainDir = brainDir;
  }

  reset(): void {
    this.state = null;
  }

  hasPendingHydration(): boolean {
    return Boolean(this.state && this.state.pendingHydration.length > 0);
  }

  getDetail(conversationId: string, workspaceCwd?: string): ConversationDetail | null {
    const res = this.sync(conversationId, workspaceCwd);
    if (!res) return null;
    return res.detail;
  }

  sync(
    conversationId: string,
    workspaceCwd?: string
  ): {
    mode: 'full' | 'delta' | 'noop';
    detail: ConversationDetail;
    delta?: TranscriptDelta;
  } | null {
    const transcriptPath = getTranscriptPath(this.brainDir, conversationId);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(transcriptPath);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }

    const convDir = path.join(this.brainDir, conversationId);
    const baseDirs = [convDir, workspaceCwd ?? ''].filter(Boolean);
    let dirMtimeMs = 0;
    try {
      dirMtimeMs = fs.statSync(convDir).mtimeMs;
    } catch {
      // ignore
    }

    const needsFullReset =
      !this.state ||
      this.state.conversationId !== conversationId ||
      stat.size < this.state.byteOffset;

    if (needsFullReset) {
      this.state = {
        conversationId,
        byteOffset: 0,
        compactLineCount: 0,
        leftover: '',
        steps: [],
        tokenStats: {
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          turns: 0,
          currentContextTokens: 0,
          contextLimit: 1_000_000,
          lastModel: undefined,
        },
        imageMap: new Map<string, ArtifactItem>(),
        artifacts: [],
        lastDirMtimeMs: -1,
        fullCursor: new FullTranscriptCursor(getFullTranscriptPath(this.brainDir, conversationId)),
        pendingHydration: [],
      };
    }

    const st = this.state!;
    const appendedSteps: ParsedStep[] = [];
    const newImages: ArtifactItem[] = [];
    let hydratedPreviousStep = false;

    const registerImage = (imgPath: string) => {
      const key = imgPath.toLowerCase();
      if (st.imageMap.has(key)) return;
      try {
        const imgStat = fs.statSync(imgPath);
        if (!imgStat.isFile()) return;
        const item: ArtifactItem = {
          name: path.basename(imgPath),
          path: imgPath,
          kind: 'image',
          size: imgStat.size,
          updatedAt: imgStat.mtime.toISOString(),
          url: `/api/media?path=${encodeURIComponent(imgPath)}`,
        };
        st.imageMap.set(key, item);
        newImages.push(item);
      } catch {
        // ignore
      }
    };

    try {
      // Retry any previously truncated steps whose full line wasn't flushed yet
      if (st.pendingHydration.length > 0) {
        const stillPending: PendingHydrationItem[] = [];
        for (const item of st.pendingHydration) {
          if (st.fullCursor.hydrate(item.lineIndex, item.rawEntry)) {
            const dummyStats: TokenStats = { ...st.tokenStats };
            const reparsed = parseEntryLine(item.rawEntry, item.arrIndex, baseDirs, dummyStats);
            st.steps[item.arrIndex] = reparsed;
            reparsed.images.forEach(registerImage);
            hydratedPreviousStep = true;
          } else {
            stillPending.push(item);
          }
        }
        st.pendingHydration = stillPending;
      }

      // Read ONLY newly appended bytes since st.byteOffset
      if (stat.size > st.byteOffset) {
        const bytesToRead = stat.size - st.byteOffset;
        const buf = Buffer.allocUnsafe(bytesToRead);
        const fd = fs.openSync(transcriptPath, 'r');
        try {
          const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, st.byteOffset);
          st.byteOffset += bytesRead;
          const chunkStr = st.leftover + buf.subarray(0, bytesRead).toString('utf8');
          const endsWithNewline = chunkStr.endsWith('\n');
          const lines = chunkStr.split(/\r?\n/);

          // Hold back trailing partial line unless file ended with newline
          if (!endsWithNewline) {
            st.leftover = lines.pop() ?? '';
          } else {
            st.leftover = '';
          }

          for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (!trimmed) continue;
            try {
              const entry = JSON.parse(trimmed) as RawTranscriptEntry;
              const currentLineIdx = st.compactLineCount;
              st.compactLineCount++;

              let hydrationPending = false;
              if (needsFullHydration(entry)) {
                const ok = st.fullCursor.hydrate(currentLineIdx, entry);
                if (!ok) {
                  hydrationPending = true;
                }
              }

              const arrIndex = st.steps.length;
              const parsed = parseEntryLine(entry, arrIndex, baseDirs, st.tokenStats);
              st.steps.push(parsed);
              appendedSteps.push(parsed);
              parsed.images.forEach(registerImage);

              if (hydrationPending) {
                st.pendingHydration.push({
                  lineIndex: currentLineIdx,
                  arrIndex,
                  rawEntry: entry,
                });
              }
            } catch {
              // If last line was still flushing mid-write, keep in leftover
              if (i === lines.length - 1) {
                st.leftover = lines[i];
              }
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    } finally {
      st.fullCursor.close();
    }

    let artifactsChanged = false;
    if (dirMtimeMs !== st.lastDirMtimeMs) {
      st.lastDirMtimeMs = dirMtimeMs;
      st.artifacts = scanConversationArtifacts(this.brainDir, conversationId);
      for (const art of st.artifacts) {
        if (art.kind === 'image') registerImage(art.path);
      }
      artifactsChanged = true;
    }

    const detail: ConversationDetail = {
      conversationId,
      steps: st.steps,
      artifacts: st.artifacts,
      images: Array.from(st.imageMap.values()).sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt)
      ),
      tokenStats: { ...st.tokenStats },
    };

    if (needsFullReset || hydratedPreviousStep) {
      return { mode: 'full', detail };
    }

    if (appendedSteps.length === 0 && newImages.length === 0 && !artifactsChanged) {
      return { mode: 'noop', detail };
    }

    return {
      mode: 'delta',
      detail,
      delta: {
        conversationId,
        appendSteps: appendedSteps,
        newImages,
        artifacts: artifactsChanged ? st.artifacts : undefined,
        tokenStats: { ...st.tokenStats },
      },
    };
  }
}

export function parseConversation(
  brainDir: string,
  conversationId: string,
  workspaceCwd?: string
): ConversationDetail | null {
  const reader = new IncrementalConversationReader(brainDir);
  return reader.getDetail(conversationId, workspaceCwd);
}

function isTooBroadDir(dir: string): boolean {
  const normalized = path.resolve(dir).replace(/[\\/]+$/, '');
  const home = path.resolve(os.homedir()).replace(/[\\/]+$/, '');
  if (!normalized || normalized === '/' || normalized === home) return true;
  if (normalized === '/Users' || normalized === '/home' || normalized === '/Volumes') return true;
  if (/^[A-Za-z]:$/.test(normalized)) return true;
  return false;
}

function findProjectRoot(filePath: string): string | undefined {
  try {
    const resolved = path.resolve(filePath);
    let dir: string;
    if (fs.existsSync(resolved)) {
      dir = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    } else {
      const parent = path.dirname(resolved);
      if (fs.existsSync(parent) && fs.statSync(parent).isDirectory()) {
        dir = parent;
      } else {
        return undefined;
      }
    }

    let current = dir;
    for (let i = 0; i < 6; i++) {
      if (isTooBroadDir(current)) break;
      if (
        fs.existsSync(path.join(current, '.git')) ||
        fs.existsSync(path.join(current, 'package.json')) ||
        fs.existsSync(path.join(current, 'Cargo.toml')) ||
        fs.existsSync(path.join(current, 'pyproject.toml'))
      ) {
        return current;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return fs.existsSync(dir) && !isTooBroadDir(dir) ? dir : undefined;
  } catch {
    return undefined;
  }
}

function isIgnoredSystemPath(p: string): boolean {
  const lower = p.replace(/\\/g, '/').toLowerCase();
  return (
    lower.includes('/.gemini/') ||
    lower.includes('/.agents/') ||
    lower.includes('/.freefall-agy-gui/') ||
    lower.includes('/appdata/local/temp/') ||
    lower.includes('/windows/') ||
    lower.startsWith('/var/folders/') ||
    lower.startsWith('/private/var/folders/') ||
    lower.startsWith('/tmp/') ||
    lower.startsWith('/private/tmp/') ||
    lower.startsWith('/var/tmp/') ||
    lower.startsWith('/usr/') ||
    lower.startsWith('/bin/') ||
    lower.startsWith('/sbin/') ||
    lower.startsWith('/system/') ||
    lower.startsWith('/library/') ||
    lower.startsWith('/opt/homebrew/')
  );
}

function detectWorkspaceFromTranscript(transcriptPath: string, fileSize: number): string | undefined {
  try {
    // Inspect head (64KB) and tail (128KB) for workspaceUris, tool Path args, or file:/// links
    const fd = fs.openSync(transcriptPath, 'r');
    let sample = '';
    try {
      const headLen = Math.min(fileSize, 65536);
      const headBuf = Buffer.allocUnsafe(headLen);
      fs.readSync(fd, headBuf, 0, headLen, 0);
      sample = headBuf.toString('utf8');

      if (fileSize > 65536) {
        const tailLen = Math.min(fileSize - 65536, 131072);
        const tailBuf = Buffer.allocUnsafe(tailLen);
        fs.readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);
        sample += '\n' + tailBuf.toString('utf8');
      }
    } finally {
      fs.closeSync(fd);
    }

    // 1. Explicit workspaceUris (raw or JSON-escaped inside tool output)
    const uriMatch = sample.match(/\\?"workspaceUris\\?"\s*:\s*\[\s*(?:\\n|\s)*\\?"(file:\/\/\/[^"\\\r\n]+)/i);
    if (uriMatch) {
      const resolved = normalizeLocalPath(uriMatch[1]);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    }

    // 2. Collect candidate local paths from tool Path args and file:/// links (Windows + POSIX)
    const pathCounts = new Map<string, number>();
    const recordCandidate = (raw: string) => {
      const cleaned = raw
        .replace(/\\"/g, '')
        .replace(/\\\\/g, '\\')
        .replace(/#.*$/, '')
        .replace(/[.,;:]+$/, '')
        .trim();
      const candidate = normalizeLocalPath(cleaned);
      if (isIgnoredSystemPath(candidate)) return;
      const root = findProjectRoot(candidate);
      if (root && !isIgnoredSystemPath(root)) {
        pathCounts.set(root, (pathCounts.get(root) ?? 0) + 1);
      }
    };

    // Windows tool path args (handles double-escaped \"D:\\\\...\"!)
    const winPathRe =
      /\\?"(?:Path|AbsolutePath|TargetFile|SearchPath|DirectoryPath|Cwd)\\?"\s*:\s*(?:\\")?"([A-Za-z]:[^"\r\n]+?)"/g;
    let m: RegExpExecArray | null;
    while ((m = winPathRe.exec(sample)) !== null) {
      recordCandidate(m[1]);
    }

    // POSIX (macOS / Linux) tool path args
    const posixPathRe =
      /\\?"(?:Path|AbsolutePath|TargetFile|SearchPath|DirectoryPath|Cwd)\\?"\s*:\s*\\?"(\/[^"\\\r\n]+?)\\?"/g;
    while ((m = posixPathRe.exec(sample)) !== null) {
      recordCandidate(m[1]);
    }

    // file:/// links (both Windows file:///D:/... and POSIX file:///Users/...)
    const fileUriRe =
      /file:\/\/\/((?:[A-Za-z]:\/|[^"'\\)\s\r\n<>\/][^"'\\)\s\r\n<>]*\/)[^"'\\)\s\r\n<>]+)/gi;
    while ((m = fileUriRe.exec(sample)) !== null) {
      recordCandidate(`file:///${m[1]}`);
    }

    let best: string | undefined;
    let bestCount = 0;
    for (const [root, count] of pathCounts.entries()) {
      if (count > bestCount) {
        best = root;
        bestCount = count;
      }
    }
    return best;
  } catch {
    return undefined;
  }
}

interface SummaryCacheEntry {
  mtimeMs: number;
  size: number;
  countedBytes: number;
  lineCount: number;
  convDirMtimeMs: number;
  hasArtifacts: boolean;
  mappedWorkspace?: string;
  summary: ConversationSummary | null;
}

const summaryCache = new Map<string, SummaryCacheEntry>();

function countNewlinesRange(filePath: string, startOffset: number, totalSize: number): number {
  if (totalSize <= startOffset) return 0;
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(Math.min(65536, totalSize - startOffset));
  let offset = startOffset;
  let nl = 0;
  try {
    while (offset < totalSize) {
      const toRead = Math.min(buf.length, totalSize - offset);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 10) nl++;
      }
      offset += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }
  return nl;
}

function summarizeConversation(
  brainDir: string,
  conversationId: string,
  mappedWorkspace?: string
): ConversationSummary | null {
  const transcriptPath = getTranscriptPath(brainDir, conversationId);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    summaryCache.delete(conversationId);
    return null;
  }

  const cached = summaryCache.get(conversationId);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.mappedWorkspace === mappedWorkspace
  ) {
    return cached.summary;
  }

  // Fast incremental refresh when an already-known conversation simply grew
  if (cached && stat.size >= cached.countedBytes) {
    if (cached.summary === null) {
      // Subagent log remains a subagent log
      cached.mtimeMs = stat.mtimeMs;
      cached.size = stat.size;
      cached.countedBytes = stat.size;
      cached.mappedWorkspace = mappedWorkspace;
      return null;
    }

    const addedLines = countNewlinesRange(transcriptPath, cached.countedBytes, stat.size);
    const totalLines = cached.lineCount + addedLines;

    let convDirMtimeMs = cached.convDirMtimeMs;
    let hasArtifacts = cached.hasArtifacts;
    try {
      const nextDirMtime = fs.statSync(path.join(brainDir, conversationId)).mtimeMs;
      if (nextDirMtime !== convDirMtimeMs) {
        convDirMtimeMs = nextDirMtime;
        hasArtifacts = scanConversationArtifacts(brainDir, conversationId).length > 0;
      }
    } catch {
      // ignore
    }

    const workspacePath =
      mappedWorkspace ||
      cached.summary.workspacePath ||
      detectWorkspaceFromTranscript(transcriptPath, stat.size);

    const updated: ConversationSummary = {
      ...cached.summary,
      updatedAt: stat.mtime.toISOString(),
      stepCount: Math.max(1, totalLines),
      hasArtifacts,
      workspacePath,
    };

    summaryCache.set(conversationId, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      countedBytes: stat.size,
      lineCount: totalLines,
      convDirMtimeMs,
      hasArtifacts,
      mappedWorkspace,
      summary: updated,
    });
    return updated;
  }

  let title = conversationId.slice(0, 8);
  let createdAt = stat.birthtime.toISOString();
  let model: string | undefined;
  let lineCount = 0;
  let isSubagent = false;
  let sawFirstEntry = false;

  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const chunk = Buffer.alloc(Math.min(stat.size, 32768));
    fs.readSync(fd, chunk, 0, chunk.length, 0);
    fs.closeSync(fd);

    const headLines = chunk.toString('utf8').split(/\r?\n/);
    for (const line of headLines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as RawTranscriptEntry;
        if (!sawFirstEntry) {
          sawFirstEntry = true;
          if (entry.type === 'SYSTEM_MESSAGE' || entry.source === 'SYSTEM') {
            isSubagent = true;
            break;
          }
        }
        if (entry.created_at && !createdAt) createdAt = entry.created_at;
        if (entry.type === 'USER_INPUT' && entry.content && title === conversationId.slice(0, 8)) {
          const req = extractUserRequest(entry.content).replace(/\s+/g, ' ').trim();
          if (req) {
            title = req.length > 72 ? req.slice(0, 72) + '…' : req;
          }
          if (entry.created_at) createdAt = entry.created_at;
        }
        if (entry.model && !model) {
          model = entry.model;
        }
      } catch {
        // ignore partial trailing line
      }
    }

    if (isSubagent) {
      summaryCache.set(conversationId, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        countedBytes: stat.size,
        lineCount: 0,
        convDirMtimeMs: 0,
        hasArtifacts: false,
        mappedWorkspace,
        summary: null,
      });
      return null;
    }

    lineCount = countNewlinesRange(transcriptPath, 0, stat.size);
  } catch {
    // fallback
  }

  let convDirMtimeMs = 0;
  try {
    convDirMtimeMs = fs.statSync(path.join(brainDir, conversationId)).mtimeMs;
  } catch {
    // ignore
  }
  const hasArtifacts = scanConversationArtifacts(brainDir, conversationId).length > 0;
  const workspacePath =
    mappedWorkspace || detectWorkspaceFromTranscript(transcriptPath, stat.size);

  const summary: ConversationSummary = {
    id: conversationId,
    title,
    updatedAt: stat.mtime.toISOString(),
    createdAt,
    stepCount: Math.max(1, lineCount),
    model,
    hasArtifacts,
    workspacePath,
  };

  summaryCache.set(conversationId, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    countedBytes: stat.size,
    lineCount,
    convDirMtimeMs,
    hasArtifacts,
    mappedWorkspace,
    summary,
  });

  return summary;
}

export function listConversations(
  brainDir: string,
  limit = 60,
  getMappedWorkspace?: (id: string) => string | undefined
): ConversationSummary[] {
  if (!fs.existsSync(brainDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: Array<{ id: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const tPath = getTranscriptPath(brainDir, entry.name);
    try {
      const stat = fs.statSync(tPath);
      if (stat.isFile()) {
        candidates.push({ id: entry.name, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // skip
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const top = candidates.slice(0, limit);

  const summaries: ConversationSummary[] = [];
  for (const c of top) {
    const mapped = getMappedWorkspace ? getMappedWorkspace(c.id) : undefined;
    const summary = summarizeConversation(brainDir, c.id, mapped);
    if (summary) summaries.push(summary);
  }
  return summaries;
}

export class TranscriptWatcher extends EventEmitter {
  private brainDir: string;
  private getWorkspaceCwd: () => string | undefined;
  private getMappedWorkspace?: (id: string) => string | undefined;
  private reader: IncrementalConversationReader;
  private watchedConvId: string | null = null;
  private convWatcher: FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private activeStatTimer: NodeJS.Timeout | null = null;
  private lastLatestSignature = '';
  private lastActiveFileSig = '';
  private debounceTimer: NodeJS.Timeout | null = null;

  constructor(
    brainDir: string,
    getWorkspaceCwd?: () => string | undefined,
    getMappedWorkspace?: (id: string) => string | undefined
  ) {
    super();
    this.brainDir = brainDir;
    this.getWorkspaceCwd = getWorkspaceCwd ?? (() => undefined);
    this.getMappedWorkspace = getMappedWorkspace;
    this.reader = new IncrementalConversationReader(brainDir);
  }

  start(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.pollConversations(), 2000);
    this.activeStatTimer = setInterval(() => this.checkActiveTranscriptStat(), 500);
    this.pollConversations();
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.activeStatTimer) {
      clearInterval(this.activeStatTimer);
      this.activeStatTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.convWatcher) {
      void this.convWatcher.close();
      this.convWatcher = null;
    }
  }

  getCachedOrParse(conversationId: string): ConversationDetail | null {
    if (this.watchedConvId === conversationId) {
      return this.reader.getDetail(conversationId, this.getWorkspaceCwd());
    }
    return parseConversation(this.brainDir, conversationId, this.getWorkspaceCwd());
  }

  watchConversation(conversationId: string | null): void {
    if (this.watchedConvId === conversationId) return;
    this.watchedConvId = conversationId;
    this.lastActiveFileSig = '';
    this.reader.reset();

    if (this.convWatcher) {
      void this.convWatcher.close();
      this.convWatcher = null;
    }

    if (!conversationId) return;
    const transcriptPath = getTranscriptPath(this.brainDir, conversationId);

    // Prime incremental reader at current EOF so subsequent appends emit deltas only
    this.reader.sync(conversationId, this.getWorkspaceCwd());

    this.convWatcher = chokidar.watch(transcriptPath, {
      ignoreInitial: true,
    });

    const triggerUpdate = () => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.syncActiveTranscript();
      }, 100);
    };

    this.convWatcher.on('change', triggerUpdate);
  }

  private syncActiveTranscript(): void {
    if (!this.watchedConvId) return;
    const res = this.reader.sync(this.watchedConvId, this.getWorkspaceCwd());
    if (!res || res.mode === 'noop') return;

    if (res.mode === 'full') {
      this.emit('transcript', res.detail);
    } else if (res.mode === 'delta' && res.delta) {
      this.emit('transcript:delta', res.delta);
    }
  }

  private checkActiveTranscriptStat(): void {
    if (!this.watchedConvId) return;
    const transcriptPath = getTranscriptPath(this.brainDir, this.watchedConvId);
    const convDir = path.join(this.brainDir, this.watchedConvId);
    try {
      const tStat = fs.statSync(transcriptPath);
      let dirMtime = 0;
      try {
        dirMtime = fs.statSync(convDir).mtimeMs;
      } catch {
        // ignore
      }
      let fullSize = 0;
      if (this.reader.hasPendingHydration()) {
        try {
          fullSize = fs.statSync(getFullTranscriptPath(this.brainDir, this.watchedConvId)).size;
        } catch {
          // ignore
        }
      }
      const sig = `${tStat.size}:${tStat.mtimeMs}:${dirMtime}:${fullSize}`;
      if (sig !== this.lastActiveFileSig) {
        this.lastActiveFileSig = sig;
        this.syncActiveTranscript();
      }
    } catch {
      // ignore if file doesn't exist yet
    }
  }

  refreshConversations(): void {
    this.lastLatestSignature = '';
    this.pollConversations();
  }

  private pollConversations(): void {
    const list = listConversations(this.brainDir, 60, this.getMappedWorkspace);
    const sig = list
      .slice(0, 15)
      .map((c) => `${c.id}:${c.updatedAt}:${c.stepCount}:${c.workspacePath ?? ''}`)
      .join('|');

    if (sig !== this.lastLatestSignature) {
      this.lastLatestSignature = sig;
      this.emit('conversations', {
        conversations: list,
        activeLatestId: list[0]?.id ?? null,
      });
    }
  }
}

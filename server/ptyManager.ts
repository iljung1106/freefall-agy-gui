import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as pty from '@lydell/node-pty';

export interface PtySessionInfo {
  id: string;
  name: string;
  running: boolean;
  cwd: string;
  pid?: number;
  exitCode?: number;
  autoLaunchAgy: boolean;
  resumeConversationId?: string;
  boundConversationId?: string;
  cols: number;
  rows: number;
  createdAt: string;
  windowsBuildNumber?: number;
}

interface ManagedSession {
  id: string;
  name: string;
  cwd: string;
  ptyProcess: pty.IPty | null;
  scrollback: string;
  pendingOutput: string;
  flushTimer: NodeJS.Timeout | null;
  autoLaunchAgy: boolean;
  resumeConversationId?: string;
  boundConversationId?: string;
  lastInputAtMs?: number;
  lastExitCode?: number;
  cols: number;
  rows: number;
  createdAt: string;
}

function sanitizeConversationId(id?: string): string | undefined {
  if (!id || typeof id !== 'string') return undefined;
  const trimmed = id.trim();
  if (!trimmed || trimmed === 'auto') return undefined;
  return /^[a-zA-Z0-9_-]{4,80}$/.test(trimmed) ? trimmed : undefined;
}

const MAX_SCROLLBACK_CHARS = 120_000;
const MAX_SESSIONS = 8;

function getWindowsBuildNumber(): number | undefined {
  if (process.platform !== 'win32') return undefined;
  const parts = os.release().split('.');
  const build = Number(parts[2]);
  return Number.isFinite(build) && build > 0 ? build : 22621;
}

function folderLabel(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, '');
  const base = path.basename(cleaned);
  return base || cleaned;
}

function resolveShell(): { shell: string; isPowerShell: boolean } {
  if (process.platform === 'win32') {
    const pwshCandidates = [
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'pwsh.exe',
      'powershell.exe',
    ];
    for (const candidate of pwshCandidates) {
      if (candidate.includes('\\') && fs.existsSync(candidate)) {
        return { shell: candidate, isPowerShell: true };
      }
    }
    return { shell: 'pwsh.exe', isPowerShell: true };
  }
  return { shell: process.env.SHELL || '/bin/bash', isPowerShell: false };
}

export class PtyManager extends EventEmitter {
  private sessions = new Map<string, ManagedSession>();
  private defaultCwd: string;

  constructor(initialCwd: string) {
    super();
    this.defaultCwd = path.resolve(initialCwd);
  }

  private toInfo(s: ManagedSession): PtySessionInfo {
    return {
      id: s.id,
      name: s.name,
      running: s.ptyProcess !== null,
      cwd: s.cwd,
      pid: s.ptyProcess?.pid,
      exitCode: s.lastExitCode,
      autoLaunchAgy: s.autoLaunchAgy,
      resumeConversationId: s.resumeConversationId,
      boundConversationId: s.boundConversationId,
      cols: s.cols,
      rows: s.rows,
      createdAt: s.createdAt,
      windowsBuildNumber: getWindowsBuildNumber(),
    };
  }

  listSessions(): PtySessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => this.toInfo(s));
  }

  getSession(sessionId: string): PtySessionInfo | null {
    const s = this.sessions.get(sessionId);
    return s ? this.toInfo(s) : null;
  }

  getSessionCwd(sessionId?: string | null): string {
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (s) return s.cwd;
    }
    const first = this.sessions.values().next().value as ManagedSession | undefined;
    return first?.cwd ?? this.defaultCwd;
  }

  getScrollback(sessionId: string): string {
    return this.sessions.get(sessionId)?.scrollback ?? '';
  }

  private flushOutput(session: ManagedSession): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    if (!session.pendingOutput) return;
    const chunk = session.pendingOutput;
    session.pendingOutput = '';
    this.emit('data', { sessionId: session.id, data: chunk });
  }

  private clearPendingOutput(session: ManagedSession): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    session.pendingOutput = '';
  }

  private spawnInto(session: ManagedSession): void {
    this.clearPendingOutput(session);
    if (session.ptyProcess) {
      const old = session.ptyProcess;
      session.ptyProcess = null;
      try {
        old.kill();
      } catch {
        // ignore
      }
    }

    session.scrollback = '';
    session.lastExitCode = undefined;
    this.emit('reset', { sessionId: session.id });

    const { shell, isPowerShell } = resolveShell();
    const safeResumeId = sanitizeConversationId(session.resumeConversationId);
    const agyCmd = safeResumeId
      ? `agy --resume ${safeResumeId}`
      : session.autoLaunchAgy
        ? 'agy'
        : null;

    const args: string[] = isPowerShell
      ? agyCmd
        ? ['-NoLogo', '-NoExit', '-Command', agyCmd]
        : ['-NoLogo']
      : agyCmd
        ? ['-lc', `${agyCmd}; exec "$SHELL"`]
        : ['-l'];

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') {
        env[k] = v;
      }
    }
    // Strip outer terminal emulator identifiers so agy talks standard xterm-256color to xterm.js
    delete env.TERM_PROGRAM;
    delete env.TERM_PROGRAM_VERSION;
    delete env.ITERM_SESSION_ID;
    delete env.WT_SESSION;
    delete env.KITTY_WINDOW_ID;
    delete env.GHOSTTY_RESOURCES_DIR;
    env.COLORTERM = env.COLORTERM || 'truecolor';

    let proc: pty.IPty;
    try {
      proc = pty.spawn(shell, args, {
        name: 'xterm-256color',
        cols: session.cols,
        rows: session.rows,
        cwd: session.cwd,
        env,
      });
    } catch (err) {
      if (process.platform === 'win32' && shell !== 'powershell.exe') {
        proc = pty.spawn('powershell.exe', args, {
          name: 'xterm-256color',
          cols: session.cols,
          rows: session.rows,
          cwd: session.cwd,
          env,
        });
      } else {
        throw err;
      }
    }

    session.ptyProcess = proc;

    proc.onData((data: string) => {
      session.scrollback += data;
      if (session.scrollback.length > MAX_SCROLLBACK_CHARS) {
        session.scrollback = session.scrollback.slice(-MAX_SCROLLBACK_CHARS);
      }
      session.pendingOutput += data;
      if (session.pendingOutput.length >= 16384) {
        this.flushOutput(session);
      } else if (!session.flushTimer) {
        session.flushTimer = setTimeout(() => {
          this.flushOutput(session);
        }, 16);
      }
    });

    proc.onExit(({ exitCode }) => {
      if (session.ptyProcess === proc) {
        this.flushOutput(session);
        session.ptyProcess = null;
        session.lastExitCode = exitCode;
        this.emit('sessions', this.listSessions());
      }
    });

    this.emit('sessions', this.listSessions());
  }

  createSession(options?: {
    id?: string;
    cwd?: string;
    autoLaunchAgy?: boolean;
    resumeConversationId?: string;
    cols?: number;
    rows?: number;
  }): PtySessionInfo {
    if (this.sessions.size >= MAX_SESSIONS) {
      throw new Error(`최대 ${MAX_SESSIONS}개의 워크스페이스 세션까지만 동시에 열 수 있습니다.`);
    }

    const targetCwd = options?.cwd ? path.resolve(options.cwd) : this.defaultCwd;
    if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
      throw new Error(`존재하지 않는 폴더입니다: ${targetCwd}`);
    }

    const requestedId =
      options?.id && /^[a-zA-Z0-9_-]{3,40}$/.test(options.id) && !this.sessions.has(options.id)
        ? options.id
        : `s-${crypto.randomBytes(4).toString('hex')}`;

    const safeResume = sanitizeConversationId(options?.resumeConversationId);
    const session: ManagedSession = {
      id: requestedId,
      name: folderLabel(targetCwd),
      cwd: targetCwd,
      ptyProcess: null,
      scrollback: '',
      pendingOutput: '',
      flushTimer: null,
      autoLaunchAgy: Boolean(options?.autoLaunchAgy || safeResume),
      resumeConversationId: safeResume,
      boundConversationId: safeResume,
      cols: options?.cols && options.cols > 10 ? options.cols : 100,
      rows: options?.rows && options.rows > 4 ? options.rows : 30,
      createdAt: new Date().toISOString(),
    };

    this.sessions.set(requestedId, session);
    try {
      this.spawnInto(session);
    } catch (err) {
      this.sessions.delete(requestedId);
      throw err;
    }

    return this.toInfo(session);
  }

  restartSession(
    sessionId: string,
    options?: {
      cwd?: string;
      autoLaunchAgy?: boolean;
      resumeConversationId?: string | null;
      cols?: number;
      rows?: number;
    }
  ): PtySessionInfo {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return this.createSession({
        id: sessionId,
        cwd: options?.cwd,
        autoLaunchAgy: options?.autoLaunchAgy,
        resumeConversationId: options?.resumeConversationId ?? undefined,
        cols: options?.cols,
        rows: options?.rows,
      });
    }

    if (options?.cwd) {
      const targetCwd = path.resolve(options.cwd);
      if (!fs.existsSync(targetCwd) || !fs.statSync(targetCwd).isDirectory()) {
        throw new Error(`존재하지 않는 폴더입니다: ${targetCwd}`);
      }
      session.cwd = targetCwd;
      session.name = folderLabel(targetCwd);
    }
    if (options && 'resumeConversationId' in options) {
      session.resumeConversationId = sanitizeConversationId(
        options.resumeConversationId ?? undefined
      );
    }
    if (typeof options?.autoLaunchAgy === 'boolean') {
      session.autoLaunchAgy = options.autoLaunchAgy;
    } else if (session.resumeConversationId) {
      session.autoLaunchAgy = true;
    }
    session.boundConversationId = session.resumeConversationId;
    session.lastInputAtMs = undefined;
    session.createdAt = new Date().toISOString();
    if (options?.cols && options.cols > 10) session.cols = options.cols;
    if (options?.rows && options.rows > 4) session.rows = options.rows;

    this.spawnInto(session);
    return this.toInfo(session);
  }

  bindConversation(sessionId: string, conversationId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.boundConversationId === conversationId) return;
    session.boundConversationId = conversationId;
    this.emit('sessions', this.listSessions());
  }

  findFreshSessionForNewConversation(
    convCreatedMs: number,
    preferredSessionId?: string | null,
    detectedWorkspace?: string
  ): PtySessionInfo | null {
    const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();
    const candidates = Array.from(this.sessions.values()).filter((s) => {
      if (!s.ptyProcess || !s.autoLaunchAgy || s.resumeConversationId || s.boundConversationId) {
        return false;
      }
      const startedMs = new Date(s.createdAt).getTime();
      return Number.isFinite(startedMs) && convCreatedMs >= startedMs - 10_000;
    });
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return this.toInfo(candidates[0]);

    if (detectedWorkspace) {
      const targetKey = norm(detectedWorkspace);
      const byPath = candidates.find((s) => norm(s.cwd) === targetKey);
      if (byPath) return this.toInfo(byPath);
    }

    // Prefer the fresh session that most recently received user keyboard input
    const withInput = candidates
      .filter((s) => typeof s.lastInputAtMs === 'number')
      .sort((a, b) => (b.lastInputAtMs ?? 0) - (a.lastInputAtMs ?? 0));
    if (withInput.length > 0) return this.toInfo(withInput[0]);

    if (preferredSessionId) {
      const active = candidates.find((s) => s.id === preferredSessionId);
      if (active) return this.toInfo(active);
    }

    candidates.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return this.toInfo(candidates[0]);
  }

  closeSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.clearPendingOutput(session);
    if (session.ptyProcess) {
      try {
        session.ptyProcess.kill();
      } catch {
        // ignore
      }
      session.ptyProcess = null;
    }
    this.sessions.delete(sessionId);
    this.emit('sessions', this.listSessions());
    return true;
  }

  write(sessionId: string, data: string): void {
    const session = this.sessions.get(sessionId);
    if (session?.ptyProcess) {
      // Track actual user input (ignore automatic terminal query responses like DA/OSC replies)
      if (data && !data.startsWith('\x1b[') && !data.startsWith('\x1b]')) {
        session.lastInputAtMs = Date.now();
      }
      session.ptyProcess.write(data);
    }
  }

  resize(sessionId: string, cols: number, rows: number): void {
    if (cols < 10 || rows < 4) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.cols === cols && session.rows === rows) return;
    session.cols = cols;
    session.rows = rows;
    if (session.ptyProcess) {
      try {
        session.ptyProcess.resize(cols, rows);
      } catch {
        // ignore transient resize error
      }
    }
  }

  killAll(): void {
    for (const session of this.sessions.values()) {
      this.clearPendingOutput(session);
      if (session.ptyProcess) {
        try {
          session.ptyProcess.kill();
        } catch {
          // ignore
        }
        session.ptyProcess = null;
      }
    }
    this.sessions.clear();
  }
}

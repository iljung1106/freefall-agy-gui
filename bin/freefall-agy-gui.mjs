#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REAL_SCRIPT_PATH = fs.realpathSync(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(path.dirname(REAL_SCRIPT_PATH), '..');
const PKG_PATH = path.join(ROOT_DIR, 'package.json');
const DIST_INDEX = path.join(ROOT_DIR, 'dist', 'index.html');
const DIST_SERVER = path.join(ROOT_DIR, 'dist-server', 'index.js');

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function printHelp() {
  console.log(`freefall-agy-gui v${readVersion()}

Usage:
  agy-gui [options]
  freefall-agy-gui [options]

Options:
  -p, --port <port>   Local server port (default: PORT env or 4173)
  -d, --cwd <dir>     Default workspace folder for new tabs (default: current directory)
      --app           Open in Chrome/Edge chromeless app mode when available
      --no-open       Start server without opening a browser
      --rebuild       Force rebuild before starting the server
  -v, --version       Show version
  -h, --help          Show this help message
`);
}

function parseArgs(argv) {
  const defaultPortRaw = process.env.PORT || '4173';
  const defaultCwdRaw =
    process.env.AGY_CWD || process.env.AGY_DEFAULT_CWD || process.cwd();

  const opts = {
    portRaw: defaultPortRaw,
    cwdRaw: defaultCwdRaw,
    appMode: false,
    openBrowser: true,
    rebuild: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--app') {
      opts.appMode = true;
    } else if (arg === '--no-open') {
      opts.openBrowser = false;
    } else if (arg === '--rebuild') {
      opts.rebuild = true;
    } else if (arg === '-p' || arg === '--port') {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} 옵션에 포트 번호를 지정해야 합니다.`);
      opts.portRaw = next;
    } else if (arg.startsWith('--port=')) {
      opts.portRaw = arg.slice('--port='.length);
    } else if (arg === '-d' || arg === '--cwd') {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} 옵션에 폴더 경로를 지정해야 합니다.`);
      opts.cwdRaw = next;
    } else if (arg.startsWith('--cwd=')) {
      opts.cwdRaw = arg.slice('--cwd='.length);
    } else {
      throw new Error(`알 수 없는 옵션입니다: ${arg} (--help 로 사용법을 확인하세요)`);
    }
  }

  return opts;
}

function validatePort(raw) {
  if (!/^\d+$/.test(String(raw).trim())) {
    throw new Error(`올바르지 않은 포트 번호입니다: ${raw}`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`포트 번호는 1~65535 범위여야 합니다: ${raw}`);
  }
  return port;
}

function validateCwd(raw) {
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`존재하지 않는 작업 폴더입니다: ${resolved}`);
  }
  return resolved;
}

async function probeHealth(port) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return { listening: true, isFreefall: false };
    const data = await res.json().catch(() => null);
    return {
      listening: true,
      isFreefall: Boolean(data && data.ok === true && data.name === 'freefall-agy-gui'),
    };
  } catch {
    return { listening: false, isFreefall: false };
  } finally {
    clearTimeout(timeout);
  }
}

function spawnDetached(command, args) {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
  });
  child.on('error', () => {
    // ignore spawn failure; caller handles fallback when needed
  });
  child.unref();
}

function findFirstExisting(paths) {
  for (const candidate of paths) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function openUrl(url, appMode) {
  if (process.platform === 'darwin') {
    if (appMode) {
      const macApps = [
        { app: '/Applications/Google Chrome.app', name: 'Google Chrome' },
        { app: '/Applications/Microsoft Edge.app', name: 'Microsoft Edge' },
        { app: '/Applications/Brave Browser.app', name: 'Brave Browser' },
        { app: '/Applications/Chromium.app', name: 'Chromium' },
      ];
      const found = macApps.find((entry) => fs.existsSync(entry.app));
      if (found) {
        spawnDetached('open', ['-na', found.name, '--args', `--app=${url}`]);
        return;
      }
    }
    spawnDetached('open', [url]);
    return;
  }

  if (process.platform === 'win32') {
    if (appMode) {
      const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
      const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      const localAppData = process.env.LOCALAPPDATA || '';
      const browserBin = findFirstExisting([
        path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      ]);
      if (browserBin) {
        spawnDetached(browserBin, [`--app=${url}`]);
        return;
      }
    }
    spawnDetached('rundll32', ['url.dll,FileProtocolHandler', url]);
    return;
  }

  if (appMode) {
    const linuxBins = [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    ];
    const browserBin = findFirstExisting(linuxBins);
    if (browserBin) {
      spawnDetached(browserBin, [`--app=${url}`]);
      return;
    }
  }
  spawnDetached('xdg-open', [url]);
}

function ensureBuilt(forceRebuild) {
  const needsBuild = forceRebuild || !fs.existsSync(DIST_INDEX) || !fs.existsSync(DIST_SERVER);
  if (!needsBuild) return;

  console.log('[freefall-agy-gui] 프로덕션 빌드를 실행합니다...');
  const isWin = process.platform === 'win32';
  const result = isWin
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm run build'], {
        cwd: ROOT_DIR,
        stdio: 'inherit',
        shell: false,
      })
    : spawnSync('npm', ['run', 'build'], {
        cwd: ROOT_DIR,
        stdio: 'inherit',
        shell: false,
      });

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

async function waitForServer(port, isExited) {
  for (let i = 0; i < 60; i++) {
    if (isExited()) return false;
    const status = await probeHealth(port);
    if (status.isFreefall) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[freefall-agy-gui] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.version) {
    console.log(readVersion());
    return;
  }

  let port;
  let targetCwd;
  try {
    port = validatePort(opts.portRaw);
    targetCwd = validateCwd(opts.cwdRaw);
  } catch (err) {
    console.error(`[freefall-agy-gui] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const url = `http://127.0.0.1:${port}`;
  const existing = await probeHealth(port);
  if (existing.isFreefall) {
    console.log(`[freefall-agy-gui] 이미 실행 중입니다: ${url}`);
    if (opts.openBrowser) {
      openUrl(url, opts.appMode);
    }
    return;
  }
  if (existing.listening) {
    console.error(
      `[freefall-agy-gui] 포트 ${port}이(가) 다른 프로세스에서 사용 중입니다. --port 옵션으로 다른 포트를 지정하세요.`
    );
    process.exit(1);
  }

  ensureBuilt(opts.rebuild);

  let serverExited = false;
  const serverProc = spawn(process.execPath, [DIST_SERVER], {
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      AGY_CWD: targetCwd,
      AGY_DEFAULT_CWD: targetCwd,
    },
    stdio: 'inherit',
    shell: false,
  });

  const forwardSignal = (signal) => {
    if (!serverExited) {
      try {
        serverProc.kill(signal);
      } catch {
        // ignore
      }
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  serverProc.on('exit', (code, signal) => {
    serverExited = true;
    if (signal) {
      process.exit(0);
    }
    process.exit(code ?? 0);
  });

  if (opts.openBrowser) {
    const ready = await waitForServer(port, () => serverExited);
    if (ready && !serverExited) {
      openUrl(url, opts.appMode);
    }
  }
}

await main();

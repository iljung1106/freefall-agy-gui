import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SavedTab {
  id: string;
  cwd: string;
  conversationId: string | 'auto';
  autoResume: boolean;
}

export interface PersistedState {
  tabs: SavedTab[];
  activeTabId: string | null;
  recentFolders: string[];
  convWorkspaceMap: Record<string, string>;
  settings: {
    autoResumeOnStart: boolean;
    sidebarOpen: boolean;
  };
}

const DEFAULT_STATE: PersistedState = {
  tabs: [],
  activeTabId: null,
  recentFolders: [],
  convWorkspaceMap: {},
  settings: {
    autoResumeOnStart: true,
    sidebarOpen: true,
  },
};

export function getStateFilePath(): string {
  if (process.env.FREEFALL_STATE_FILE) {
    return path.resolve(process.env.FREEFALL_STATE_FILE);
  }
  return path.join(os.homedir(), '.freefall-agy-gui', 'workspace-state.json');
}

export class StateStore {
  private filePath: string;
  private state: PersistedState;

  constructor(filePath?: string) {
    this.filePath = filePath ?? getStateFilePath();
    this.state = this.load();
  }

  private load(): PersistedState {
    try {
      if (!fs.existsSync(this.filePath)) {
        return structuredClone(DEFAULT_STATE);
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      return {
        tabs: Array.isArray(parsed.tabs)
          ? parsed.tabs.filter(
              (t) =>
                t &&
                typeof t.id === 'string' &&
                typeof t.cwd === 'string' &&
                fs.existsSync(t.cwd)
            )
          : [],
        activeTabId: typeof parsed.activeTabId === 'string' ? parsed.activeTabId : null,
        recentFolders: Array.isArray(parsed.recentFolders)
          ? parsed.recentFolders.filter((d) => typeof d === 'string').slice(0, 12)
          : [],
        convWorkspaceMap:
          parsed.convWorkspaceMap && typeof parsed.convWorkspaceMap === 'object'
            ? { ...parsed.convWorkspaceMap }
            : {},
        settings: {
          autoResumeOnStart:
            typeof parsed.settings?.autoResumeOnStart === 'boolean'
              ? parsed.settings.autoResumeOnStart
              : true,
          sidebarOpen:
            typeof parsed.settings?.sidebarOpen === 'boolean'
              ? parsed.settings.sidebarOpen
              : true,
        },
      };
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // ignore write errors
    }
  }

  getState(): PersistedState {
    return structuredClone(this.state);
  }

  upsertTab(tab: SavedTab): void {
    const idx = this.state.tabs.findIndex((t) => t.id === tab.id);
    if (idx >= 0) {
      this.state.tabs[idx] = { ...tab };
    } else {
      this.state.tabs.push({ ...tab });
    }
    this.addRecentFolder(tab.cwd, false);
    if (tab.conversationId && tab.conversationId !== 'auto') {
      this.state.convWorkspaceMap[tab.conversationId] = path.resolve(tab.cwd);
    }
    this.save();
  }

  removeTab(tabId: string): void {
    this.state.tabs = this.state.tabs.filter((t) => t.id !== tabId);
    if (this.state.activeTabId === tabId) {
      this.state.activeTabId = this.state.tabs[0]?.id ?? null;
    }
    this.save();
  }

  setActiveTab(tabId: string | null): void {
    if (this.state.activeTabId === tabId) return;
    this.state.activeTabId = tabId;
    this.save();
  }

  bindConversation(tabId: string, conversationId: string | 'auto', cwd?: string): void {
    const tab = this.state.tabs.find((t) => t.id === tabId);
    if (tab) {
      tab.conversationId = conversationId;
    }
    // Only persist convWorkspaceMap when an explicit workspace cwd is known
    // (never overwrite a tab's cwd or teleport an ungrouped conversation into an unrelated tab).
    if (conversationId !== 'auto' && cwd) {
      this.state.convWorkspaceMap[conversationId] = path.resolve(cwd);
    }
    this.save();
  }

  addRecentFolder(dir: string, flush = true): void {
    const resolved = path.resolve(dir);
    this.state.recentFolders = [
      resolved,
      ...this.state.recentFolders.filter((d) => d.toLowerCase() !== resolved.toLowerCase()),
    ].slice(0, 12);
    if (flush) this.save();
  }

  updateSettings(patch: Partial<PersistedState['settings']>): PersistedState['settings'] {
    this.state.settings = { ...this.state.settings, ...patch };
    this.save();
    return { ...this.state.settings };
  }

  getMappedWorkspace(conversationId: string): string | undefined {
    return this.state.convWorkspaceMap[conversationId];
  }
}

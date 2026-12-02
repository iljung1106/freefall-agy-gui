export interface ToolCallItem {
  name: string;
  args: Record<string, unknown>;
}

export interface TokenStats {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  turns: number;
  currentContextTokens: number;
  contextLimit: number;
  lastModel?: string;
}

export interface ParsedStep {
  stepIndex: number;
  source: string;
  type: 'USER_INPUT' | 'PLANNER_RESPONSE' | 'TOOL_OUTPUT' | 'OTHER';
  status: string;
  createdAt: string;
  model?: string;
  userText?: string;
  content?: string;
  thinking?: string;
  toolCalls?: ToolCallItem[];
  truncated?: boolean;
  tokens?: {
    input: number;
    cacheRead: number;
    output: number;
  };
  images: string[];
}

export interface ArtifactItem {
  name: string;
  path: string;
  kind: 'image' | 'markdown' | 'other';
  size: number;
  updatedAt: string;
  url: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
  createdAt: string;
  stepCount: number;
  model?: string;
  hasArtifacts: boolean;
  workspacePath?: string;
}

export interface ConversationDetail {
  conversationId: string;
  steps: ParsedStep[];
  artifacts: ArtifactItem[];
  images: ArtifactItem[];
  tokenStats: TokenStats;
}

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

export interface PersistedSettings {
  autoResumeOnStart: boolean;
  sidebarOpen: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
}

export interface UploadedImage {
  path: string;
  displayPath: string;
  filename: string;
  size: number;
  url: string;
}

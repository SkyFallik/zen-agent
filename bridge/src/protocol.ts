export type PanelMode = "split" | "slide" | "float";

export interface ZenTab {
  id: string;
  windowId: number;
  title: string;
  url: string;
  favIconUrl?: string;
  active: boolean;
  pinned: boolean;
  essential: boolean;
  unloaded: boolean;
  audible: boolean;
  isPrivate: boolean;
  workspaceId?: string;
  workspaceName?: string;
  inSplit?: boolean;
  ghost?: boolean;
  agentBusyBy?: string | null;
}

export interface AgentDescriptor {
  id: string;
  name: string;
  command: string;
  args: string[];
  installed: boolean;
  resolvedPath?: string;
  description: string;
}

export interface SessionConfigOptionInfo {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: Array<{ value: string; name: string; description?: string | null }>;
}

export interface SessionModeInfo {
  currentModeId: string;
  availableModes: Array<{ id: string; name: string; description?: string | null }>;
}

export interface AccountInfo {
  label: string;
  email?: string;
  name?: string;
  tier?: string;
  organization?: string;
  source?: string;
}

export interface AuthMethodInfo {
  id: string;
  name: string;
  description?: string | null;
}

export interface ToolCallItem {
  toolCallId: string;
  title: string;
  kind?: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  rawInput?: unknown;
  rawOutput?: unknown;
  text?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface PlanEntryItem {
  content: string;
  status: string;
  priority?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  thought?: string;
  tools?: ToolCallItem[];
  plan?: PlanEntryItem[];
  mentions?: Array<{ id: string; title: string; url: string }>;
  createdAt: number;
  durationMs?: number;
  stopReason?: string;
  error?: string;
}

export interface PermissionPrompt {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
}

export interface SessionSummary {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  status: "idle" | "connecting" | "running" | "auth_required" | "error";
  startedTurnAt?: number;
  modes?: SessionModeInfo | null;
  configOptions?: SessionConfigOptionInfo[];
  authMethods?: AuthMethodInfo[];
  account?: AccountInfo | null;
  canLogout?: boolean;
  errorMessage?: string;
  messages: ChatMessage[];
  pendingPermission?: PermissionPrompt | null;
  heldTabs: string[];
}

export interface BridgeSettings {
  defaultAgentId: string;
  panelMode: PanelMode;
  autoApproveReadTools: boolean;
  cwd: string;
}

export type UiToBridgeMessage =
  | { type: "session.create"; agentId?: string; title?: string }
  | { type: "session.delete"; sessionId: string }
  | { type: "session.prompt"; sessionId: string; text: string; mentions?: Array<{ id: string; title: string; url: string }> }
  | { type: "session.steer"; sessionId: string; text: string; mentions?: Array<{ id: string; title: string; url: string }> }
  | { type: "session.cancel"; sessionId: string }
  | { type: "session.setMode"; sessionId: string; modeId: string }
  | { type: "session.setConfig"; sessionId: string; configId: string; value: string | boolean }
  | { type: "session.authenticate"; sessionId: string; methodId: string }
  | { type: "session.logout"; sessionId: string }
  | { type: "session.refreshAccount"; sessionId: string }
  | { type: "permission.respond"; requestId: string; optionId?: string; cancelled?: boolean }
  | { type: "panel.setMode"; mode: PanelMode }
  | { type: "panel.close" }
  | { type: "tab.focus"; tabId: string }
  | { type: "tab.reveal"; tabId: string }
  | { type: "tabs.closeGhosts" }
  | { type: "tabs.refresh" }
  | { type: "settings.update"; patch: Partial<BridgeSettings> };

export type BridgeToUiMessage =
  | {
      type: "bootstrap";
      agents: AgentDescriptor[];
      tabs: ZenTab[];
      sessions: SessionSummary[];
      zenConnected: boolean;
      settings: BridgeSettings;
    }
  | { type: "zen.status"; connected: boolean }
  | { type: "tabs.updated"; tabs: ZenTab[] }
  | { type: "session.updated"; session: SessionSummary }
  | { type: "session.removed"; sessionId: string }
  | { type: "composer.mention"; tabs: ZenTab[]; promptPrefix?: string }
  | { type: "settings.updated"; settings: BridgeSettings };

export type ZenToBridgeMessage =
  | { type: "zen.hello"; windowId?: string; zenVersion?: string; panelMode?: PanelMode; focused?: boolean; lastFocusedAt?: number }
  | { type: "zen.windowFocus" }
  | { type: "zen.tabs"; tabs: ZenTab[] }
  | { type: "zen.mention"; tabs: ZenTab[]; promptPrefix?: string }
  | { type: "zen.panelMode"; mode: PanelMode }
  | { type: "zen.rpcResult"; id: string; ok: boolean; result?: unknown; error?: string };

export type BridgeToZenMessage =
  | { type: "zen.rpc"; id: string; method: string; params: Record<string, unknown> }
  | { type: "zen.tabBusy"; tabIds: string[]; sessionId: string | null }
  | { type: "zen.setPanelMode"; mode: PanelMode }
  | { type: "zen.togglePanel"; open?: boolean };
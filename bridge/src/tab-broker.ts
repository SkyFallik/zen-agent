import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { BridgeToZenMessage, PanelMode, ZenTab, ZenToBridgeMessage } from "./protocol.js";

interface PendingRpc {
  windowId: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ZenWindowConn {
  windowId: string;
  ws: WebSocket;
  tabs: ZenTab[];
  focused: boolean;
  lastFocusedAt: number;
}

export interface TabBrokerCallbacks {
  onTabsUpdated: (tabs: ZenTab[]) => void;
  onZenConnectionChanged: (connected: boolean) => void;
  onMention: (tabs: ZenTab[], promptPrefix?: string) => void;
  onPanelModeChanged: (mode: PanelMode) => void;
}

const MAX_PENDING_RPCS = 32;

export class TabBroker {
  private windows = new Map<string, ZenWindowConn>();
  private lastActiveWindowId: string | null = null;
  private busyByTab = new Map<string, string>();
  private pendingRpcs = new Map<string, PendingRpc>();
  private callbacks: TabBrokerCallbacks;

  constructor(callbacks: TabBrokerCallbacks) {
    this.callbacks = callbacks;
  }

  isConnected(): boolean {
    for (const win of this.windows.values()) {
      if (win.ws.readyState === 1) return true;
    }
    return false;
  }

  getTabs(): ZenTab[] {
    const activeWin = this.getWindowForTab();
    const all: ZenTab[] = [];
    for (const win of this.windows.values()) {
      if (win.ws.readyState !== 1) continue;
      const isFocusedWin = activeWin !== null && win.windowId === activeWin.windowId;
      for (const tab of win.tabs) {
        if (tab.isPrivate) continue;
        all.push({
          ...tab,
          active: Boolean(tab.active && isFocusedWin),
          agentBusyBy: this.busyByTab.get(tab.id) ?? null,
        });
      }
    }
    return all;
  }

  getTabById(tabId: string): ZenTab | undefined {
    return this.getTabs().find((t) => t.id === tabId);
  }

  getActiveTab(): ZenTab | undefined {
    const activeWin = this.getWindowForTab();
    if (activeWin) {
      const active = activeWin.tabs.find((t) => t.active && !t.isPrivate);
      if (active) {
        return {
          ...active,
          agentBusyBy: this.busyByTab.get(active.id) ?? null,
        };
      }
    }
    return this.getTabs().find((t) => t.active);
  }

  private getWindowForTab(tabId?: string): ZenWindowConn | null {
    if (tabId) {
      for (const win of this.windows.values()) {
        if (win.ws.readyState === 1 && win.tabs.some((t) => t.id === tabId && !t.isPrivate)) {
          return win;
        }
      }
    }
    if (this.lastActiveWindowId) {
      const active = this.windows.get(this.lastActiveWindowId);
      if (active && active.ws.readyState === 1) return active;
    }
    const openWins: ZenWindowConn[] = [];
    for (const win of this.windows.values()) {
      if (win.ws.readyState === 1) openWins.push(win);
    }
    if (openWins.length === 0) return null;
    const focused = openWins.find((w) => w.focused);
    if (focused) return focused;
    let mostRecent: ZenWindowConn | null = null;
    for (const win of openWins) {
      if (win.lastFocusedAt > 0 && (!mostRecent || win.lastFocusedAt > mostRecent.lastFocusedAt)) {
        mostRecent = win;
      }
    }
    if (mostRecent) return mostRecent;
    if (openWins.length === 1) return openWins[0];
    return null;
  }

  private setFocusedWindow(windowId: string, focusedAt = Date.now()): void {
    for (const win of this.windows.values()) {
      win.focused = win.windowId === windowId;
      if (win.focused) {
        win.lastFocusedAt = Math.max(win.lastFocusedAt, focusedAt);
      }
    }
    this.lastActiveWindowId = windowId;
  }

  attachZenSocket(ws: WebSocket): void {
    const wasConnected = this.isConnected();
    let windowId: string = randomUUID();
    const conn: ZenWindowConn = { windowId, ws, tabs: [], focused: false, lastFocusedAt: 0 };
    this.windows.set(windowId, conn);

    if (!wasConnected) {
      this.callbacks.onZenConnectionChanged(true);
    }

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as ZenToBridgeMessage;
        if (msg.type === "zen.hello" && typeof msg.windowId === "string" && msg.windowId.trim()) {
          const nextId = msg.windowId.trim().slice(0, 80);
          if (nextId !== windowId) {
            const wasActiveWin = this.lastActiveWindowId === windowId || this.lastActiveWindowId === nextId;
            const existing = this.windows.get(nextId);
            if (existing) {
              conn.lastFocusedAt = Math.max(conn.lastFocusedAt, existing.lastFocusedAt);
              if (existing.ws !== ws) {
                try {
                  existing.ws.close();
                } catch {
                  // ignore
                }
              }
            }
            this.windows.delete(windowId);
            windowId = nextId;
            conn.windowId = nextId;
            this.windows.set(windowId, conn);
            if (wasActiveWin) {
              this.lastActiveWindowId = windowId;
            }
          }
        }
        this.handleZenMessage(conn, msg);
      } catch {
        // Ignore malformed payloads
      }
    });

    ws.on("close", () => {
      const current = this.windows.get(conn.windowId);
      if (current && current.ws === ws) {
        this.windows.delete(conn.windowId);
        if (this.lastActiveWindowId === conn.windowId) {
          this.lastActiveWindowId = null;
        }
        for (const [id, pending] of this.pendingRpcs) {
          if (pending.windowId === conn.windowId) {
            clearTimeout(pending.timer);
            pending.reject(new Error("Zen Browser window connection closed"));
            this.pendingRpcs.delete(id);
          }
        }
        this.callbacks.onTabsUpdated(this.getTabs());
        if (!this.isConnected()) {
          this.callbacks.onZenConnectionChanged(false);
        }
      }
    });
  }

  private handleZenMessage(conn: ZenWindowConn, msg: ZenToBridgeMessage): void {
    switch (msg.type) {
      case "zen.hello": {
        if (typeof msg.lastFocusedAt === "number" && Number.isFinite(msg.lastFocusedAt) && msg.lastFocusedAt > 0) {
          conn.lastFocusedAt = Math.max(conn.lastFocusedAt, msg.lastFocusedAt);
        }
        if (msg.focused === true) {
          this.setFocusedWindow(conn.windowId, conn.lastFocusedAt || Date.now());
        } else if (msg.focused === false) {
          conn.focused = false;
          if (this.lastActiveWindowId === conn.windowId) {
            this.lastActiveWindowId = null;
          }
        }
        this.callbacks.onTabsUpdated(this.getTabs());
        if (msg.panelMode) {
          this.callbacks.onPanelModeChanged(msg.panelMode);
        }
        break;
      }
      case "zen.windowFocus":
        this.setFocusedWindow(conn.windowId);
        this.callbacks.onTabsUpdated(this.getTabs());
        break;
      case "zen.tabs": {
        const safeTabs = Array.isArray(msg.tabs) ? msg.tabs.filter((t) => t && !t.isPrivate) : [];
        conn.tabs = safeTabs;
        this.callbacks.onTabsUpdated(this.getTabs());
        break;
      }
      case "zen.mention": {
        const safeTabs = Array.isArray(msg.tabs) ? msg.tabs.filter((t) => t && !t.isPrivate) : [];
        if (safeTabs.length === 0) break;
        this.setFocusedWindow(conn.windowId);
        this.callbacks.onTabsUpdated(this.getTabs());
        this.callbacks.onMention(safeTabs, msg.promptPrefix);
        break;
      }
      case "zen.panelMode":
        this.callbacks.onPanelModeChanged(msg.mode);
        break;
      case "zen.rpcResult": {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending || pending.windowId !== conn.windowId) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(msg.id);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || "Zen RPC error"));
        }
        break;
      }
    }
  }

  private broadcastToAllZen(msg: BridgeToZenMessage): void {
    const encoded = JSON.stringify(msg);
    for (const win of this.windows.values()) {
      if (win.ws.readyState === 1) {
        win.ws.send(encoded);
      }
    }
  }

  setPanelMode(mode: PanelMode): void {
    this.broadcastToAllZen({ type: "zen.setPanelMode", mode });
  }

  togglePanel(open?: boolean): void {
    const target = this.getWindowForTab();
    if (target && target.ws.readyState === 1) {
      target.ws.send(JSON.stringify({ type: "zen.togglePanel", open } satisfies BridgeToZenMessage));
    }
  }

  markTabsBusy(tabIds: string[], sessionId: string): void {
    if (tabIds.length === 0) return;
    for (const id of tabIds) {
      this.busyByTab.set(id, sessionId);
    }
    this.broadcastToAllZen({ type: "zen.tabBusy", tabIds, sessionId });
    this.callbacks.onTabsUpdated(this.getTabs());
  }

  releaseSessionTabs(sessionId: string): void {
    const released: string[] = [];
    for (const [tabId, holder] of this.busyByTab) {
      if (holder === sessionId) {
        this.busyByTab.delete(tabId);
        released.push(tabId);
      }
    }
    if (released.length > 0) {
      this.broadcastToAllZen({ type: "zen.tabBusy", tabIds: released, sessionId: null });
      this.callbacks.onTabsUpdated(this.getTabs());
    }
  }

  private callWindow(
    win: ZenWindowConn,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    if (this.pendingRpcs.size >= MAX_PENDING_RPCS) {
      return Promise.reject(new Error("Too many concurrent browser RPC requests"));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Zen RPC timeout for ${method}`));
      }, timeoutMs);
      this.pendingRpcs.set(id, { windowId: win.windowId, resolve, reject, timer });
      win.ws.send(JSON.stringify({ type: "zen.rpc", id, method, params } satisfies BridgeToZenMessage));
    });
  }

  async callZen(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<unknown> {
    if (!this.isConnected()) {
      throw new Error("Zen Browser mod is not connected. Open Zen Browser with zen-agent installed.");
    }

    if (method === "list_tabs") {
      return this.getTabs();
    }

    if (method === "close_ghost_tabs") {
      let totalClosed = 0;
      const openWins = Array.from(this.windows.values()).filter((w) => w.ws.readyState === 1);
      await Promise.allSettled(
        openWins.map(async (w) => {
          const res = (await this.callWindow(w, method, params, timeoutMs)) as { closed?: number } | undefined;
          totalClosed += res?.closed || 0;
        })
      );
      return { ok: true, closed: totalClosed };
    }

    const tabId = typeof params.tabId === "string" ? params.tabId : undefined;
    const target = this.getWindowForTab(tabId);
    if (!target) {
      if (this.isConnected()) {
        throw new Error(
          "Multiple Zen Browser windows are open without a focused active window. Focus a Zen window or specify tabId."
        );
      }
      throw new Error("Zen Browser mod is not connected. Open Zen Browser with zen-agent installed.");
    }
    return this.callWindow(target, method, params, timeoutMs);
  }
}

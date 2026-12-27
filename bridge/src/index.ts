import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { AcpManager } from "./acp-manager.js";
import { detectAgents } from "./agents.js";
import { loadOrCreateConfig, saveSettings } from "./config.js";
import type { BridgeToUiMessage, UiToBridgeMessage } from "./protocol.js";
import { TabBroker } from "./tab-broker.js";

const config = loadOrCreateConfig();
const agents = detectAgents();
const uiClients = new Set<WebSocket>();
const AUTO_EXIT_ON_IDLE = process.argv.includes("--auto-exit") || process.env.ZEN_AGENT_AUTO_EXIT === "1";
const MAX_HTTP_BODY_BYTES = 512 * 1024;
const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024;
const ALLOWED_MCP_METHODS = new Set([
  "list_tabs",
  "snapshot",
  "read_page",
  "click",
  "type",
  "scroll",
  "navigate",
  "open_tab",
  "close_tab",
  "focus_tab",
  "go_back",
]);

let idleExitTimer: NodeJS.Timeout | null = null;
let everConnected = false;
let shuttingDown = false;

async function shutdownGracefully(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleExitTimer) {
    clearTimeout(idleExitTimer);
    idleExitTimer = null;
  }
  const forceTimer = setTimeout(() => process.exit(0), 2000);
  forceTimer.unref();
  await acpManager.shutdownAll();
  server.close(() => process.exit(0));
}

function scheduleIdleShutdown(delayMs: number): void {
  if (!AUTO_EXIT_ON_IDLE || shuttingDown) return;
  if (idleExitTimer) {
    clearTimeout(idleExitTimer);
  }
  idleExitTimer = setTimeout(() => {
    idleExitTimer = null;
    if (!tabBroker.isConnected() && uiClients.size === 0) {
      void shutdownGracefully();
    }
  }, delayMs);
}

function updateIdleShutdownTimer(): void {
  if (!AUTO_EXIT_ON_IDLE) return;
  const active = tabBroker.isConnected() || uiClients.size > 0;
  if (active) {
    if (idleExitTimer) {
      clearTimeout(idleExitTimer);
      idleExitTimer = null;
    }
    return;
  }
  scheduleIdleShutdown(everConnected ? 20_000 : 60_000);
}

function safeEqual(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${config.port}` || normalized === `localhost:${config.port}`;
}

function isAllowedOrigin(originHeader: string | undefined, allowChrome = false): boolean {
  if (!originHeader) return true;
  const normalized = originHeader.trim().toLowerCase();
  if (normalized === `http://127.0.0.1:${config.port}` || normalized === `http://localhost:${config.port}`) {
    return true;
  }
  if (allowChrome && (normalized === "null" || normalized === "chrome://browser" || normalized.startsWith("chrome://"))) {
    return true;
  }
  return false;
}

function parseRequestUrl(rawUrl: string | undefined): URL | null {
  if (!rawUrl || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
    return null;
  }
  try {
    return new URL(rawUrl, `http://127.0.0.1:${config.port}`);
  } catch {
    return null;
  }
}

function assertHttpUrl(raw: unknown): void {
  if (typeof raw !== "string") {
    throw new Error("URL must be a string");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are allowed");
  }
}

function broadcastUi(msg: BridgeToUiMessage): void {
  const encoded = JSON.stringify(msg);
  for (const client of uiClients) {
    if (client.readyState === 1) {
      client.send(encoded);
    }
  }
}

const tabBroker = new TabBroker({
  onTabsUpdated: (tabs) => broadcastUi({ type: "tabs.updated", tabs }),
  onZenConnectionChanged: (connected) => {
    if (connected) everConnected = true;
    broadcastUi({ type: "zen.status", connected });
    updateIdleShutdownTimer();
  },
  onMention: (tabs, promptPrefix) => broadcastUi({ type: "composer.mention", tabs, promptPrefix }),
  onPanelModeChanged: (mode) => {
    if (config.settings.panelMode !== mode) {
      config.settings.panelMode = mode;
      saveSettings(config.configDir, config.settings);
      broadcastUi({ type: "settings.updated", settings: config.settings });
    }
  },
});

const acpManager = new AcpManager({
  agents,
  bridgePort: config.port,
  configDir: config.configDir,
  settings: config.settings,
  tabBroker,
  onSessionUpdated: (session) => broadcastUi({ type: "session.updated", session }),
  onSessionRemoved: (sessionId) => broadcastUi({ type: "session.removed", sessionId }),
});

function resolveUiDir(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const distUi = path.resolve(thisDir, "../ui");
  if (existsSync(path.join(distUi, "index.html"))) return distUi;
  return path.resolve(thisDir, "../../dist/ui");
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      req.removeAllListeners("data");
      req.removeAllListeners("end");
      req.destroy();
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        fail(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => fail(err));
  });
}

const server = http.createServer(async (req, res) => {
  try {
  if (!isAllowedHost(req.headers.host)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("Forbidden host");
    return;
  }
  if (!isAllowedOrigin(req.headers.origin)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("Forbidden origin");
    return;
  }

  const url = parseRequestUrl(req.url);
  if (!url) {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Bad request URL");
    return;
  }

  if (url.pathname === "/api/health" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Mutual auth challenge: proves the process on this port actually possesses the chrome bridge token
  if (url.pathname === "/api/auth/verify" && req.method === "GET") {
    const nonce = url.searchParams.get("nonce") || "";
    if (!/^[0-9a-f]{16,128}$/i.test(nonce)) {
      res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: "Invalid nonce" }));
      return;
    }
    const proof = createHmac("sha256", config.token).update(`zen-agent-bridge:${nonce}`).digest("hex");
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, proof }));
    return;
  }

  if (url.pathname === "/api/rpc" && req.method === "POST") {
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const sessionId = acpManager.resolveMcpToken(bearer);
    if (!sessionId) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }

    try {
      const body = JSON.parse(await readBody(req)) as {
        method?: unknown;
        params?: unknown;
      };
      if (typeof body.method !== "string" || !ALLOWED_MCP_METHODS.has(body.method)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid or disallowed RPC method" }));
        return;
      }
      if (body.params !== undefined && (!body.params || typeof body.params !== "object" || Array.isArray(body.params))) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "RPC params must be an object" }));
        return;
      }

      const params = (body.params as Record<string, unknown>) || {};
      if (body.method === "navigate" || body.method === "open_tab") {
        assertHttpUrl(params.url);
      }

      const targetTabId =
        typeof params.tabId === "string"
          ? params.tabId
          : tabBroker.getActiveTab()?.id;

      if (targetTabId && body.method !== "list_tabs") {
        acpManager.markTabUsedBySession(sessionId, targetTabId);
      }

      const result =
        body.method === "list_tabs" && !tabBroker.isConnected()
          ? []
          : await tabBroker.callZen(body.method, params);

      if (
        body.method === "open_tab" &&
        result &&
        typeof result === "object" &&
        "id" in result &&
        typeof (result as { id?: unknown }).id === "string"
      ) {
        const opened = result as { id: string; ghost?: boolean };
        if (opened.ghost) {
          acpManager.trackGhostTab(sessionId, opened.id);
        }
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (err) {
      const status =
        typeof err === "object" && err && "statusCode" in err ? Number((err as { statusCode?: unknown }).statusCode) : 500;
      res.writeHead(status >= 400 && status < 600 ? status : 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  const uiDir = resolveUiDir();
  if (url.pathname === "/" || url.pathname === "/index.html") {
    if (!safeEqual(url.searchParams.get("token"), config.uiToken)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Zen Agent: invalid or missing local UI token.");
      return;
    }
    const htmlPath = path.join(uiDir, "index.html");
    if (!existsSync(htmlPath)) {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("UI not built yet. Run: npm run build");
      return;
    }
    res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
    res.end(readFileSync(htmlPath));
    return;
  }

  const safePath = path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.resolve(uiDir, `.${safePath.startsWith(path.sep) ? "" : path.sep}${safePath}`);
  if (filePath.startsWith(uiDir + path.sep) && existsSync(filePath)) {
    let isFile = false;
    try {
      isFile = statSync(filePath).isFile();
    } catch {
      isFile = false;
    }
    if (isFile) {
      const ext = path.extname(filePath);
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
      res.end(readFileSync(filePath));
      return;
    }
  }

  res.writeHead(404);
  res.end("Not found");
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Internal server error");
    } else if (!res.writableEnded) {
      res.end();
    }
    console.error("[zen-agent] HTTP handler error:", err instanceof Error ? err.message : String(err));
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });

server.on("upgrade", (req, socket, head) => {
  if (!isAllowedHost(req.headers.host)) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  const url = parseRequestUrl(req.url);
  if (!url) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  const tokenParam = url.searchParams.get("token");
  if (url.pathname === "/ws/zen") {
    if (!isAllowedOrigin(req.headers.origin, true)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!safeEqual(tokenParam, config.token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
  } else if (url.pathname === "/ws/ui") {
    if (!isAllowedOrigin(req.headers.origin, false)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!safeEqual(tokenParam, config.uiToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
  } else {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    if (url.pathname === "/ws/zen") {
      tabBroker.attachZenSocket(ws);
      return;
    }

    uiClients.add(ws);
    everConnected = true;
    updateIdleShutdownTimer();
    ws.send(
      JSON.stringify({
        type: "bootstrap",
        agents,
        tabs: tabBroker.getTabs(),
        sessions: acpManager.listSummaries(),
        zenConnected: tabBroker.isConnected(),
        settings: config.settings,
      } satisfies BridgeToUiMessage)
    );

    ws.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as UiToBridgeMessage;
        await handleUiMessage(msg);
      } catch {
        // ignore invalid messages
      }
    });

    ws.on("close", () => {
      uiClients.delete(ws);
      updateIdleShutdownTimer();
    });
  });
});

async function handleUiMessage(msg: UiToBridgeMessage): Promise<void> {
  switch (msg.type) {
    case "session.create":
      await acpManager.createSession(msg.agentId, msg.title);
      break;
    case "session.delete":
      acpManager.deleteSession(msg.sessionId);
      break;
    case "session.prompt":
      await acpManager.prompt(msg.sessionId, msg.text, msg.mentions || []);
      break;
    case "session.steer":
      await acpManager.steer(msg.sessionId, msg.text, msg.mentions || []);
      break;
    case "session.cancel":
      await acpManager.cancel(msg.sessionId);
      break;
    case "session.setMode":
      await acpManager.setMode(msg.sessionId, msg.modeId);
      break;
    case "session.setConfig":
      await acpManager.setConfigOption(msg.sessionId, msg.configId, msg.value);
      break;
    case "session.authenticate":
      await acpManager.authenticate(msg.sessionId, msg.methodId);
      break;
    case "session.logout":
      await acpManager.logout(msg.sessionId);
      break;
    case "session.refreshAccount":
      await acpManager.refreshAccount(msg.sessionId);
      break;
    case "permission.respond":
      acpManager.respondPermission(msg.requestId, msg.optionId, msg.cancelled);
      break;
    case "panel.setMode":
      config.settings.panelMode = msg.mode;
      saveSettings(config.configDir, config.settings);
      tabBroker.setPanelMode(msg.mode);
      broadcastUi({ type: "settings.updated", settings: config.settings });
      break;
    case "panel.close":
      tabBroker.togglePanel(false);
      break;
    case "tab.focus":
      await tabBroker.callZen("focus_tab", { tabId: msg.tabId }).catch(() => {});
      break;
    case "tab.reveal":
      await tabBroker.callZen("reveal_tab", { tabId: msg.tabId }).catch(() => {});
      break;
    case "tabs.closeGhosts":
      await tabBroker.callZen("close_ghost_tabs", {}).catch(() => {});
      break;
    case "tabs.refresh":
      await tabBroker.callZen("list_tabs", {}).catch(() => {});
      break;
    case "settings.update":
      config.settings = { ...config.settings, ...msg.patch };
      saveSettings(config.configDir, config.settings);
      acpManager.updateSettings(config.settings);
      broadcastUi({ type: "settings.updated", settings: config.settings });
      break;
  }
}

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.log(`zen-agent bridge already running on 127.0.0.1:${config.port}`);
    process.exit(0);
  }
  console.error("zen-agent bridge server error:", err);
  process.exit(1);
});

server.listen(config.port, "127.0.0.1", () => {
  const installedNames = agents.filter((a) => a.installed).map((a) => a.id).join(", ") || "none";
  console.log(`zen-agent bridge listening on http://127.0.0.1:${config.port} (agents: ${installedNames})`);
  if (AUTO_EXIT_ON_IDLE) {
    scheduleIdleShutdown(60_000);
  }
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void shutdownGracefully();
  });
}

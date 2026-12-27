// ==UserScript==
// @name           Zen Agent
// @description    Native Zendia-style AI agent side panel and ACP browser bridge for Zen Browser
// @include        chrome://browser/content/browser.xhtml
// ==/UserScript==

(function initZenAgent() {
  if (window.__zenAgentInitialized) return;
  try {
    if (window.PrivateBrowsingUtils?.isWindowPrivate?.(window)) return;
  } catch {
    return;
  }
  window.__zenAgentInitialized = true;

  const STATE = {
    windowId: typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `win-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    port: 47123,
    token: "",
    uiToken: "",
    nodePath: "",
    bridgeEntry: "",
    launcherVbs: "",
    autoLaunchAttemptedAt: 0,
    lastFocusedAt: 0,
    unloading: false,
    ws: null,
    open: false,
    mode: "split", // split | slide | float
    width: 400,
    hideTimer: null,
    syncTimer: null,
    resizing: false,
    pointerInDock: false,
    dockEl: null,
    browserEl: null,
    edgeStickEl: null,
    tabIdCounter: 1,
    tabMap: new WeakMap(),
  };

  function parseAllowedHttpUri(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) {
      throw new Error("URL must be a non-empty string");
    }
    let uri;
    try {
      uri = Services.io.newURI(rawUrl.trim());
    } catch {
      throw new Error("Invalid URL");
    }
    if (uri.scheme !== "http" && uri.scheme !== "https") {
      throw new Error(`Disallowed URL scheme: ${uri.scheme}: (only http and https are allowed)`);
    }
    return uri;
  }

  function createUnprivilegedPrincipal(tab) {
    const userContextId = Number(tab?.getAttribute?.("usercontextid") || 0) || 0;
    return Services.scriptSecurityManager.createNullPrincipal({ userContextId });
  }

  function getTabId(tab) {
    let id = STATE.tabMap.get(tab);
    if (!id) {
      id = tab.linkedPanel || `tab-${STATE.tabIdCounter++}`;
      STATE.tabMap.set(tab, id);
    }
    return id;
  }

  function findTabById(tabId) {
    if (!tabId) return gBrowser.selectedTab;
    for (const tab of gBrowser.tabs) {
      if (getTabId(tab) === tabId) return tab;
    }
    return null;
  }

  function serializeTab(tab) {
    const browser = tab.linkedBrowser;
    const url = browser?.currentURI?.spec || "";
    const workspaceId = tab.getAttribute("zen-workspace-id") || undefined;
    const essential = tab.hasAttribute("zen-essential");
    const unloaded = tab.hasAttribute("pending") || tab.hasAttribute("discarded");
    const inSplit = tab.hasAttribute("split-view");
    const ghost = tab.hasAttribute("data-zen-agent-ghost");
    return {
      id: getTabId(tab),
      windowId: 1,
      title: tab.label || url || "Untitled",
      url,
      favIconUrl: tab.image || undefined,
      active: tab === gBrowser.selectedTab,
      pinned: Boolean(tab.pinned),
      essential,
      unloaded,
      audible: Boolean(tab.soundPlaying),
      isPrivate: PrivateBrowsingUtils.isWindowPrivate(window),
      workspaceId,
      inSplit,
      ghost,
    };
  }

  function collectTabs() {
    const out = [];
    for (const tab of gBrowser.tabs) {
      out.push(serializeTab(tab));
    }
    return out;
  }

  function registerActorOnce() {
    if (window.__zenAgentActorRegistered) return;
    window.__zenAgentActorRegistered = true;

    try {
      const chromeDir = Services.dirsvc.get("UChrm", Ci.nsIFile);
      const manifest = chromeDir.clone();
      manifest.append("zen-agent");
      manifest.append("chrome.manifest");
      if (manifest.exists()) {
        Components.manager.QueryInterface(Ci.nsIComponentRegistrar).autoRegister(manifest);
      }
    } catch (e) {
      console.warn("[zen-agent] chrome.manifest registration:", e);
    }

    try {
      ChromeUtils.registerWindowActor("ZenAgent", {
        parent: { esModuleURI: "chrome://zen-agent/content/actors/ZenAgentParent.sys.mjs" },
        child: { esModuleURI: "chrome://zen-agent/content/actors/ZenAgentChild.sys.mjs" },
        matches: ["http://*/*", "https://*/*"],
        safeForUntrustedWebProcess: true,
        allFrames: false,
      });
    } catch (e) {
      // Already registered in another browser window
      if (!String(e).includes("Already registered")) {
        console.warn("[zen-agent] registerWindowActor:", e);
      }
    }
  }

  function injectStylesheetIfNeeded() {
    try {
      const sss = Cc["@mozilla.org/content/style-sheet-service;1"].getService(Ci.nsIStyleSheetService);
      const uri = Services.io.newURI("chrome://zen-agent/content/zen-agent.css");
      if (!sss.sheetRegistered(uri, sss.USER_SHEET)) {
        sss.loadAndRegisterSheet(uri, sss.USER_SHEET);
      }
    } catch (e) {
      console.warn("[zen-agent] stylesheet load:", e);
    }
  }

  async function loadBridgeConfig() {
    try {
      const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
      const cfgPath = PathUtils.join(home, ".zen-agent", "bridge.json");
      const raw = await IOUtils.readUTF8(cfgPath);
      const parsed = JSON.parse(raw);
      if (parsed.port) STATE.port = Number(parsed.port);
      if (parsed.token) STATE.token = String(parsed.token);
      if (parsed.uiToken) STATE.uiToken = String(parsed.uiToken);
      if (parsed.nodePath) STATE.nodePath = String(parsed.nodePath);
      if (parsed.bridgeEntry) STATE.bridgeEntry = String(parsed.bridgeEntry);
      if (parsed.launcherVbs) STATE.launcherVbs = String(parsed.launcherVbs);
      return Boolean(STATE.token);
    } catch {
      return false;
    }
  }

  async function computeHmacHex(secret, message) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
    return Array.from(new Uint8Array(sig))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  async function isBridgeHealthy() {
    if (!STATE.token) return false;
    try {
      const nonceBytes = new Uint8Array(16);
      crypto.getRandomValues(nonceBytes);
      const nonce = Array.from(nonceBytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 900);
      const res = await fetch(`http://127.0.0.1:${STATE.port}/api/auth/verify?nonce=${nonce}`, {
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      if (!res.ok) return false;
      const data = await res.json();
      if (!data?.ok || typeof data.proof !== "string") return false;
      const expected = await computeHmacHex(STATE.token, `zen-agent-bridge:${nonce}`);
      return data.proof.toLowerCase() === expected.toLowerCase();
    } catch {
      return false;
    }
  }

  function spawnHiddenBridge() {
    const now = Date.now();
    if (now - STATE.autoLaunchAttemptedAt < 15000) return false;
    STATE.autoLaunchAttemptedAt = now;

    try {
      const isWin = Services.appinfo.OS === "WINNT";
      if (isWin && STATE.launcherVbs) {
        const vbsFile = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        vbsFile.initWithPath(STATE.launcherVbs);
        if (!vbsFile.exists()) return false;

        const wscript = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        wscript.initWithPath("C:\\Windows\\System32\\wscript.exe");
        if (!wscript.exists()) return false;

        const proc = Cc["@mozilla.org/process/util;1"].createInstance(Ci.nsIProcess);
        proc.init(wscript);
        proc.runw(false, [STATE.launcherVbs], 1);
        return true;
      }

      if (!isWin && STATE.nodePath && STATE.bridgeEntry) {
        const nodeFile = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        nodeFile.initWithPath(STATE.nodePath);
        const entryFile = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        entryFile.initWithPath(STATE.bridgeEntry);
        if (!nodeFile.exists() || !entryFile.exists()) return false;

        const proc = Cc["@mozilla.org/process/util;1"].createInstance(Ci.nsIProcess);
        proc.init(nodeFile);
        proc.runw(false, [STATE.bridgeEntry, "--auto-exit"], 2);
        return true;
      }
    } catch (err) {
      console.warn("[zen-agent] auto-start bridge failed:", err);
    }
    return false;
  }

  async function ensureBridgeRunning() {
    const loaded = await loadBridgeConfig();
    if (!loaded) return false;
    if (await isBridgeHealthy()) return true;
    const spawned = spawnHiddenBridge();
    if (!spawned) return false;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 350));
      await loadBridgeConfig();
      if (await isBridgeHealthy()) return true;
    }
    return false;
  }

  function buildPanelUrl() {
    return `http://127.0.0.1:${STATE.port}/?token=${encodeURIComponent(STATE.uiToken)}`;
  }

  function buildDock() {
    const browserContainer = document.getElementById("browser") || document.documentElement;
    if (document.getElementById("zen-agent-dock")) return;

    const dock = document.createElement("div");
    dock.id = "zen-agent-dock";
    dock.dataset.mode = STATE.mode;
    dock.classList.add("za-hidden");
    dock.style.setProperty("--za-width", `${STATE.width}px`);

    const resizer = document.createElement("div");
    resizer.id = "zen-agent-resizer";
    resizer.title = "Resize Zen Agent panel";

    const iframe = document.createXULElement("browser");
    iframe.id = "zen-agent-browser";
    iframe.setAttribute("type", "content");
    iframe.setAttribute("remote", "true");
    iframe.setAttribute("maychangeremoteness", "true");
    iframe.setAttribute("disableglobalhistory", "true");
    iframe.setAttribute("flex", "1");

    dock.append(resizer, iframe);
    browserContainer.appendChild(dock);

    const edgeStick = document.createElement("div");
    edgeStick.id = "zen-agent-edge-stick";
    document.documentElement.appendChild(edgeStick);

    STATE.dockEl = dock;
    STATE.browserEl = iframe;
    STATE.edgeStickEl = edgeStick;

    setupResizer(resizer, dock);
    setupSlideAutoHide(dock, edgeStick);
    setupDragDrop(dock, edgeStick);
    addToolbarButton();
    addTabContextMenuItem();
    addPageContextMenuItem();
    bindKeyboardShortcut();
  }

  function setupResizer(resizer, dock) {
    let startX = 0;
    let startWidth = STATE.width;

    resizer.addEventListener("mousedown", (e) => {
      e.preventDefault();
      STATE.resizing = true;
      startX = e.screenX;
      startWidth = dock.getBoundingClientRect().width || STATE.width;
      resizer.classList.add("za-resizing");

      const onMove = (ev) => {
        const delta = startX - ev.screenX;
        const next = Math.max(300, Math.min(720, Math.round(startWidth + delta)));
        STATE.width = next;
        dock.style.setProperty("--za-width", `${next}px`);
      };
      const onUp = () => {
        STATE.resizing = false;
        resizer.classList.remove("za-resizing");
        window.removeEventListener("mousemove", onMove, true);
        window.removeEventListener("mouseup", onUp, true);
      };
      window.addEventListener("mousemove", onMove, true);
      window.addEventListener("mouseup", onUp, true);
    });
  }

  function setupSlideAutoHide(dock, edgeStick) {
    edgeStick.addEventListener("mouseenter", () => {
      if (STATE.mode === "slide" && !STATE.open) {
        setPanelOpen(true);
      }
    });

    dock.addEventListener("mouseenter", () => {
      STATE.pointerInDock = true;
      if (STATE.hideTimer) {
        clearTimeout(STATE.hideTimer);
        STATE.hideTimer = null;
      }
    });

    dock.addEventListener("mouseleave", () => {
      STATE.pointerInDock = false;
      if (STATE.mode !== "slide" || STATE.resizing || !STATE.open) return;
      STATE.hideTimer = setTimeout(() => {
        if (!STATE.pointerInDock && STATE.mode === "slide" && !STATE.resizing) {
          setPanelOpen(false);
        }
      }, 420);
    });
  }

  function setupDragDrop(dock, edgeStick) {
    const onDragOver = (e) => {
      e.preventDefault();
      if (!STATE.open) setPanelOpen(true);
      dock.classList.add("za-drag-over");
    };
    const onDragLeave = () => dock.classList.remove("za-drag-over");
    const onDrop = (e) => {
      e.preventDefault();
      dock.classList.remove("za-drag-over");
      const draggedTab = e.dataTransfer?.mozGetDataAt?.("application/x-moz-tabbrowser-tab", 0);
      if (draggedTab) {
        sendWs({ type: "zen.mention", tabs: [serializeTab(draggedTab)] });
        return;
      }
      const droppedText = e.dataTransfer?.getData("text/plain");
      if (droppedText) {
        sendWs({ type: "zen.mention", tabs: [serializeTab(gBrowser.selectedTab)], promptPrefix: droppedText });
      }
    };

    edgeStick.addEventListener("dragover", onDragOver);
    dock.addEventListener("dragover", onDragOver);
    dock.addEventListener("dragleave", onDragLeave);
    dock.addEventListener("drop", onDrop);
  }

  function addToolbarButton() {
    if (document.getElementById("zen-agent-toggle-btn")) return;
    const host =
      document.getElementById("zen-sidebar-top-buttons") ||
      document.getElementById("nav-bar-customization-target") ||
      document.getElementById("nav-bar");
    if (!host) return;

    const btn = document.createXULElement("toolbarbutton");
    btn.id = "zen-agent-toggle-btn";
    btn.className = "toolbarbutton-1 chromeclass-toolbar-additional";
    btn.setAttribute("label", "Zen Agent");
    btn.setAttribute("tooltiptext", "Toggle Zen Agent (Alt+E)");
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.9");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const rect = document.createElementNS(svgNS, "rect");
    rect.setAttribute("x", "3");
    rect.setAttribute("y", "4");
    rect.setAttribute("width", "18");
    rect.setAttribute("height", "16");
    rect.setAttribute("rx", "3");
    const p1 = document.createElementNS(svgNS, "path");
    p1.setAttribute("d", "M15 4v16");
    const p2 = document.createElementNS(svgNS, "path");
    p2.setAttribute("d", "M8.5 10.5l1.5 1.5-1.5 1.5");
    svg.append(rect, p1, p2);
    btn.appendChild(svg);
    btn.addEventListener("command", () => setPanelOpen(!STATE.open));
    host.appendChild(btn);
  }

  function addTabContextMenuItem() {
    const menu = document.getElementById("tabContextMenu");
    if (!menu || document.getElementById("zen-agent-mention-tab")) return;
    const item = document.createXULElement("menuitem");
    item.id = "zen-agent-mention-tab";
    item.setAttribute("label", "Mention in Zen Agent");
    item.addEventListener("command", () => {
      const targetTab = window.TabContextMenu?.contextTab || gBrowser.selectedTab;
      if (!targetTab) return;
      setPanelOpen(true);
      sendWs({ type: "zen.mention", tabs: [serializeTab(targetTab)] });
    });
    menu.appendChild(item);
  }

  function addPageContextMenuItem() {
    const menu = document.getElementById("contentAreaContextMenu");
    if (!menu || document.getElementById("zen-agent-ask-page")) return;

    const sep = document.createXULElement("menuseparator");
    sep.id = "zen-agent-context-sep";

    const item = document.createXULElement("menuitem");
    item.id = "zen-agent-ask-page";
    item.setAttribute("label", "Ask Zen Agent");

    menu.addEventListener("popupshowing", () => {
      const hasSel = Boolean(window.gContextMenu?.isTextSelected);
      item.setAttribute("label", hasSel ? "Ask Zen Agent about selection" : "Ask Zen Agent about this page");
    });

    item.addEventListener("command", () => {
      const tab = gBrowser.selectedTab;
      if (!tab) return;
      const rawSel = (
        window.gContextMenu?.selectionInfo?.fullText ||
        window.gContextMenu?.textSelected ||
        ""
      ).trim();

      setPanelOpen(true);
      if (rawSel) {
        const quoted = rawSel
          .slice(0, 4000)
          .split(/\r?\n/)
          .map((l) => `> ${l}`)
          .join("\n");
        sendWs({
          type: "zen.mention",
          tabs: [serializeTab(tab)],
          promptPrefix: `${quoted}\n\n`,
        });
      } else {
        sendWs({
          type: "zen.mention",
          tabs: [serializeTab(tab)],
        });
      }
    });

    menu.append(sep, item);
  }

  function bindKeyboardShortcut() {
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyE") {
          e.preventDefault();
          setPanelOpen(!STATE.open);
        }
      },
      true
    );
  }

  async function ensurePanelLoaded() {
    if (!STATE.browserEl) return;
    const verified = await ensureBridgeRunning();
    if (!verified || !STATE.uiToken) return;
    const target = buildPanelUrl();
    if (STATE.browserEl.currentURI?.spec !== target) {
      STATE.browserEl.setAttribute("src", target);
    }
  }

  function setPanelMode(mode) {
    if (!["split", "slide", "float"].includes(mode)) return;
    STATE.mode = mode;
    if (STATE.dockEl) {
      STATE.dockEl.dataset.mode = mode;
      STATE.dockEl.classList.remove("za-collapsed");
      if (!STATE.open) {
        if (mode === "slide") {
          STATE.dockEl.classList.remove("za-hidden");
          STATE.dockEl.classList.add("za-collapsed");
        } else {
          STATE.dockEl.classList.add("za-hidden");
        }
      }
    }
    if (STATE.edgeStickEl) {
      STATE.edgeStickEl.style.display = mode === "slide" ? "block" : "none";
    }
  }

  function isWindowFocused() {
    try {
      const activeWin = Services.focus?.activeWindow;
      if (activeWin) {
        return activeWin === window || activeWin.top === window;
      }
      if (typeof document?.hasFocus === "function" && document.hasFocus()) {
        return true;
      }
      if (Services.wm?.getMostRecentWindow) {
        return Services.wm.getMostRecentWindow("navigator:browser") === window;
      }
    } catch {}
    return false;
  }

  function setPanelOpen(open) {
    STATE.open = Boolean(open);
    if (!STATE.dockEl) return;

    if (STATE.open) {
      STATE.lastFocusedAt = Date.now();
      sendWs({ type: "zen.windowFocus" });
      ensurePanelLoaded();
      STATE.dockEl.classList.remove("za-hidden");
      STATE.dockEl.classList.remove("za-collapsed");
    } else if (STATE.mode === "slide") {
      STATE.dockEl.classList.remove("za-hidden");
      STATE.dockEl.classList.add("za-collapsed");
    } else {
      STATE.dockEl.classList.add("za-hidden");
    }
  }

  function sendWs(payload) {
    if (STATE.ws && STATE.ws.readyState === WebSocket.OPEN) {
      STATE.ws.send(JSON.stringify(payload));
    }
  }

  function scheduleTabSync() {
    if (STATE.syncTimer) clearTimeout(STATE.syncTimer);
    STATE.syncTimer = setTimeout(() => {
      STATE.syncTimer = null;
      sendWs({ type: "zen.tabs", tabs: collectTabs() });
    }, 120);
  }

  function bindTabListeners() {
    const tc = gBrowser.tabContainer;
    for (const ev of ["TabOpen", "TabClose", "TabSelect", "TabAttrModified", "TabPinned", "TabUnpinned"]) {
      tc.addEventListener(ev, scheduleTabSync);
    }
  }

  async function wakeTabIfNeeded(tab) {
    if (!tab) return;
    const isUnloaded =
      tab.hasAttribute("pending") ||
      tab.hasAttribute("discarded") ||
      !tab.linkedBrowser?.browsingContext?.currentWindowGlobal;
    if (!isUnloaded) return;

    try {
      if (typeof gBrowser.warmupTab === "function") {
        gBrowser.warmupTab(tab);
      }
    } catch {}

    const browser = tab.linkedBrowser;
    const loadDone = browser ? waitForLoad(browser, 8000) : Promise.resolve();
    try {
      if (typeof gBrowser.reloadTab === "function") {
        gBrowser.reloadTab(tab);
      } else if (browser && typeof browser.reload === "function") {
        browser.reload();
      }
    } catch {
      try {
        if (typeof gBrowser._insertBrowser === "function") {
          gBrowser._insertBrowser(tab);
        }
      } catch {}
    }
    await loadDone;
  }

  async function waitForLoad(browser, timeoutMs = 12000) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          browser.removeProgressListener(listener);
        } catch {}
        resolve();
      };
      const listener = {
        QueryInterface: ChromeUtils.generateQI(["nsIWebProgressListener", "nsISupportsWeakReference"]),
        onStateChange(_wp, _req, flags) {
          if (flags & Ci.nsIWebProgressListener.STATE_STOP) {
            setTimeout(finish, 250);
          }
        },
      };
      const timer = setTimeout(finish, timeoutMs);
      try {
        browser.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_STATE_DOCUMENT);
      } catch {
        setTimeout(finish, 800);
      }
    });
  }

  async function runActorQuery(tab, name, data) {
    await wakeTabIfNeeded(tab);
    const bc = tab.linkedBrowser?.browsingContext;
    const wgp = bc?.currentWindowGlobal;
    if (!wgp) {
      throw new Error("Target tab does not have an active document.");
    }
    const actor = wgp.getActor("ZenAgent");
    return actor.sendQuery(name, data);
  }

  async function handleRpc(id, method, params) {
    try {
      let result;
      switch (method) {
        case "list_tabs":
          result = collectTabs();
          break;
        case "snapshot": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          result = await runActorQuery(tab, "ZenAgent:Snapshot", { maxChars: params.maxChars });
          break;
        }
        case "read_page": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          result = await runActorQuery(tab, "ZenAgent:ReadPage", {
            offset: params.offset,
            maxChars: params.maxChars,
          });
          break;
        }
        case "click": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          result = await runActorQuery(tab, "ZenAgent:Click", {
            ref: params.ref,
            selector: params.selector,
          });
          break;
        }
        case "type": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          result = await runActorQuery(tab, "ZenAgent:Type", params);
          break;
        }
        case "scroll": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          result = await runActorQuery(tab, "ZenAgent:Scroll", params);
          break;
        }
        case "navigate": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          const uri = parseAllowedHttpUri(params.url);
          const browser = tab.linkedBrowser;
          const loadDone = waitForLoad(browser);
          browser.loadURI(uri, {
            triggeringPrincipal: createUnprivilegedPrincipal(tab),
          });
          await loadDone;
          scheduleTabSync();
          result = { ok: true, tabId: getTabId(tab), url: browser.currentURI?.spec || uri.spec };
          break;
        }
        case "open_tab": {
          const uri = parseAllowedHttpUri(params.url);
          const isGhost = params.hidden !== false && params.background !== false;
          const tab = gBrowser.addTab(uri.spec, {
            triggeringPrincipal: createUnprivilegedPrincipal(gBrowser.selectedTab),
            inBackground: params.background !== false,
          });
          if (isGhost) {
            tab.setAttribute("data-zen-agent-ghost", "true");
            try {
              if (!tab.muted) tab.toggleMuteAudio();
            } catch {}
            try {
              gBrowser.hideTab(tab);
            } catch {}
          }
          await waitForLoad(tab.linkedBrowser);
          scheduleTabSync();
          result = serializeTab(tab);
          break;
        }
        case "reveal_tab": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          tab.removeAttribute("data-zen-agent-ghost");
          try {
            gBrowser.showTab(tab);
          } catch {}
          try {
            if (tab.muted) tab.toggleMuteAudio();
          } catch {}
          gBrowser.selectedTab = tab;
          window.focus();
          scheduleTabSync();
          result = { ok: true, tabId: getTabId(tab) };
          break;
        }
        case "close_ghost_tabs": {
          const ghosts = Array.from(gBrowser.tabs).filter((t) => t.hasAttribute("data-zen-agent-ghost"));
          for (const t of ghosts) {
            try {
              gBrowser.removeTab(t);
            } catch {}
          }
          scheduleTabSync();
          result = { ok: true, closed: ghosts.length };
          break;
        }
        case "close_tab": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          gBrowser.removeTab(tab);
          scheduleTabSync();
          result = { ok: true };
          break;
        }
        case "focus_tab": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          if (tab.hasAttribute("data-zen-agent-ghost")) {
            tab.removeAttribute("data-zen-agent-ghost");
            try {
              gBrowser.showTab(tab);
            } catch {}
          }
          gBrowser.selectedTab = tab;
          window.focus();
          scheduleTabSync();
          result = { ok: true, tabId: getTabId(tab) };
          break;
        }
        case "go_back": {
          const tab = findTabById(params.tabId);
          if (!tab) throw new Error("Tab not found");
          tab.linkedBrowser.goBack();
          result = { ok: true };
          break;
        }
        default:
          throw new Error(`Unknown RPC method: ${method}`);
      }
      sendWs({ type: "zen.rpcResult", id, ok: true, result });
    } catch (err) {
      sendWs({ type: "zen.rpcResult", id, ok: false, error: err?.message || String(err) });
    }
  }

  function applyTabBusy(tabIds, sessionId) {
    const idSet = new Set(tabIds || []);
    for (const tab of gBrowser.tabs) {
      if (idSet.has(getTabId(tab))) {
        if (sessionId) {
          tab.setAttribute("data-zen-agent-busy", "true");
        } else {
          tab.removeAttribute("data-zen-agent-busy");
        }
      }
    }
  }

  async function connectBridge() {
    const ok = await ensureBridgeRunning();
    if (!ok) {
      setTimeout(connectBridge, 3500);
      return;
    }

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${STATE.port}/ws/zen?token=${encodeURIComponent(STATE.token)}`);
      STATE.ws = ws;

      ws.addEventListener("open", () => {
        const focused = isWindowFocused();
        if (focused) {
          STATE.lastFocusedAt = Date.now();
        }
        sendWs({
          type: "zen.hello",
          windowId: STATE.windowId,
          zenVersion: Services.appinfo.version,
          panelMode: STATE.mode,
          focused,
          lastFocusedAt: STATE.lastFocusedAt,
        });
        sendWs({ type: "zen.tabs", tabs: collectTabs() });
        if (STATE.open) ensurePanelLoaded();
      });

      ws.addEventListener("message", (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          if (msg.type === "zen.rpc") {
            handleRpc(msg.id, msg.method, msg.params || {});
          } else if (msg.type === "zen.tabBusy") {
            applyTabBusy(msg.tabIds, msg.sessionId);
          } else if (msg.type === "zen.setPanelMode") {
            setPanelMode(msg.mode);
          } else if (msg.type === "zen.togglePanel") {
            setPanelOpen(msg.open ?? !STATE.open);
          }
        } catch (e) {
          console.error("[zen-agent] ws message error:", e);
        }
      });

      ws.addEventListener("close", () => {
        if (STATE.ws === ws) STATE.ws = null;
        if (!STATE.unloading) {
          setTimeout(connectBridge, 3000);
        }
      });

      ws.addEventListener("error", () => {
        try {
          ws.close();
        } catch {}
      });
    } catch {
      setTimeout(connectBridge, 3500);
    }
  }

  function start() {
    registerActorOnce();
    injectStylesheetIfNeeded();
    buildDock();
    setPanelMode(STATE.mode);
    bindTabListeners();
    if (isWindowFocused()) {
      STATE.lastFocusedAt = Date.now();
    }
    window.addEventListener("activate", () => {
      STATE.lastFocusedAt = Date.now();
      sendWs({ type: "zen.windowFocus" });
    });
    window.addEventListener("unload", () => {
      STATE.unloading = true;
      try {
        STATE.ws?.close();
      } catch {}
    });
    connectBridge();
  }

  if (gBrowserInit?.delayedStartupFinished) {
    start();
  } else {
    Services.obs.addObserver(
      {
        observe(subject) {
          if (subject !== window) return;
          Services.obs.removeObserver(this, "browser-delayed-startup-finished");
          start();
        },
      },
      "browser-delayed-startup-finished"
    );
  }
})();

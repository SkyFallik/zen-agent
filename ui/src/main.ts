import type {
  AgentDescriptor,
  BridgeSettings,
  BridgeToUiMessage,
  PanelMode,
  SessionSummary,
  UiToBridgeMessage,
  ZenTab,
} from "../../bridge/src/protocol.js";
import { ICONS } from "./icons.js";
import { renderMarkdown } from "./markdown.js";

interface MentionRef {
  id: string;
  title: string;
  url: string;
  favIconUrl?: string;
}

const state = {
  ws: null as WebSocket | null,
  connected: false,
  zenConnected: false,
  agents: [] as AgentDescriptor[],
  tabs: [] as ZenTab[],
  sessions: [] as SessionSummary[],
  activeSessionId: null as string | null,
  settings: {
    defaultAgentId: "agy",
    panelMode: "split" as PanelMode,
    autoApproveReadTools: true,
    cwd: "",
  } as BridgeSettings,
  mentions: [] as MentionRef[],
  pickerOpen: false,
  pickerQuery: "",
  pickerIndex: 0,
  mentionStartIdx: -1,
  sessionsMenuOpen: false,
  ghostListExpanded: false,
  expandedToolGroups: new Set<string>(),
  toastTimer: null as number | null,
  pendingNewChatToast: false,
};

const el = {
  zenDot: document.getElementById("zen-dot") as HTMLElement,
  agentSelect: document.getElementById("agent-select") as HTMLButtonElement,
  agentName: document.querySelector(".agent-name") as HTMLElement,
  choiceMenu: document.getElementById("choice-menu") as HTMLElement,
  composerCard: document.getElementById("composer-card") as HTMLElement,
  btnNewChat: document.getElementById("btn-new-chat") as HTMLButtonElement,
  btnSessions: document.getElementById("btn-sessions") as HTMLButtonElement,
  sessionTriggerLabel: document.getElementById("session-trigger-label") as HTMLElement,
  sessionTriggerCount: document.getElementById("session-trigger-count") as HTMLElement,
  sessionTriggerChevron: document.getElementById("session-trigger-chevron") as HTMLElement,
  sessionPopover: document.getElementById("session-popover") as HTMLElement,
  btnClosePanel: document.getElementById("btn-close-panel") as HTMLButtonElement,
  modeButtons: Array.from(document.querySelectorAll<HTMLButtonElement>(".mode-btn")),
  accountBar: document.getElementById("account-bar") as HTMLElement,
  toast: document.getElementById("toast") as HTMLElement,
  banner: document.getElementById("banner") as HTMLElement,
  stream: document.getElementById("stream") as HTMLElement,
  ghostBar: document.getElementById("ghost-bar") as HTMLElement,
  mentionPicker: document.getElementById("mention-picker") as HTMLElement,
  chipsRow: document.getElementById("chips-row") as HTMLElement,
  input: document.getElementById("composer-input") as HTMLTextAreaElement,
  btnMention: document.getElementById("btn-mention") as HTMLButtonElement,
  configControls: document.getElementById("config-controls") as HTMLElement,
  turnTimer: document.getElementById("turn-timer") as HTMLElement,
  btnStop: document.getElementById("btn-stop") as HTMLButtonElement,
  btnSend: document.getElementById("btn-send") as HTMLButtonElement,
};

let configKey = "";
let sessionsKey = "";
let accountKey = "";

document.getElementById("chat-icon")!.innerHTML = ICONS.chat;
el.agentSelect.querySelector(".chevron")!.innerHTML = ICONS.chevron;
el.btnNewChat.innerHTML = ICONS.plus;
el.btnClosePanel.innerHTML = ICONS.close;
el.sessionTriggerChevron.innerHTML = ICONS.chevron;
el.btnSend.innerHTML = `<span>Steer</span>${ICONS.send}`;
el.btnStop.innerHTML = ICONS.stop;
for (const btn of el.modeButtons) {
  const m = btn.dataset.mode as PanelMode;
  btn.innerHTML = ICONS[m];
  btn.setAttribute("aria-label", m[0].toUpperCase() + m.slice(1));
}

function showToast(message: string): void {
  if (state.toastTimer !== null) {
    window.clearTimeout(state.toastTimer);
  }
  el.toast.textContent = message;
  el.toast.classList.remove("hidden");
  state.toastTimer = window.setTimeout(() => {
    el.toast.classList.add("hidden");
    state.toastTimer = null;
  }, 1900);
}

function send(msg: UiToBridgeMessage): void {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(msg));
  }
}

function getActiveSession(): SessionSummary | undefined {
  return state.sessions.find((s) => s.id === state.activeSessionId) || state.sessions[0];
}

function shortHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function connectWs(): void {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("token") || "";
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${proto}//${window.location.host}/ws/ui?token=${encodeURIComponent(token)}`;

  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener("open", () => {
    state.connected = true;
    renderAll();
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data)) as BridgeToUiMessage;
    handleBridgeMessage(msg);
  });

  ws.addEventListener("close", () => {
    state.connected = false;
    renderAll();
    setTimeout(connectWs, 1800);
  });
}

function handleBridgeMessage(msg: BridgeToUiMessage): void {
  switch (msg.type) {
    case "bootstrap":
      state.agents = msg.agents;
      state.tabs = msg.tabs;
      renderGhostBar();
      renderChips();
      state.sessions = msg.sessions;
      state.zenConnected = msg.zenConnected;
      state.settings = msg.settings;
      if (!state.activeSessionId && state.sessions.length > 0) {
        state.activeSessionId = state.sessions[0].id;
      } else if (state.sessions.length === 0) {
        send({ type: "session.create", agentId: state.settings.defaultAgentId });
      }
      renderAll();
      break;
    case "zen.status":
      state.zenConnected = msg.connected;
      renderTopbar();
      renderBanner();
      break;
    case "tabs.updated":
      state.tabs = msg.tabs;
      renderChips();
      renderGhostBar();
      if (state.pickerOpen) renderMentionPicker();
      if ((getActiveSession()?.messages.length ?? 0) === 0) renderStream();
      break;
    case "session.updated": {
      const idx = state.sessions.findIndex((s) => s.id === msg.session.id);
      if (idx >= 0) {
        state.sessions[idx] = msg.session;
      } else {
        state.sessions.unshift(msg.session);
        state.activeSessionId = msg.session.id;
        if (state.pendingNewChatToast) {
          state.pendingNewChatToast = false;
          showToast("New chat created");
          el.input.focus();
        }
      }
      renderAll();
      break;
    }
    case "session.removed":
      state.sessions = state.sessions.filter((s) => s.id !== msg.sessionId);
      if (state.activeSessionId === msg.sessionId) {
        state.activeSessionId = state.sessions[0]?.id || null;
      }
      if (state.sessions.length === 0) {
        send({ type: "session.create", agentId: el.agentSelect.value || state.settings.defaultAgentId });
      }
      renderAll();
      break;
    case "composer.mention":
      for (const t of msg.tabs) {
        addMention({ id: t.id, title: t.title, url: t.url, favIconUrl: t.favIconUrl });
      }
      if (msg.promptPrefix) {
        el.input.value = msg.promptPrefix + (el.input.value ? "\n" + el.input.value : "");
        autoResizeInput();
      }
      el.input.focus();
      renderChips();
      renderComposerState();
      break;
    case "settings.updated":
      state.settings = msg.settings;
      renderTopbar();
      break;
  }
}

function addMention(tab: MentionRef): void {
  if (!state.mentions.some((m) => m.id === tab.id)) {
    state.mentions.push(tab);
  }
}

function renderAll(): void {
  const pinned = nearBottom();
  renderTopbar();
  renderAccountBar();
  renderSessionsPopover();
  renderBanner();
  renderConfigControls();
  renderComposerState();
  renderStream(pinned);
}

function renderAccountBar(): void {
  const session = getActiveSession();
  const busy = session?.status === "running" || session?.status === "connecting";
  const key = JSON.stringify([session?.id, session?.account, session?.canLogout, session?.status === "auth_required", busy]);
  if (accountKey === key) return;
  accountKey = key;
  if (!session || (!session.account && session.status !== "auth_required")) {
    el.accountBar.classList.add("hidden");
    el.accountBar.innerHTML = "";
    return;
  }

  el.accountBar.classList.remove("hidden");
  el.accountBar.innerHTML = "";

  const icon = document.createElement("span");
  icon.className = "account-icon";
  icon.innerHTML = ICONS.user;

  const label = document.createElement("span");
  label.className = "account-label";
  if (session.status === "auth_required") {
    label.textContent = "Not signed in";
  } else {
    const acc = session.account!;
    label.textContent = acc.email || acc.label;
    label.title = [acc.name, acc.email, acc.organization].filter(Boolean).join(" · ") || acc.label;
  }

  el.accountBar.append(icon, label);

  if (session.account?.tier) {
    const tier = document.createElement("span");
    tier.className = "account-tier";
    tier.title = tier.textContent = session.account.tier;
    el.accountBar.appendChild(tier);
  }

  const actions = document.createElement("div");
  actions.className = "account-actions";

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "account-btn";
  refreshBtn.title = "Refresh connected account info";
  refreshBtn.innerHTML = ICONS.refresh;
  refreshBtn.setAttribute("aria-label", "Refresh account");
  refreshBtn.onclick = () => {
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      refreshBtn.firstElementChild?.animate({ transform: ["rotate(-180deg)", "rotate(0)"] }, 180);
    }
    send({ type: "session.refreshAccount", sessionId: session.id });
  };
  actions.appendChild(refreshBtn);

  if (session.canLogout && session.status !== "auth_required") {
    const switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = "account-btn";
    switchBtn.textContent = "Switch";
    const busy = session.status === "running" || session.status === "connecting";
    switchBtn.disabled = busy;
    switchBtn.title = busy ? "Stop the current turn before switching accounts" : "Sign out and switch account";
    switchBtn.onclick = () => {
      if (switchBtn.disabled) return;
      send({ type: "session.logout", sessionId: session.id });
    };
    actions.appendChild(switchBtn);
  }

  el.accountBar.appendChild(actions);
}

function renderGhostBar(): void {
  const ghosts = state.tabs.filter((t) => t.ghost);
  if (ghosts.length === 0) {
    state.ghostListExpanded = false;
    el.ghostBar.classList.add("hidden");
    el.ghostBar.innerHTML = "";
    return;
  }

  el.ghostBar.classList.remove("hidden");
  el.ghostBar.innerHTML = "";

  const head = document.createElement("div");
  head.className = "ghost-bar-head";
  const toggle = document.createElement("button");
  toggle.className = "ghost-toggle";
  toggle.setAttribute("aria-expanded", String(state.ghostListExpanded));
  toggle.innerHTML = ICONS.layers;
  const title = document.createElement("span");
  title.className = "ghost-bar-title";
  title.textContent = `${ghosts.length} background tab${ghosts.length === 1 ? "" : "s"}`;
  const closeAll = document.createElement("button");
  closeAll.type = "button";
  closeAll.className = "ghost-bar-close";
  closeAll.textContent = "Close all";
  closeAll.onclick = () => send({ type: "tabs.closeGhosts" });
  toggle.onclick = () => {
    state.ghostListExpanded = !state.ghostListExpanded;
    renderGhostBar();
    el.ghostBar.querySelector<HTMLButtonElement>(".ghost-toggle")?.focus({ preventScroll: true });
  };
  toggle.append(title);
  toggle.insertAdjacentHTML("beforeend", ICONS.chevron);
  head.append(toggle, closeAll);
  el.ghostBar.appendChild(head);

  if (state.ghostListExpanded) {
    const list = document.createElement("div");
    list.className = "ghost-list";
    for (const g of ghosts) {
      const row = document.createElement("div");
      row.className = "ghost-row";
      row.innerHTML = `${renderFavicon(g.favIconUrl)}<span class="ghost-row-title"></span>`;
      (row.querySelector(".ghost-row-title") as HTMLElement).textContent = g.title || shortHost(g.url) || g.url;
      const reveal = document.createElement("button");
      reveal.type = "button";
      reveal.className = "ghost-reveal-btn";
      reveal.innerHTML = `${ICONS.eye}<span>Show</span>`;
      reveal.onclick = () => send({ type: "tab.reveal", tabId: g.id });
      row.appendChild(reveal);
      list.appendChild(row);
    }
    el.ghostBar.appendChild(list);
  }
}

function renderTopbar(): void {
  const online = state.connected && state.zenConnected;
  el.zenDot.className = `status-dot ${online ? "online" : "offline"}`;
  el.zenDot.title = online ? "Connected to Zen Browser" : "Waiting for Zen Browser mod";

  const active = getActiveSession();

  bindChoice(el.agentSelect, "Agent", state.agents.map(a => ({
    value: a.id, name: a.name, disabled: !a.installed,
    description: a.installed ? a.description : "Not installed",
  })), active?.agentId || state.settings.defaultAgentId, agentId => {
    send({ type: "settings.update", patch: { defaultAgentId: agentId } });
    state.pendingNewChatToast = true;
    send({ type: "session.create", agentId });
  });

  el.btnSessions.title = `Chats · ${active?.title || "New chat"}`;
  el.btnSessions.setAttribute("aria-label", el.btnSessions.title);
  el.sessionTriggerLabel.textContent = active?.title || "New chat";
  if (state.sessions.length > 1) {
    el.sessionTriggerCount.textContent = String(state.sessions.length);
    el.sessionTriggerCount.classList.remove("hidden");
  } else {
    el.sessionTriggerCount.classList.add("hidden");
  }
  el.btnSessions.setAttribute("aria-expanded", String(state.sessionsMenuOpen));

  for (const btn of el.modeButtons) {
    btn.classList.toggle("active", btn.dataset.mode === state.settings.panelMode);
    btn.setAttribute("aria-pressed", String(btn.dataset.mode === state.settings.panelMode));
  }
}

function setSessionsMenuOpen(open: boolean): void {
  state.sessionsMenuOpen = open;
  el.btnSessions.setAttribute("aria-expanded", String(open));
  el.sessionPopover.classList.toggle("hidden", !open);
  if (open) {
    closeChoice();
    closePicker();
    renderSessionsPopover();
    positionMenus();
    el.sessionPopover.querySelector<HTMLButtonElement>(".active .session-row-main")?.focus();
  }
}

function renderSessionsPopover(): void {
  if (!state.sessionsMenuOpen) return;
  const active = getActiveSession();
  const key = JSON.stringify([active?.id, state.sessions.map(s => [s.id, s.title, s.agentName, s.messages.length])]);
  if (key === sessionsKey) return;
  sessionsKey = key;
  const scroll = el.sessionPopover.lastElementChild?.scrollTop ?? 0;
  const hadFocus = el.sessionPopover.contains(document.activeElement);
  el.sessionPopover.innerHTML = "";

  const head = document.createElement("div");
  head.className = "session-popover-head";
  const label = document.createElement("span");
  label.textContent = `Chats (${state.sessions.length})`;
  head.appendChild(label);

  if (state.sessions.length > 1) {
    const clearBtn = document.createElement("button");
    clearBtn.className = "session-clear-btn";
    clearBtn.type = "button";
    const emptyOthers = state.sessions.filter((s) => s.id !== active?.id && s.messages.length === 0);
    if (emptyOthers.length > 0) {
      clearBtn.textContent = `Clear empty (${emptyOthers.length})`;
      clearBtn.onclick = (e) => {
        e.stopPropagation();
        for (const s of emptyOthers) {
          send({ type: "session.delete", sessionId: s.id });
        }
        showToast(`Deleted ${emptyOthers.length} empty chat${emptyOthers.length === 1 ? "" : "s"}`);
      };
    } else {
      clearBtn.textContent = "Clear others";
      clearBtn.onclick = (e) => {
        e.stopPropagation();
        const others = state.sessions.filter((s) => s.id !== active?.id);
        for (const s of others) {
          send({ type: "session.delete", sessionId: s.id });
        }
        showToast(`Deleted ${others.length} chat${others.length === 1 ? "" : "s"}`);
      };
    }
    head.appendChild(clearBtn);
  }
  el.sessionPopover.appendChild(head);

  const list = document.createElement("div");
  list.className = "session-popover-list";

  for (const s of state.sessions) {
    const row = document.createElement("div");
    row.className = `session-row ${s.id === active?.id ? "active" : ""}`;


    const dot = document.createElement("span");
    dot.className = "session-row-dot";

    const main = document.createElement("button");
    main.setAttribute("aria-current", String(s.id === active?.id));
    main.className = "session-row-main";
    const title = document.createElement("div");
    title.className = "session-row-title";
    title.title = title.textContent = s.title || "New chat";
    const meta = document.createElement("div");
    meta.className = "session-row-meta";
    const userMsgCount = s.messages.filter((m) => m.role === "user").length;
    const msgLabel = userMsgCount === 0 ? "Empty" : `${userMsgCount} msg${userMsgCount === 1 ? "" : "s"}`;
    meta.textContent = `${s.agentName} · ${msgLabel}`;
    main.append(dot, title, meta);

    const delBtn = document.createElement("button");
    delBtn.className = "session-del-btn";
    delBtn.type = "button";
    delBtn.title = "Delete chat";
    delBtn.setAttribute("aria-label", `Delete ${s.title}`);
    delBtn.innerHTML = ICONS.trash;
    delBtn.onclick = (e) => {
      e.stopPropagation();
      send({ type: "session.delete", sessionId: s.id });
      showToast("Chat deleted");
    };

    main.onclick = () => {
      state.activeSessionId = s.id;
      setSessionsMenuOpen(false);
      renderAll();
      el.input.focus();
    };

    row.append(main, delBtn);
    list.appendChild(row);
  }

  el.sessionPopover.appendChild(list);
  list.scrollTop = scroll;
  if (hadFocus) list.querySelector<HTMLButtonElement>(".active .session-row-main")?.focus({ preventScroll: true });
}

function renderBanner(): void {
  const session = getActiveSession();
  el.banner.innerHTML = "";

  if (!state.connected) {
    el.banner.classList.remove("hidden");
    el.banner.innerHTML = `<div class="banner-title">Reconnecting to local bridge...</div>`;
    return;
  }

  if (session?.status === "auth_required") {
    el.banner.classList.remove("hidden");
    const title = document.createElement("div");
    title.className = "banner-title";
    title.textContent = `${session.agentName} requires sign-in`;
    const desc = document.createElement("div");
    desc.textContent = "Sign in via terminal (e.g. `agy login`) or trigger an auth method below:";
    const actions = document.createElement("div");
    actions.className = "banner-actions";
    for (const m of session.authMethods || []) {
      const btn = document.createElement("button");
      btn.className = "btn-subtle";
      btn.textContent = m.name;
      btn.onclick = () => send({ type: "session.authenticate", sessionId: session.id, methodId: m.id });
      actions.appendChild(btn);
    }
    const retry = document.createElement("button");
    retry.className = "btn-subtle";
    retry.textContent = "Retry connection";
    retry.onclick = () => send({ type: "session.create", agentId: session.agentId });
    actions.appendChild(retry);
    el.banner.append(title, desc, actions);
    return;
  }

  if (session?.status === "error" && session.errorMessage) {
    el.banner.classList.remove("hidden");
    const title = document.createElement("div");
    title.className = "banner-title";
    title.textContent = session.errorMessage;
    el.banner.append(title);
    return;
  }

  if (!state.zenConnected) {
    el.banner.classList.remove("hidden");
    el.banner.innerHTML = `<div class="banner-title">Zen tab bridge offline</div><div>Chat still works, and tab context activates as soon as the Zen mod connects.</div>`;
    return;
  }

  el.banner.classList.add("hidden");
}

let visibleSession: string | undefined;
const renderedMessages = new Map<string, { key: string; node: HTMLElement }>();
let permissionKey = "";

// Keep native disclosure state, keyboard focus and horizontal scroll during streamed updates.
function updateSections(parent: HTMLElement, next: HTMLElement): void {
  const sections = [...next.children] as HTMLElement[];
  const keyed = parent.matches(".msg-assistant, .tool-list");
  const keyOf = (child: HTMLElement) => child.dataset.tool ?? child.className;
  const byKey = new Map<string, HTMLElement>();
  if (keyed) {
    const keys = new Set(sections.map(keyOf));
    for (const child of [...parent.children] as HTMLElement[]) {
      if (keys.has(keyOf(child))) byKey.set(keyOf(child), child);
      else child.remove();
    }
  }
  for (const [index, section] of sections.entries()) {
    const current = parent.children[index];
    const previous = keyed ? byKey.get(keyOf(section)) : current;
    if (!previous) {
      parent.insertBefore(section, current ?? null);
      continue;
    }
    if (previous !== current) parent.insertBefore(previous, current ?? null);
    if (previous.isEqualNode(section)) continue;
    if (previous instanceof HTMLElement && previous.tagName === section.tagName &&
        previous.className === section.className && previous.matches("details, .tool-list, .md")) {
      updateSections(previous, section);
    } else if (previous.matches("summary") && section.matches("summary")) {
      if (previous instanceof HTMLElement) previous.title = section.title;
      previous.replaceChildren(...section.childNodes);
    } else {
      previous.replaceWith(section);
    }
  }
  while (parent.childElementCount > sections.length) parent.lastElementChild!.remove();
}

function nearBottom(): boolean {
  return el.stream.scrollHeight - el.stream.scrollTop - el.stream.clientHeight < 64;
}

function renderStream(pinned = nearBottom()): void {
  const session = getActiveSession();
  const switched = visibleSession !== session?.id;
  const shouldStickBottom = switched || pinned;

  if (switched || !session || !session.messages.length || el.stream.querySelector(".empty-state")) {
    visibleSession = session?.id;
    renderedMessages.clear();
    permissionKey = "";
    el.stream.replaceChildren();
  }

  if (!session || (!session.messages.length && !session.pendingPermission)) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const activeTab = state.tabs.find((t) => t.active);

    empty.append((document.getElementById("landscape") as HTMLTemplateElement).content.cloneNode(true));
    const h = document.createElement("h2");
    h.className = "empty-heading";
    h.textContent = "Zen Agent";
    const sub = document.createElement("p");
    sub.className = "empty-sub";
    sub.textContent = "Ask about a page or use @ to bring in tabs.";
    empty.append(h, sub);

    if (activeTab) {
      const card = document.createElement("button");
      card.title = activeTab.url;
      card.onclick = () => send({ type: "tab.focus", tabId: activeTab.id });
      card.className = "active-tab-card";
      card.innerHTML = `<span class="site-icon">${renderFavicon(activeTab.favIconUrl)}</span><span class="tab-title"></span><span class="tab-host"></span><span class="current-label">Active</span>`;
      (card.querySelector(".tab-title") as HTMLElement).textContent = activeTab.title || "Current tab";
      (card.querySelector(".tab-host") as HTMLElement).textContent = shortHost(activeTab.url);
      empty.append(card);
    }

    const actions = document.createElement("div");
    actions.className = "quick-actions";
    const prompts = [
      [ICONS.steps, "Summarize this page", "Summarize the active tab in key bullets"],
      [ICONS.compare, "Compare open tabs", "Compare my open tabs and highlight the key differences"],
      [ICONS.link, "Find links and key figures", "Extract all important links, prices, or metrics from this page"],
    ];
    for (const [icon, label, prompt] of prompts) {
      const btn = document.createElement("button");
      btn.className = "quick-btn";
      btn.title = prompt;
      btn.innerHTML = `${icon}<span>${label}</span>${ICONS.arrow}`;
      btn.onclick = () => submitPrompt(prompt);
      actions.appendChild(btn);
    }
    empty.append(actions);
    el.stream.append(empty);
    return;
  }

  const ids = new Set(session.messages.map(m => m.id));
  for (const [id, entry] of renderedMessages) {
    if (!ids.has(id)) {
      entry.node.remove();
      renderedMessages.delete(id);
    }
  }
  for (const msg of session.messages) {
    const working = session.status === "running" && session.messages.at(-1) === msg;
    const key = JSON.stringify([msg, working]);
    const old = renderedMessages.get(msg.id);
    if (old?.key === key) continue;

    const node = document.createElement("div");
    if (old) {
      old.key = key;
    } else {
      renderedMessages.set(msg.id, { key, node });
      el.stream.insertBefore(node, el.stream.querySelector(".perm-card"));
    }
    if (msg.role === "user") {
      node.className = "msg msg-user";

      if (msg.mentions && msg.mentions.length > 0) {
        const row = document.createElement("div");
        row.className = "msg-mentions";
        for (const m of msg.mentions) {
          const chip = document.createElement("button");
          chip.className = "tab-chip";
          chip.textContent = `@${m.title}`;
          chip.title = m.url;
          chip.onclick = () => send({ type: "tab.focus", tabId: m.id });
          row.appendChild(chip);
        }
        node.appendChild(row);
      }

      const textEl = document.createElement("div");
      textEl.className = "msg-user-text";
      textEl.textContent = msg.text;
      node.appendChild(textEl);
      if (old) updateSections(old.node, node);
      continue;
    }

    node.className = "msg msg-assistant";

    if (msg.thought) {
      const details = document.createElement("details");
      details.className = "thought-box";
      const sum = document.createElement("summary");
      sum.innerHTML = `${ICONS.thought}<span>Reasoning</span>${ICONS.chevron}`;
      const body = document.createElement("div");
      body.className = "thought-body";
      body.textContent = msg.thought;
      details.append(sum, body);
      node.appendChild(details);
    }

    if (msg.plan && msg.plan.length > 0) {
      const planEl = document.createElement("div");
      planEl.className = "plan-box";
      for (const item of msg.plan) {
        const row = document.createElement("div");
        row.className = `plan-row ${item.status === "completed" ? "done" : ""}`;
        row.textContent = `${item.status === "completed" ? "✓" : "•"} ${item.content}`;
        planEl.appendChild(row);
      }
      node.appendChild(planEl);
    }

    if (msg.tools && msg.tools.length > 0) {
      const group = document.createElement("details");
      group.className = "tool-group";
      group.open = state.expandedToolGroups.has(msg.id);
      group.ontoggle = () => {
        if (!group.isConnected) return;
        if (group.open) state.expandedToolGroups.add(msg.id);
        else state.expandedToolGroups.delete(msg.id);
      };
      const runningTool = [...msg.tools].reverse().find((t) => t.status === "in_progress" || t.status === "pending");
      const failedCount = msg.tools.filter((t) => t.status === "failed").length;
      const overallStatus = runningTool ? "in_progress" : failedCount > 0 ? "failed" : "completed";

      const groupSummary = document.createElement("summary");
      groupSummary.className = "tool-group-summary";
      const summaryLabel = runningTool
        ? `Working · ${formatToolTitle(runningTool.title)} (${msg.tools.length})`
        : failedCount > 0
          ? `${msg.tools.length} step${msg.tools.length === 1 ? "" : "s"} · ${failedCount} failed`
          : `${msg.tools.length} step${msg.tools.length === 1 ? "" : "s"}`;

      groupSummary.innerHTML = `<span class="tool-dot ${overallStatus}"></span><span class="tool-group-label"></span><span class="tool-group-chevron">${ICONS.chevron}</span>`;
      (groupSummary.querySelector(".tool-group-label") as HTMLElement).textContent = summaryLabel;
      groupSummary.title = summaryLabel;
      group.appendChild(groupSummary);

      const list = document.createElement("div");
      list.className = "tool-list";
      for (const t of msg.tools) {
        const d = document.createElement("details");
        d.className = "tool-item";
        d.dataset.tool = t.toolCallId;
        const s = document.createElement("summary");
        s.innerHTML = `<span class="tool-dot ${t.status}"></span><span class="tool-title"></span>`;
        const titleEl = s.querySelector(".tool-title") as HTMLElement;
        titleEl.textContent = formatToolTitle(t.title);
        titleEl.title = t.title;
        d.appendChild(s);
        if (t.rawInput !== undefined || t.rawOutput !== undefined) {
          const detail = document.createElement("div");
          detail.className = "tool-detail";
          const parts: string[] = [];
          if (t.rawInput !== undefined) parts.push(`Input: ${JSON.stringify(t.rawInput, null, 2)}`);
          if (t.rawOutput !== undefined) parts.push(`Output: ${JSON.stringify(t.rawOutput, null, 2)}`);
          detail.textContent = parts.join("\n\n");
          d.appendChild(detail);
        }
        list.appendChild(d);
      }
      group.appendChild(list);
      node.appendChild(group);
    }

    if (msg.text) {
      const md = document.createElement("div");
      md.className = "md";
      md.innerHTML = renderMarkdown(msg.text);
      node.appendChild(md);
    } else if (working && !msg.tools?.some(t => t.status === "in_progress" || t.status === "pending")) {
      const thinking = document.createElement("div");
      thinking.className = "msg-meta";
      thinking.textContent = "Working...";
      node.appendChild(thinking);
    }

    if (msg.error) {
      const err = document.createElement("div");
      err.className = "msg-error";
      err.textContent = msg.error;
      node.appendChild(err);
    }

    if (msg.durationMs) {
      const meta = document.createElement("div");
      meta.className = "msg-meta";
      meta.textContent = `${(msg.durationMs / 1000).toFixed(1)}s`;
      node.appendChild(meta);
    }

    if (old) updateSections(old.node, node);
  }

  const nextPermission = JSON.stringify(session.pendingPermission ?? null);
  const changed = nextPermission !== permissionKey;
  if (changed) el.stream.querySelector(".perm-card")?.remove();
  permissionKey = nextPermission;
  if (changed && session.pendingPermission) {
    const p = session.pendingPermission;
    const card = document.createElement("div");
    card.className = "perm-card";
    const title = document.createElement("div");
    title.className = "perm-title";
    title.innerHTML = ICONS.lock;
    title.append(`Allow ${p.title}?`);
    card.appendChild(title);

    if (p.rawInput !== undefined) {
      const pre = document.createElement("div");
      pre.className = "perm-input";
      pre.textContent = JSON.stringify(p.rawInput, null, 2);
      card.appendChild(pre);
    }

    const actions = document.createElement("div");
    actions.className = "perm-actions";
    for (const opt of p.options) {
      const btn = document.createElement("button");
      btn.className = `perm-btn ${opt.kind.startsWith("allow") ? "primary" : ""}`;
      btn.textContent = opt.name;
      btn.onclick = () =>
        send({ type: "permission.respond", requestId: p.requestId, optionId: opt.optionId });
      actions.appendChild(btn);
    }
    const cancelBtn = document.createElement("button");
    cancelBtn.className = "perm-btn";
    cancelBtn.textContent = "Cancel";
    cancelBtn.onclick = () =>
      send({ type: "permission.respond", requestId: p.requestId, cancelled: true });
    actions.appendChild(cancelBtn);
    card.appendChild(actions);
    el.stream.appendChild(card);
  }

  if (shouldStickBottom || (changed && session.pendingPermission)) {
    el.stream.scrollTop = el.stream.scrollHeight;
  }
}

function formatToolTitle(raw: string): string {
  const cleaned = raw.trim();
  const mcpMatch = cleaned.match(/^MCP Tool\s+(.+)$/i);
  if (mcpMatch) return mcpMatch[1];
  const fileMatch = cleaned.match(/^File\s+.*[\\/]([^\\/]+)$/i);
  if (fileMatch) return `Read ${fileMatch[1]}`;
  return cleaned;
}

function renderFavicon(url?: string): string {
  if (url && (url.startsWith("http") || url.startsWith("data:"))) {
    return `<img class="favicon" src="${url.replace(/"/g, "&quot;")}" alt="" />`;
  }
  return ICONS.globe;
}

function renderChips(): void {
  el.chipsRow.innerHTML = "";
  if (state.mentions.length === 0) {
    const activeTab = state.tabs.find((t) => t.active);
    if (activeTab) {
      const badge = document.createElement("button");
      badge.onclick = () => send({ type: "tab.focus", tabId: activeTab.id });
      badge.className = "tab-chip muted";
      badge.innerHTML = `${renderFavicon(activeTab.favIconUrl)}<span class="tab-chip-label"></span>`;
      (badge.querySelector(".tab-chip-label") as HTMLElement).textContent = activeTab.title || "Current tab";
      badge.title = "Active tab context (type @ to attach specific tabs)";
      el.chipsRow.appendChild(badge);
    }
    return;
  }

  for (const m of state.mentions) {
    const chip = document.createElement("span");
    chip.className = "tab-chip";
    chip.title = m.title;
    chip.innerHTML = `<button class="tab-focus">${renderFavicon(m.favIconUrl)}<span class="tab-chip-label"></span></button><button class="tab-chip-x" title="Remove">${ICONS.close}</button>`;
    (chip.querySelector(".tab-chip-label") as HTMLElement).textContent = m.title;
    chip.querySelector(".tab-focus")?.addEventListener("click", () => {
      send({ type: "tab.focus", tabId: m.id });
    });
    chip.querySelector(".tab-chip-x")?.addEventListener("click", (e) => {
      e.stopPropagation();
      state.mentions = state.mentions.filter((x) => x.id !== m.id);
      renderChips();
    });
    el.chipsRow.appendChild(chip);
  }
}

interface Choice {
  value: string;
  name: string;
  description?: string | null;
  disabled?: boolean;
}

let choiceTrigger: HTMLButtonElement | null = null;

function positionPopup(popup: HTMLElement, anchor: HTMLElement, above: boolean): void {
  if (popup.classList.contains("hidden")) return;
  const rect = anchor.getBoundingClientRect();
  const gap = 6;
  const spaceBelow = innerHeight - rect.bottom;
  const up = above ? rect.top >= Math.min(160, spaceBelow) : spaceBelow < Math.min(160, rect.top);
  const edge = up ? innerHeight - rect.top : rect.bottom;
  const available = Math.max(0, innerHeight - edge - gap - 10);
  popup.style.maxHeight = `${Math.min(available, popup === el.mentionPicker ? 324 : 440)}px`;
  popup.style.top = up ? "auto" : `${edge + gap}px`;
  popup.style.bottom = up ? `${edge + gap}px` : "auto";
  popup.style.left = `${Math.max(10, Math.min(rect.left, innerWidth - popup.offsetWidth - 10))}px`;
  popup.style.transformOrigin = up ? "bottom" : "top";
}

function positionMenus(): void {
  positionPopup(el.sessionPopover, el.btnSessions, false);
  if (choiceTrigger) positionPopup(el.choiceMenu, choiceTrigger, choiceTrigger !== el.agentSelect);
  positionPopup(el.mentionPicker, el.composerCard, true);
}

function closeChoice(restore = false): void {
  choiceTrigger?.setAttribute("aria-expanded", "false");
  el.choiceMenu.classList.add("hidden");
  if (restore) choiceTrigger?.focus({ preventScroll: true });
  choiceTrigger = null;
}

function bindChoice(
  trigger: HTMLButtonElement, label: string, choices: Choice[], value: string,
  onChange: (value: string) => void,
): void {
  const selected = choices.find(c => c.value === value) ?? choices.find(c => !c.disabled);
  trigger.disabled = !choices.some(c => !c.disabled);
  trigger.value = selected?.value ?? value;
  const name = selected?.name ?? (value || label);
  trigger.title = `${label} · ${name}`;
  trigger.setAttribute("aria-label", trigger.title);
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-controls", el.choiceMenu.id);
  trigger.setAttribute("aria-expanded", String(trigger === choiceTrigger));
  if (trigger === el.agentSelect) {
    el.agentName.textContent = name.replace(/\s+\([^()]+\)$/, "");
  } else {
    trigger.innerHTML = `<span></span>${ICONS.chevron}`;
    trigger.firstElementChild!.textContent = name;
  }

  trigger.onclick = () => {
    const wasOpen = trigger === choiceTrigger;
    closeChoice();
    if (wasOpen) return;
    closePicker();
    setSessionsMenuOpen(false);
    choiceTrigger = trigger;
    trigger.setAttribute("aria-expanded", "true");
    el.choiceMenu.setAttribute("aria-label", label);
    const head = document.createElement("div");
    head.className = "choice-head";
    head.textContent = label;
    el.choiceMenu.replaceChildren(head);
    for (const choice of choices) {
      const row = document.createElement("button");
      row.className = "choice-row";
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(choice === selected));
      row.disabled = !!choice.disabled;
      row.tabIndex = -1;
      row.innerHTML = `<span></span>${ICONS.check}`;
      const text = row.firstElementChild!;
      text.textContent = choice.name;
      if (choice.description) {
        const description = document.createElement("small");
        description.textContent = choice.description;
        text.append(description);
      }
      row.onclick = () => {
        closeChoice(true);
        if (choice !== selected) onChange(choice.value);
      };
      el.choiceMenu.append(row);
    }
    el.choiceMenu.classList.remove("hidden");
    positionMenus();
    const current = el.choiceMenu.querySelector<HTMLButtonElement>('[aria-selected=true]:enabled')
      ?? el.choiceMenu.querySelector<HTMLButtonElement>("button:enabled");
    current?.focus();
  };
  trigger.onkeydown = e => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      trigger.click();
    }
  };
}

function renderConfigControls(): void {
  const session = getActiveSession();
  const key = JSON.stringify([session?.id, session?.modes, session?.configOptions]);
  if (key === configKey) return;
  configKey = key;
  if (choiceTrigger && choiceTrigger !== el.agentSelect) closeChoice();
  el.configControls.replaceChildren();
  if (!session) return;

  function chip(): HTMLButtonElement {
    const button = document.createElement("button");
    button.className = "config-chip";
    el.configControls.append(button);
    return button;
  }
  const modes = session.modes;
  const modeIds = new Set(modes?.availableModes.map(mode => mode.id));
  if (modes && modes.availableModes.length > 1) {
    bindChoice(chip(), "Agent mode", modes.availableModes.map(m => ({ ...m, value: m.id })),
      modes.currentModeId, modeId => send({ type: "session.setMode", sessionId: session.id, modeId }));
  }
  for (const opt of session.configOptions || []) {
    if (opt.type !== "select" || !opt.options?.length) continue;

    // Some ACP agents expose the same mode through both modes and configOptions.
    const isMode = (opt.category ?? opt.id) === "mode";
    if (isMode && modeIds.size > 1 && opt.options.length === modeIds.size &&
        opt.options.every(choice => modeIds.has(choice.value))) continue;

    bindChoice(chip(), opt.name, opt.options, String(opt.currentValue),
      value => send({ type: "session.setConfig", sessionId: session.id, configId: opt.id, value }));
  }
}

function renderComposerState(): void {
  const session = getActiveSession();
  const running = session?.status === "running";
  el.composerCard.classList.toggle("running", running);
  el.btnSend.setAttribute("aria-label", running ? "Steer" : "Send");
  updateTimer();
  el.btnStop.classList.toggle("hidden", !running);
  el.turnTimer.classList.toggle("hidden", !running);
  el.input.placeholder = running
    ? "Add instructions while the agent works…"
    : "Ask about this tab, or type @ for tabs…";
  el.btnSend.title = running ? "Steer agent (Enter)" : "Send (Enter)";
  el.btnSend.disabled = !state.connected || !el.input.value.trim();
}

function getFilteredTabs(): ZenTab[] {
  const q = state.pickerQuery.trim().toLowerCase();
  const ranked = [...state.tabs]
    .filter((t) => !t.ghost && t.url && !t.url.startsWith("about:blank"))
    .sort((a, b) => Number(b.active) - Number(a.active) || Number(b.pinned) - Number(a.pinned));

  if (!q) return ranked.slice(0, 12);
  return ranked
    .filter((t) => (t.title || "").toLowerCase().includes(q) || (t.url || "").toLowerCase().includes(q))
    .slice(0, 12);
}

function renderMentionPicker(): void {
  const matches = getFilteredTabs();
  if (!state.pickerOpen || matches.length === 0) {
    closePicker();
    return;
  }

  state.pickerIndex = Math.min(state.pickerIndex, matches.length - 1);
  closeChoice();
  setSessionsMenuOpen(false);
  el.btnMention.setAttribute("aria-expanded", "true");
  el.mentionPicker.classList.remove("hidden");
  el.mentionPicker.innerHTML = "";

  matches.forEach((tab, idx) => {
    const row = document.createElement("div");
    row.title = tab.title || tab.url;
    row.id = `mention-${idx}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(idx === state.pickerIndex));
    row.className = `mention-item ${idx === state.pickerIndex ? "selected" : ""}`;
    row.innerHTML = `
      ${renderFavicon(tab.favIconUrl)}
      <div class="mention-item-text">
        <div class="mention-item-title"></div>
        <div class="mention-item-url"></div>
      </div>
    `;
    (row.querySelector(".mention-item-title") as HTMLElement).textContent = tab.title || tab.url;
    (row.querySelector(".mention-item-url") as HTMLElement).textContent = shortHost(tab.url) || tab.url;

    if (tab.agentBusyBy) {
      const b = document.createElement("span");
      b.className = "mention-badge busy";
      b.textContent = "Working";
      row.appendChild(b);
    } else if (tab.active) {
      const b = document.createElement("span");
      b.className = "mention-badge";
      b.textContent = "Active";
      row.appendChild(b);
    } else if (tab.unloaded) {
      const b = document.createElement("span");
      b.className = "mention-badge";
      b.textContent = "Unloaded";
      row.appendChild(b);
    }

    row.onmousedown = e => e.preventDefault();
    row.onclick = () => selectMention(tab);
    el.mentionPicker.appendChild(row);
  });
  positionMenus();
  const selected = el.mentionPicker.children[state.pickerIndex];
  el.input.setAttribute("aria-activedescendant", selected.id);
  selected.scrollIntoView({ block: "nearest" });
}

function selectMention(tab: ZenTab): void {
  addMention({ id: tab.id, title: tab.title || tab.url, url: tab.url, favIconUrl: tab.favIconUrl });
  if (state.mentionStartIdx >= 0) {
    const val = el.input.value;
    const caret = el.input.selectionStart ?? val.length;
    el.input.value = val.slice(0, state.mentionStartIdx) + val.slice(caret);
    el.input.selectionStart = el.input.selectionEnd = state.mentionStartIdx;
  }
  closePicker();
  autoResizeInput();
  renderChips();
  renderComposerState();
  el.input.focus();
}

function closePicker(): void {
  el.input.removeAttribute("aria-activedescendant");
  el.btnMention.setAttribute("aria-expanded", "false");
  state.pickerOpen = false;
  state.pickerQuery = "";
  state.mentionStartIdx = -1;
  el.mentionPicker.classList.add("hidden");
}

function autoResizeInput(): void {
  el.input.style.height = "auto";
  el.input.style.height = `${Math.min(el.input.scrollHeight, 140)}px`;
}

function submitPrompt(overrideText?: string): void {
  const session = getActiveSession();
  const text = (overrideText ?? el.input.value).trim();
  if (!session || !text || !state.connected) return;

  const mentions = state.mentions.map(({ id, title, url }) => ({ id, title, url }));
  if (overrideText === undefined) {
    el.input.value = "";
    autoResizeInput();
  }
  state.mentions = [];
  closePicker();
  renderChips();
  renderComposerState();

  if (session.status === "running") {
    send({ type: "session.steer", sessionId: session.id, text, mentions });
  } else {
    send({ type: "session.prompt", sessionId: session.id, text, mentions });
  }
}

el.input.addEventListener("input", () => {
  autoResizeInput();
  renderComposerState();

  const val = el.input.value;
  const caret = el.input.selectionStart ?? val.length;
  const before = val.slice(0, caret);
  const atMatch = before.match(/(^|\s)@([^\s@]*)$/);
  if (atMatch) {
    state.pickerOpen = true;
    state.mentionStartIdx = caret - atMatch[2].length - 1;
    state.pickerQuery = atMatch[2];
    state.pickerIndex = 0;
    renderMentionPicker();
  } else if (state.pickerOpen) {
    closePicker();
  }
});

el.input.addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (state.pickerOpen) {
    const matches = getFilteredTabs();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      state.pickerIndex = (state.pickerIndex + 1) % Math.max(matches.length, 1);
      renderMentionPicker();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      state.pickerIndex = (state.pickerIndex - 1 + Math.max(matches.length, 1)) % Math.max(matches.length, 1);
      renderMentionPicker();
      return;
    }
    if ((e.key === "Enter" || e.key === "Tab") && matches[state.pickerIndex]) {
      e.preventDefault();
      selectMention(matches[state.pickerIndex]);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closePicker();
      return;
    }
  }

  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitPrompt();
  }
});

el.btnSend.addEventListener("click", () => submitPrompt());
el.btnStop.addEventListener("click", () => {
  const s = getActiveSession();
  if (s) send({ type: "session.cancel", sessionId: s.id });
});

el.btnMention.addEventListener("click", () => {
  if (!state.pickerOpen && !getFilteredTabs().length) {
    showToast("No tabs available");
    el.input.focus();
    return;
  }
  state.pickerOpen = !state.pickerOpen;
  state.pickerQuery = "";
  state.mentionStartIdx = -1;
  state.pickerIndex = 0;
  renderMentionPicker();
  el.input.focus();
});

el.btnNewChat.addEventListener("click", () => {
  const active = getActiveSession();
  const chosenAgent = el.agentSelect.value || state.settings.defaultAgentId;
  setSessionsMenuOpen(false);

  if (active && active.messages.length === 0 && active.agentId === chosenAgent) {
    el.input.focus();
    showToast("Already in a new chat");
    return;
  }

  const existingEmpty = state.sessions.find((s) => s.messages.length === 0 && s.agentId === chosenAgent);
  if (existingEmpty) {
    state.activeSessionId = existingEmpty.id;
    renderAll();
    el.input.focus();
    showToast("Switched to empty chat");
    return;
  }

  state.pendingNewChatToast = true;
  send({ type: "session.create", agentId: chosenAgent });
});

el.btnSessions.onclick = () => setSessionsMenuOpen(!state.sessionsMenuOpen);
el.btnSessions.onkeydown = e => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    setSessionsMenuOpen(true);
  }
};

document.addEventListener("pointerdown", e => {
  const target = e.target as Node;
  if (!el.choiceMenu.contains(target) && !choiceTrigger?.contains(target)) closeChoice();
  if (!el.sessionPopover.contains(target) && !el.btnSessions.contains(target)) setSessionsMenuOpen(false);
  if (!el.mentionPicker.contains(target) && !el.btnMention.contains(target) && target !== el.input) closePicker();
});

document.addEventListener("focusin", e => {
  const target = e.target as Node;
  if (choiceTrigger && !el.choiceMenu.contains(target) && target !== choiceTrigger) closeChoice();
  if (state.sessionsMenuOpen && !el.sessionPopover.contains(target) && target !== el.btnSessions) {
    setSessionsMenuOpen(false);
  }
  if (target !== el.input && target !== el.btnMention) closePicker();
});

document.addEventListener("keydown", e => {
  const menu = choiceTrigger ? el.choiceMenu : state.sessionsMenuOpen ? el.sessionPopover : null;
  if (!menu) return;
  if (e.key === "Escape" || (e.key === "Tab" && choiceTrigger)) {
    if (choiceTrigger) closeChoice(true);
    else {
      setSessionsMenuOpen(false);
      el.btnSessions.focus();
    }
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  e.preventDefault();
  const rows = [...menu.querySelectorAll<HTMLButtonElement>(".choice-row:enabled, .session-row-main")];
  const at = rows.findIndex(row => row === document.activeElement);
  const next = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1
    : (at + (e.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length;
  rows[next]?.focus();
});

window.addEventListener("resize", () => {
  autoResizeInput();
  positionMenus();
});
new ResizeObserver(positionMenus).observe(el.composerCard);
el.configControls.addEventListener("scroll", positionMenus);
el.composerCard.parentElement?.addEventListener("scroll", positionMenus);

for (const btn of el.modeButtons) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.mode as PanelMode;
    send({ type: "panel.setMode", mode });
  });
}

el.btnClosePanel.addEventListener("click", () => {
  send({ type: "panel.close" });
});

el.stream.addEventListener("click", async (e) => {
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(".code-copy");
  if (!btn) return;
  const code = btn.closest(".code-block")?.querySelector("code")?.textContent || "";
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    btn.textContent = "Copied";
    setTimeout(() => { btn.innerHTML = ICONS.copy + "Copy"; }, 1400);
  } catch {
    showToast("Clipboard unavailable. Select the code to copy it.");
  }
});

function updateTimer(): void {
  const s = getActiveSession();
  if (s?.status !== "running") return;
  const sec = Math.max(0, Math.floor((Date.now() - (s.startedTurnAt ?? Date.now())) / 1000));
  el.turnTimer.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

setInterval(updateTimer, 500);
connectWs();

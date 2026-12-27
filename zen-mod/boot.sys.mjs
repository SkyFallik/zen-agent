// Minimal standalone bootstrapper for Zen Agent when Sine/fx-autoconfig utils are not installed.
const TOPIC = "browser-delayed-startup-finished";
const SCRIPT_URI = "chrome://zen-agent/content/zen-agent.uc.mjs";

function isPrivateWindow(win) {
  try {
    return Boolean(win?.PrivateBrowsingUtils?.isWindowPrivate?.(win));
  } catch {
    return false;
  }
}

function loadIntoWindow(win) {
  if (!win || win.__zenAgentBootLoaded) return;
  if (win.document?.documentURI !== "chrome://browser/content/browser.xhtml") return;
  if (isPrivateWindow(win)) return;
  win.__zenAgentBootLoaded = true;
  try {
    Services.scriptloader.loadSubScript(SCRIPT_URI, win, "UTF-8");
  } catch (err) {
    console.error("[zen-agent] failed to load zen-agent.uc.mjs:", err);
  }
}

const observer = {
  observe(subject, topic) {
    if (topic === TOPIC) {
      loadIntoWindow(subject);
    }
  },
};

Services.obs.addObserver(observer, TOPIC);

// Also attach to any already-open non-private browser windows
for (const win of Services.wm.getEnumerator("navigator:browser")) {
  if (win.gBrowserInit?.delayedStartupFinished) {
    loadIntoWindow(win);
  }
}

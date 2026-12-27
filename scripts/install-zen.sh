#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ZEN_MOD_SRC="$REPO_ROOT/zen-mod"

ZEN_DIR=""
PROFILE_DIR=""
ADD_AUTOSTART=0

usage() {
  cat <<'EOF'
Usage: ./scripts/install-zen.sh [options]
  -z, --zen-dir <path>     Path to Zen Browser app directory
  -p, --profile <path>     Path to Zen Browser profile directory
  --autostart              Register background bridge autostart (LaunchAgent on macOS, systemd --user on Linux)
  -h, --help               Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -z|--zen-dir) ZEN_DIR="${2:-}"; shift 2 ;;
    -p|--profile) PROFILE_DIR="${2:-}"; shift 2 ;;
    --autostart) ADD_AUTOSTART=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

OS="$(uname -s)"

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//\'/&apos;}"
  printf '%s' "$s"
}

detect_zen_dir() {
  if [[ -n "$ZEN_DIR" ]]; then echo "$ZEN_DIR"; return; fi
  if [[ "$OS" == "Darwin" ]]; then
    for candidate in \
      "/Applications/Zen Browser.app/Contents/Resources" \
      "/Applications/Zen.app/Contents/Resources" \
      "$HOME/Applications/Zen Browser.app/Contents/Resources" \
      "$HOME/Applications/Zen.app/Contents/Resources"; do
      if [[ -d "$candidate" ]]; then echo "$candidate"; return; fi
    done
  else
    for candidate in \
      "/opt/zen-browser" \
      "/opt/zen" \
      "/usr/lib/zen-browser" \
      "/usr/lib/zen" \
      "$HOME/.local/share/zen" \
      "$HOME/.local/opt/zen"; do
      if [[ -d "$candidate" ]]; then echo "$candidate"; return; fi
    done
  fi
  echo ""
}

detect_profile_dir() {
  if [[ -n "$PROFILE_DIR" ]]; then echo "$PROFILE_DIR"; return; fi
  local base=""
  if [[ "$OS" == "Darwin" ]]; then
    base="$HOME/Library/Application Support/zen"
  else
    base="$HOME/.zen"
  fi
  if [[ -f "$base/profiles.ini" ]]; then
    local rel=""
    rel="$(grep -E '^Default=' "$base/profiles.ini" 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '\r' || true)"
    if [[ -n "$rel" ]]; then
      if [[ "$rel" == /* && -d "$rel" ]]; then
        echo "$rel"
        return
      elif [[ -d "$base/$rel" ]]; then
        echo "$base/$rel"
        return
      fi
    fi
  fi
  if [[ -d "$base/Profiles" ]]; then
    local first=""
    first="$(find "$base/Profiles" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -n 1 || true)"
    if [[ -n "$first" ]]; then echo "$first"; return; fi
  fi
  local direct=""
  direct="$(find "$base" -mindepth 1 -maxdepth 1 -type d -name '*.Default*' 2>/dev/null | head -n 1 || true)"
  echo "$direct"
}

RESOLVED_PROFILE="$(detect_profile_dir)"
if [[ -z "$RESOLVED_PROFILE" || ! -d "$RESOLVED_PROFILE" ]]; then
  echo "[zen-agent] Could not locate Zen Browser profile folder. Pass --profile <path>." >&2
  exit 1
fi

CHROME_DIR="$RESOLVED_PROFILE/chrome"
DEST_MOD_DIR="$CHROME_DIR/zen-agent"
mkdir -p "$DEST_MOD_DIR"
cp -R "$ZEN_MOD_SRC"/. "$DEST_MOD_DIR/"
echo "[zen-agent] Installed mod files to $DEST_MOD_DIR"

if [[ -d "$CHROME_DIR/JS" ]]; then
  cp "$ZEN_MOD_SRC/zen-agent.uc.mjs" "$CHROME_DIR/JS/zen-agent.uc.mjs"
  echo "[zen-agent] Detected existing fx-autoconfig JS folder; copied zen-agent.uc.mjs there."
fi

USER_CHROME="$CHROME_DIR/userChrome.css"
if [[ -f "$USER_CHROME" ]]; then
  if ! grep -Fq "zen-agent/zen-agent.css" "$USER_CHROME"; then
    TMP_CSS="$(mktemp)"
    {
      printf '/* zen-agent begin */\n'
      printf '@import url("zen-agent/zen-agent.css");\n'
      printf '/* zen-agent end */\n'
      cat "$USER_CHROME"
    } > "$TMP_CSS"
    chmod 0644 "$TMP_CSS"
    mv "$TMP_CSS" "$USER_CHROME"
  fi
else
  printf '/* zen-agent begin */\n@import url("zen-agent/zen-agent.css");\n/* zen-agent end */\n' > "$USER_CHROME"
fi

USER_JS="$RESOLVED_PROFILE/user.js"
if [[ -f "$USER_JS" ]]; then
  if ! grep -Fq "toolkit.legacyUserProfileCustomizations.stylesheets" "$USER_JS"; then
    printf '\n// zen-agent begin\nuser_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);\n// zen-agent end\n' >> "$USER_JS"
  fi
else
  printf '// zen-agent begin\nuser_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);\n// zen-agent end\n' > "$USER_JS"
fi

RESOLVED_ZEN_DIR="$(detect_zen_dir)"
if [[ -z "$RESOLVED_ZEN_DIR" || ! -d "$RESOLVED_ZEN_DIR" ]]; then
  echo "[zen-agent] Warning: Zen Browser app directory not found automatically." >&2
  echo "            Pass --zen-dir <path> (note: Linux Flatpak sandboxes prevent autoconfig writes)." >&2
else
  CONFIG_JS="$RESOLVED_ZEN_DIR/config.js"
  PREF_DIR="$RESOLVED_ZEN_DIR/defaults/pref"
  CONFIG_PREFS="$PREF_DIR/config-prefs.js"

  TMP_CFG="$(mktemp)"
  TMP_PREF="$(mktemp)"
  TMP_CFG_LEGACY="$(mktemp)"
  TMP_PREF_LEGACY="$(mktemp)"
  trap 'rm -f "$TMP_CFG" "$TMP_PREF" "$TMP_CFG_LEGACY" "$TMP_PREF_LEGACY"' EXIT

  cat > "$TMP_CFG" <<'EOF'
// skip 1st line
// zen-agent-autoconfig-v1
try {
  const dirSvc = Cc["@mozilla.org/file/directory_service;1"].getService(Ci.nsIProperties);
  const reg = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);

  const utilsManifest = dirSvc.get("UChrm", Ci.nsIFile);
  utilsManifest.append("utils");
  utilsManifest.append("chrome.manifest");
  if (utilsManifest.exists()) {
    reg.autoRegister(utilsManifest);
    ChromeUtils.importESModule("chrome://userchromejs/content/boot.sys.mjs");
  }

  const zaManifest = dirSvc.get("UChrm", Ci.nsIFile);
  zaManifest.append("zen-agent");
  zaManifest.append("chrome.manifest");
  if (zaManifest.exists()) {
    reg.autoRegister(zaManifest);
    ChromeUtils.importESModule("chrome://zen-agent/content/boot.sys.mjs");
  }
} catch (ex) {}
EOF
  grep -Fv "// zen-agent-autoconfig-v1" "$TMP_CFG" > "$TMP_CFG_LEGACY"

  cat > "$TMP_PREF" <<'EOF'
// zen-agent-autoconfig-v1
pref("general.config.obscure_value", 0);
pref("general.config.filename", "config.js");
pref("general.config.sandbox_enabled", false);
EOF
  grep -Fv "// zen-agent-autoconfig-v1" "$TMP_PREF" > "$TMP_PREF_LEGACY"

  is_exact_file_match() {
    local target="$1"
    local tpl="$2"
    [[ -f "$target" ]] && diff -q <(tr -d '\r' < "$target") "$tpl" >/dev/null 2>&1
  }

  WRITE_CFG=1
  WRITE_PREFS=1
  BLOCKED=0

  if [[ -f "$CONFIG_JS" ]]; then
    if is_exact_file_match "$CONFIG_JS" "$TMP_CFG" || is_exact_file_match "$CONFIG_JS" "$TMP_CFG_LEGACY"; then
      WRITE_CFG=1
    elif grep -Fq "zen-agent/content/boot.sys.mjs" "$CONFIG_JS" || [[ -d "$CHROME_DIR/JS" ]]; then
      WRITE_CFG=0
      echo "[zen-agent] Existing config.js already loads Zen Agent or userChrome scripts; keeping it untouched."
    else
      BLOCKED=1
      echo "[zen-agent] Warning: Found existing custom config.js at $CONFIG_JS." >&2
      echo "            Refusing to overwrite it. Add Zen Agent's boot.sys.mjs loader manually or install via Sine." >&2
    fi
  fi

  if [[ "$BLOCKED" -eq 0 && -f "$CONFIG_PREFS" ]]; then
    if is_exact_file_match "$CONFIG_PREFS" "$TMP_PREF" || is_exact_file_match "$CONFIG_PREFS" "$TMP_PREF_LEGACY"; then
      WRITE_PREFS=1
    elif grep -Fq "general.config.filename" "$CONFIG_PREFS" && grep -Fq "config.js" "$CONFIG_PREFS"; then
      WRITE_PREFS=0
      echo "[zen-agent] Existing config-prefs.js already points to config.js; keeping it untouched."
    else
      BLOCKED=1
      echo "[zen-agent] Warning: Found existing custom config-prefs.js at $CONFIG_PREFS. Refusing to overwrite it." >&2
    fi
  fi

  if [[ "$BLOCKED" -eq 0 && ( "$WRITE_CFG" -eq 1 || "$WRITE_PREFS" -eq 1 ) ]]; then
    chmod 0644 "$TMP_CFG" "$TMP_PREF"

    if [[ -w "$RESOLVED_ZEN_DIR" ]]; then
      mkdir -p "$PREF_DIR"
      if [[ "$WRITE_CFG" -eq 1 ]]; then install -m 0644 "$TMP_CFG" "$CONFIG_JS"; fi
      if [[ "$WRITE_PREFS" -eq 1 ]]; then install -m 0644 "$TMP_PREF" "$CONFIG_PREFS"; fi
    else
      echo "[zen-agent] Writing autoconfig hook into $RESOLVED_ZEN_DIR requires sudo..."
      sudo mkdir -p "$PREF_DIR"
      if [[ "$WRITE_CFG" -eq 1 ]]; then sudo install -m 0644 "$TMP_CFG" "$CONFIG_JS"; fi
      if [[ "$WRITE_PREFS" -eq 1 ]]; then sudo install -m 0644 "$TMP_PREF" "$CONFIG_PREFS"; fi
    fi
    echo "[zen-agent] Installed autoconfig hook into $RESOLVED_ZEN_DIR"
  fi
  rm -f "$TMP_CFG" "$TMP_PREF" "$TMP_CFG_LEGACY" "$TMP_PREF_LEGACY"
  trap - EXIT
fi

NODE_BIN="$(command -v node)"
"$NODE_BIN" -e '
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const dirPath = path.join(process.env.HOME, ".zen-agent");
const cfgPath = path.join(dirPath, "bridge.json");
const uid = typeof process.getuid === "function" ? process.getuid() : null;
const isPrivate = (p) => {
  const st = fs.statSync(p);
  if (uid !== null && st.uid !== uid) return false;
  return (st.mode & 0o077) === 0;
};
const dirExisted = fs.existsSync(dirPath);
const dirWasPrivate = dirExisted ? isPrivate(dirPath) : true;
if (!dirExisted) fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
fs.chmodSync(dirPath, 0o700);
if (!isPrivate(dirPath)) throw new Error("Failed to restrict ~/.zen-agent permissions to 0700");

let cur = {};
const fileExisted = fs.existsSync(cfgPath);
const fileWasPrivate = fileExisted ? isPrivate(cfgPath) : true;
if (fileExisted) {
  try { cur = JSON.parse(fs.readFileSync(cfgPath, "utf8")); } catch {}
}
const keepTokens = dirWasPrivate && fileWasPrivate &&
  typeof cur.token === "string" && cur.token.length >= 24 &&
  typeof cur.uiToken === "string" && cur.uiToken.length >= 24 &&
  cur.uiToken !== cur.token;
const token = keepTokens ? cur.token : crypto.randomBytes(24).toString("hex");
const uiToken = keepTokens ? cur.uiToken : crypto.randomBytes(24).toString("hex");
const next = {
  ...cur,
  port: cur.port || 47123,
  token,
  uiToken,
  repoRoot: process.argv[1],
  nodePath: process.argv[2],
  bridgeEntry: path.join(process.argv[1], "dist", "bridge", "index.js"),
};
const tmpPath = path.join(dirPath, `.bridge.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
try {
  fs.writeFileSync(tmpPath, "", { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  if (!isPrivate(tmpPath)) throw new Error("Failed to restrict temp bridge.json permissions to 0600");
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmpPath, cfgPath);
  if (!isPrivate(cfgPath)) throw new Error("Failed to verify bridge.json permissions");
} catch (err) {
  try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  throw err;
}
' "$REPO_ROOT" "$NODE_BIN"
echo "[zen-agent] Saved silent auto-launch config to $HOME/.zen-agent/bridge.json"

if [[ "$ADD_AUTOSTART" -eq 1 ]]; then
  if [[ "$OS" == "Darwin" ]]; then
    PLIST_DIR="$HOME/Library/LaunchAgents"
    PLIST="$PLIST_DIR/dev.zen-agent.bridge.plist"
    mkdir -p "$PLIST_DIR"
    NODE_XML="$(xml_escape "$NODE_BIN")"
    ENTRY_XML="$(xml_escape "${REPO_ROOT}/dist/bridge/index.js")"
    ROOT_XML="$(xml_escape "$REPO_ROOT")"
    cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.zen-agent.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_XML}</string>
    <string>${ENTRY_XML}</string>
  </array>
  <key>WorkingDirectory</key><string>${ROOT_XML}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
EOF
    launchctl unload "$PLIST" 2>/dev/null || true
    launchctl load "$PLIST"
    echo "[zen-agent] Installed macOS LaunchAgent: $PLIST"
  else
    UNIT_DIR="$HOME/.config/systemd/user"
    UNIT="$UNIT_DIR/zen-agent-bridge.service"
    mkdir -p "$UNIT_DIR"
    cat > "$UNIT" <<EOF
[Unit]
Description=Zen Agent Local ACP Bridge
After=network.target

[Service]
ExecStart="${NODE_BIN}" "${REPO_ROOT}/dist/bridge/index.js"
WorkingDirectory=${REPO_ROOT}
Restart=on-failure

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now zen-agent-bridge.service
    echo "[zen-agent] Enabled systemd user service: zen-agent-bridge.service"
  fi
fi

echo ""
echo "Done! Restart Zen Browser and press Alt+E (the local bridge starts automatically in the background)."

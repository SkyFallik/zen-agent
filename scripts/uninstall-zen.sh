#!/usr/bin/env bash
set -euo pipefail

PROFILE_DIR="${1:-}"
ZEN_DIR="${2:-}"
OS="$(uname -s)"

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
      if [[ "$rel" == /* && -d "$rel" ]]; then echo "$rel"; return; fi
      if [[ -d "$base/$rel" ]]; then echo "$base/$rel"; return; fi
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

if [[ -n "$RESOLVED_PROFILE" && -d "$RESOLVED_PROFILE/chrome" ]]; then
  rm -rf "$RESOLVED_PROFILE/chrome/zen-agent"
  rm -f "$RESOLVED_PROFILE/chrome/JS/zen-agent.uc.mjs"

  USER_CHROME="$RESOLVED_PROFILE/chrome/userChrome.css"
  if [[ -f "$USER_CHROME" ]]; then
    TMP_CSS="$(mktemp)"
    if grep -Fq "/* zen-agent begin */" "$USER_CHROME"; then
      awk '/\/\* zen-agent begin \*\//{skip=1; next} /\/\* zen-agent end \*\//{skip=0; next} !skip' "$USER_CHROME" > "$TMP_CSS"
    else
      grep -Ev '^[[:space:]]*@import[[:space:]]+url\(["'"'"']?zen-agent/zen-agent\.css["'"'"']?\)[[:space:]]*;[[:space:]]*$' "$USER_CHROME" > "$TMP_CSS" || true
    fi
    chmod 0644 "$TMP_CSS"
    mv "$TMP_CSS" "$USER_CHROME"
  fi

  USER_JS="$RESOLVED_PROFILE/user.js"
  if [[ -f "$USER_JS" ]] && grep -Fq "// zen-agent begin" "$USER_JS"; then
    TMP_JS="$(mktemp)"
    awk '/\/\/ zen-agent begin/{skip=1; next} /\/\/ zen-agent end/{skip=0; next} !skip' "$USER_JS" > "$TMP_JS"
    chmod 0644 "$TMP_JS"
    mv "$TMP_JS" "$USER_JS"
  fi

  echo "[zen-agent] Removed mod files from $RESOLVED_PROFILE/chrome"
fi

RESOLVED_ZEN_DIR="$(detect_zen_dir)"
if [[ -n "$RESOLVED_ZEN_DIR" && -d "$RESOLVED_ZEN_DIR" ]]; then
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

  CFG_TARGET="$RESOLVED_ZEN_DIR/config.js"
  if [[ -f "$CFG_TARGET" ]]; then
    if is_exact_file_match "$CFG_TARGET" "$TMP_CFG" || is_exact_file_match "$CFG_TARGET" "$TMP_CFG_LEGACY"; then
      if [[ -w "$CFG_TARGET" ]]; then rm -f "$CFG_TARGET"; else sudo rm -f "$CFG_TARGET"; fi
      echo "[zen-agent] Removed managed autoconfig file $CFG_TARGET"
    else
      echo "[zen-agent] Leaving customized $CFG_TARGET untouched."
    fi
  fi

  PREF_TARGET="$RESOLVED_ZEN_DIR/defaults/pref/config-prefs.js"
  if [[ -f "$PREF_TARGET" ]]; then
    if is_exact_file_match "$PREF_TARGET" "$TMP_PREF" || is_exact_file_match "$PREF_TARGET" "$TMP_PREF_LEGACY"; then
      if [[ -w "$PREF_TARGET" ]]; then rm -f "$PREF_TARGET"; else sudo rm -f "$PREF_TARGET"; fi
      echo "[zen-agent] Removed managed autoconfig file $PREF_TARGET"
    else
      echo "[zen-agent] Leaving customized $PREF_TARGET untouched."
    fi
  fi

  rm -f "$TMP_CFG" "$TMP_PREF" "$TMP_CFG_LEGACY" "$TMP_PREF_LEGACY"
  trap - EXIT
fi

if [[ "$OS" == "Darwin" ]]; then
  PLIST="$HOME/Library/LaunchAgents/dev.zen-agent.bridge.plist"
  if [[ -f "$PLIST" ]]; then
    launchctl unload "$PLIST" 2>/dev/null || true
    rm -f "$PLIST"
    echo "[zen-agent] Removed LaunchAgent"
  fi
else
  UNIT="$HOME/.config/systemd/user/zen-agent-bridge.service"
  if [[ -f "$UNIT" ]]; then
    systemctl --user disable --now zen-agent-bridge.service 2>/dev/null || true
    rm -f "$UNIT"
    systemctl --user daemon-reload 2>/dev/null || true
    echo "[zen-agent] Removed systemd user service"
  fi
fi

echo "[zen-agent] Uninstalled. Restart Zen Browser to apply."

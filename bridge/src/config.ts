import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeSettings } from "./protocol.js";

export interface RuntimeConfig {
  port: number;
  token: string;
  uiToken: string;
  configDir: string;
  settings: BridgeSettings;
}

interface BridgeConfigFile {
  port: number;
  token: string;
  uiToken?: string;
  repoRoot?: string;
  nodePath?: string;
  bridgeEntry?: string;
  launcherVbs?: string;
}

const DEFAULT_PORT = 47123;

const WIN_ACL_HELPERS = `
$ErrorActionPreference = 'Stop'
$meSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$daclSection = [Security.AccessControl.AccessControlSections]::Access
function Get-Dacl([string]$TargetPath, [bool]$IsDir) {
  if ($IsDir) {
    return [IO.Directory]::GetAccessControl($TargetPath, $daclSection)
  }
  return [IO.File]::GetAccessControl($TargetPath, $daclSection)
}
function Test-OwnerOnlyAcl([string]$TargetPath, [bool]$IsDir) {
  if (-not (Test-Path -LiteralPath $TargetPath)) { return $false }
  $acl = Get-Dacl $TargetPath $IsDir
  if (-not $acl.AreAccessRulesProtected) { return $false }
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($rules.Count -eq 0) { return $false }
  foreach ($r in $rules) {
    if ($r.IsInherited) { return $false }
    if ($r.IdentityReference -ne $meSid) { return $false }
    if ($r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { return $false }
  }
  return $true
}
function Set-OwnerOnlyAcl([string]$TargetPath, [bool]$IsDir) {
  $acl = Get-Dacl $TargetPath $IsDir
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($r in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
    [void]$acl.RemoveAccessRuleSpecific($r)
  }
  $inherit = if ($IsDir) {
    [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  } else {
    [Security.AccessControl.InheritanceFlags]::None
  }
  $rule = New-Object Security.AccessControl.FileSystemAccessRule(
    $meSid,
    [Security.AccessControl.FileSystemRights]::FullControl,
    $inherit,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow
  )
  $acl.SetAccessRule($rule)
  if ($IsDir) {
    [IO.Directory]::SetAccessControl($TargetPath, $acl)
  } else {
    [IO.File]::SetAccessControl($TargetPath, $acl)
  }
  if (-not (Test-OwnerOnlyAcl $TargetPath $IsDir)) {
    throw "Owner-only ACL verification failed for $TargetPath"
  }
}
`;

function resolveWindowsPowerShell(): string {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const full = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(full) ? full : "powershell.exe";
}

function runWindowsAclScript(script: string, extraEnv: Record<string, string>): string {
  return execFileSync(
    resolveWindowsPowerShell(),
    ["-NoProfile", "-NonInteractive", "-Command", `${WIN_ACL_HELPERS}\n${script}`],
    {
      windowsHide: true,
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    }
  ).trim();
}

function isPosixPathPrivate(targetPath: string): boolean {
  try {
    const st = statSync(targetPath);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      return false;
    }
    return (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function isPathOwnerOnly(targetPath: string, isDir = false): boolean {
  if (!existsSync(targetPath)) return false;
  if (process.platform === "win32") {
    try {
      const out = runWindowsAclScript(
        `if (Test-OwnerOnlyAcl $env:ZEN_AGENT_ACL_PATH ${isDir ? "$true" : "$false"}) { 'true' } else { 'false' }`,
        { ZEN_AGENT_ACL_PATH: targetPath }
      );
      return out === "true";
    } catch {
      return false;
    }
  }
  return isPosixPathPrivate(targetPath);
}

function hardenDirectoryPermissions(dir: string): void {
  if (process.platform === "win32") {
    runWindowsAclScript("Set-OwnerOnlyAcl $env:ZEN_AGENT_ACL_PATH $true", {
      ZEN_AGENT_ACL_PATH: dir,
    });
    return;
  }
  chmodSync(dir, 0o700);
  if (!isPosixPathPrivate(dir)) {
    throw new Error(`Refusing to start: failed to restrict permissions on ${dir} to owner-only (0700).`);
  }
}

export function hardenPrivateFile(filePath: string): void {
  if (process.platform === "win32") {
    runWindowsAclScript("Set-OwnerOnlyAcl $env:ZEN_AGENT_ACL_PATH $false", {
      ZEN_AGENT_ACL_PATH: filePath,
    });
    return;
  }
  chmodSync(filePath, 0o600);
  if (!isPosixPathPrivate(filePath)) {
    throw new Error(`Refusing to start: failed to restrict permissions on ${filePath} to owner-only (0600).`);
  }
}

function writePrivateFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const tmpFile = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    // Create an empty temp file, apply and verify owner-only ACL/mode BEFORE writing any secret bytes.
    writeFileSync(tmpFile, "", { encoding: "utf8", mode: 0o600 });
    hardenPrivateFile(tmpFile);
    writeFileSync(tmpFile, content, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpFile, filePath);
    if (!isPathOwnerOnly(filePath)) {
      hardenPrivateFile(filePath);
    }
  } catch (err) {
    try {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    } catch {
      // ignore temp cleanup error
    }
    throw err;
  }
}

function prepareConfigDir(dir: string, tokenFile: string, settingsFile: string): {
  dirWasPrivate: boolean;
  tokenWasPrivate: boolean;
  settingsIsPrivate: boolean;
} {
  const dirExisted = existsSync(dir);
  if (!dirExisted) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  if (process.platform === "win32") {
    const out = runWindowsAclScript(
      `
      $dirWasPrivate = if ($env:ZEN_AGENT_DIR_EXISTED -eq '1') { Test-OwnerOnlyAcl $env:ZEN_AGENT_ACL_DIR $true } else { $true }
      $tokenWasPrivate = if (Test-Path -LiteralPath $env:ZEN_AGENT_ACL_TOKEN) { Test-OwnerOnlyAcl $env:ZEN_AGENT_ACL_TOKEN $false } else { $true }
      $settingsIsPrivate = if (Test-Path -LiteralPath $env:ZEN_AGENT_ACL_SETTINGS) { Test-OwnerOnlyAcl $env:ZEN_AGENT_ACL_SETTINGS $false } else { $false }
      Set-OwnerOnlyAcl $env:ZEN_AGENT_ACL_DIR $true
      @{ dirWasPrivate = $dirWasPrivate; tokenWasPrivate = $tokenWasPrivate; settingsIsPrivate = $settingsIsPrivate } | ConvertTo-Json -Compress
      `,
      {
        ZEN_AGENT_DIR_EXISTED: dirExisted ? "1" : "0",
        ZEN_AGENT_ACL_DIR: dir,
        ZEN_AGENT_ACL_TOKEN: tokenFile,
        ZEN_AGENT_ACL_SETTINGS: settingsFile,
      }
    );
    const parsed = JSON.parse(out) as {
      dirWasPrivate?: boolean;
      tokenWasPrivate?: boolean;
      settingsIsPrivate?: boolean;
    };
    return {
      dirWasPrivate: Boolean(parsed.dirWasPrivate),
      tokenWasPrivate: Boolean(parsed.tokenWasPrivate),
      settingsIsPrivate: Boolean(parsed.settingsIsPrivate),
    };
  }

  const dirWasPrivate = dirExisted ? isPosixPathPrivate(dir) : true;
  const tokenWasPrivate = existsSync(tokenFile) ? isPosixPathPrivate(tokenFile) : true;
  const settingsIsPrivate = existsSync(settingsFile) ? isPosixPathPrivate(settingsFile) : false;
  hardenDirectoryPermissions(dir);
  return { dirWasPrivate, tokenWasPrivate, settingsIsPrivate };
}

export function getConfigDir(): string {
  const dir = path.join(os.homedir(), ".zen-agent");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  hardenDirectoryPermissions(dir);
  return dir;
}

function resolveRepoPaths(): { repoRoot: string; bridgeEntry: string; launcherVbs: string } {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, "../..");
  return {
    repoRoot,
    bridgeEntry: path.join(repoRoot, "dist", "bridge", "index.js"),
    launcherVbs: path.join(repoRoot, "scripts", "start-bridge-hidden.vbs"),
  };
}

export function loadOrCreateConfig(): RuntimeConfig {
  const configDir = path.join(os.homedir(), ".zen-agent");
  const tokenFile = path.join(configDir, "bridge.json");
  const settingsFile = path.join(configDir, "settings.json");

  const { dirWasPrivate, tokenWasPrivate, settingsIsPrivate } = prepareConfigDir(configDir, tokenFile, settingsFile);

  const envPort = Number(process.env.ZEN_AGENT_PORT) || 0;
  let savedPort = DEFAULT_PORT;
  let token = process.env.ZEN_AGENT_TOKEN || "";
  let uiToken = process.env.ZEN_AGENT_UI_TOKEN || "";
  let existing: Partial<BridgeConfigFile> = {};
  const rotateSecrets = !dirWasPrivate || !tokenWasPrivate;

  if (existsSync(tokenFile)) {
    try {
      existing = JSON.parse(readFileSync(tokenFile, "utf8")) as Partial<BridgeConfigFile>;
      if (typeof existing.port === "number" && existing.port > 0) {
        savedPort = existing.port;
      }
      const hasSeparateUi =
        typeof existing.uiToken === "string" &&
        existing.uiToken.length >= 24 &&
        typeof existing.token === "string" &&
        existing.token.length >= 24 &&
        existing.uiToken !== existing.token;
      if (!rotateSecrets && hasSeparateUi) {
        if (!token) token = existing.token!;
        if (!uiToken) uiToken = existing.uiToken!;
      }
    } catch {
      // Regenerate below if corrupted
    }
  }

  const port = envPort || savedPort;
  if (!token) {
    token = randomBytes(24).toString("hex");
  }
  if (!uiToken || uiToken === token) {
    uiToken = randomBytes(24).toString("hex");
  }

  const paths = resolveRepoPaths();
  const nextFile: BridgeConfigFile = {
    ...existing,
    port: envPort ? savedPort : port,
    token,
    uiToken,
    repoRoot: paths.repoRoot,
    nodePath: process.execPath,
    bridgeEntry: paths.bridgeEntry,
    launcherVbs: paths.launcherVbs,
  };
  writePrivateFile(tokenFile, JSON.stringify(nextFile, null, 2));

  const defaultSettings: BridgeSettings = {
    defaultAgentId: "agy",
    panelMode: "split",
    autoApproveReadTools: true,
    cwd: os.homedir(),
  };

  let settings = { ...defaultSettings };
  if (existsSync(settingsFile)) {
    try {
      const raw = JSON.parse(readFileSync(settingsFile, "utf8")) as Partial<BridgeSettings>;
      settings = { ...defaultSettings, ...raw };
    } catch {
      // Keep defaults
    }
    if (!settingsIsPrivate) {
      hardenPrivateFile(settingsFile);
    }
  } else {
    writePrivateFile(settingsFile, JSON.stringify(settings, null, 2));
  }

  return { port, token, uiToken, configDir, settings };
}

export function saveSettings(configDir: string, settings: BridgeSettings): void {
  const settingsFile = path.join(configDir, "settings.json");
  writePrivateFile(settingsFile, JSON.stringify(settings, null, 2));
}

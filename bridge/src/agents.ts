import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentDescriptor } from "./protocol.js";

interface AgentTemplate {
  id: string;
  name: string;
  binaries: string[];
  args: string[];
  description: string;
}

const KNOWN_AGENTS: AgentTemplate[] = [
  {
    id: "agy",
    name: "Antigravity (agy)",
    binaries: ["agy"],
    args: ["acp", "--stdio"],
    description: "Google Antigravity CLI over ACP",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    binaries: ["gemini"],
    args: ["--acp"],
    description: "Google Gemini CLI over ACP",
  },
  {
    id: "opencode",
    name: "OpenCode",
    binaries: ["opencode"],
    args: ["acp"],
    description: "OpenCode CLI agent over ACP",
  },
  {
    id: "claude",
    name: "Claude Code (ACP)",
    binaries: ["claude-code-acp"],
    args: [],
    description: "Claude Code via ACP adapter",
  },
  {
    id: "codex",
    name: "Codex (ACP)",
    binaries: ["codex-acp"],
    args: [],
    description: "OpenAI Codex via ACP adapter",
  },
];

export function buildCleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("ANTIGRAVITY_") ||
      key.startsWith("ZEN_AGENT_") ||
      key === "GEMINI_HOME" ||
      key === "AGY_CLI_DISABLE_AUTO_UPDATE"
    ) {
      delete env[key];
    }
  }

  const extraDirs = getExtraBinDirs();
  const currentPath = env.PATH || env.Path || "";
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  for (const dir of extraDirs) {
    if (existsSync(dir) && !parts.some((p) => p.toLowerCase() === dir.toLowerCase())) {
      parts.unshift(dir);
    }
  }
  env.PATH = parts.join(path.delimiter);
  if (process.platform === "win32") {
    env.Path = env.PATH;
  }
  return env;
}

function getExtraBinDirs(): string[] {
  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return [
      path.join(localAppData, "agy", "bin"),
      path.join(home, ".local", "bin"),
      path.join(appData, "npm"),
      path.join(home, ".cargo", "bin"),
    ];
  }
  return [
    path.join(home, ".local", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    path.join(home, ".cargo", "bin"),
  ];
}

function resolveBinary(binName: string, env: NodeJS.ProcessEnv): string | undefined {
  const pathVal = env.PATH || env.Path || "";
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binName + ext);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function isWindowsBatchWrapper(command: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

function quoteCmdArg(arg: string): string {
  // Strip CR/LF and escape cmd.exe metacharacters safely inside quotes
  const clean = arg.replace(/[\r\n]/g, " ");
  return `"${clean.replace(/"/g, '""')}"`;
}

export function spawnAgentProcess(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string }
): ChildProcess {
  const baseOpts: SpawnOptions = {
    stdio: ["pipe", "pipe", "pipe"],
    env: options.env,
    cwd: options.cwd,
    windowsHide: true,
  };

  if (isWindowsBatchWrapper(command)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(" ");
    return spawn(comspec, ["/d", "/s", "/c", `"${cmdLine}"`], {
      ...baseOpts,
      windowsVerbatimArguments: true,
    });
  }

  return spawn(command, args, baseOpts);
}

export function execAgentCommand(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout?: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const execOpts = {
      env: options.env,
      timeout: options.timeout ?? 6000,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    };

    if (isWindowsBatchWrapper(command)) {
      const comspec = process.env.ComSpec || "cmd.exe";
      const cmdLine = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(" ");
      execFile(
        comspec,
        ["/d", "/s", "/c", `"${cmdLine}"`],
        { ...execOpts, windowsVerbatimArguments: true },
        (err, stdout, stderr) => {
          if (err) reject(err);
          else resolve({ stdout: String(stdout), stderr: String(stderr) });
        }
      );
      return;
    }

    execFile(command, args, execOpts, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export function redactSensitiveError(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9._-]{16,})\b/g, "[REDACTED]")
    .replace(/((?:token|api[_-]?key|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;}{]+/gi, "$1[REDACTED]")
    .slice(0, 600);
}

export function detectAgents(): AgentDescriptor[] {
  const env = buildCleanEnv();
  return KNOWN_AGENTS.map((tpl) => {
    let resolvedPath: string | undefined;
    for (const bin of tpl.binaries) {
      resolvedPath = resolveBinary(bin, env);
      if (resolvedPath) break;
    }
    return {
      id: tpl.id,
      name: tpl.name,
      command: resolvedPath || tpl.binaries[0],
      args: tpl.args,
      installed: Boolean(resolvedPath),
      resolvedPath,
      description: tpl.description,
    };
  });
}

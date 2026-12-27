import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthAccount } from "@agentclientprotocol/sdk";
import { buildCleanEnv, execAgentCommand } from "./agents.js";
import type { AccountInfo, AgentDescriptor } from "./protocol.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function deepFindEmailAndTier(
  root: unknown,
  depth = 0
): { email?: string; name?: string; tier?: string; organization?: string } {
  if (depth > 4 || !isRecord(root)) return {};

  let email = pickString(root, ["email", "userEmail", "accountEmail", "emailAddress", "user_email"]);
  let name = pickString(root, ["displayName", "userName", "fullName", "display_name"]);
  let tier = pickString(root, [
    "tierName",
    "tier_name",
    "planName",
    "plan_name",
    "userTier",
    "user_tier",
    "subscriptionTier",
    "plan",
    "tier",
  ]);
  let organization = pickString(root, ["organization", "organizationName", "orgName", "workspaceName"]);

  for (const [k, v] of Object.entries(root)) {
    if (/token|secret|key|password|credential|cookie/i.test(k)) continue;
    if (typeof v === "string" && !email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) {
      email = v.trim();
    } else if (isRecord(v)) {
      const nested = deepFindEmailAndTier(v, depth + 1);
      email ||= nested.email;
      name ||= nested.name;
      tier ||= nested.tier;
      organization ||= nested.organization;
    }
  }

  return { email, name, tier, organization };
}

export function mergeAccountInfo(base: AccountInfo | null, incoming: AccountInfo | null): AccountInfo | null {
  if (!base) return incoming;
  if (!incoming) return base;
  const email = incoming.email || base.email;
  const name = incoming.name || base.name;
  const tier = incoming.tier || base.tier;
  const organization = incoming.organization || base.organization;
  const label = email || incoming.label || base.label || name || "Signed in";
  return { label, email, name, tier, organization, source: incoming.source || base.source };
}

export function extractAccountFromAuthStatus(accounts?: AuthAccount[] | null): AccountInfo | null {
  if (!Array.isArray(accounts) || accounts.length === 0) return null;
  const picked = accounts.find((a) => a.active) || accounts[0];
  if (!picked) return null;
  const label = picked.email || picked.label || picked.name || "Signed in";
  return {
    label,
    email: picked.email || undefined,
    name: picked.name || undefined,
    tier: picked.email && picked.label && picked.label !== picked.email ? picked.label : picked.description || undefined,
    organization: picked.organization || undefined,
    source: "acp",
  };
}

export function extractAccountFromMeta(meta: unknown): AccountInfo | null {
  if (!isRecord(meta)) return null;
  const found = deepFindEmailAndTier(meta);
  if (!found.email && !found.name && !found.tier) return null;
  return {
    label: found.email || found.name || found.tier || "Signed in",
    email: found.email,
    name: found.name,
    tier: found.tier,
    organization: found.organization,
    source: "acp-meta",
  };
}

async function probeAgyUsage(agent: AgentDescriptor): Promise<AccountInfo | null> {
  const env = buildCleanEnv();
  try {
    const { stdout } = await execAgentCommand(agent.command, ["usage", "--json"], {
      env,
      timeout: 6000,
    });
    const text = stdout.trim();
    if (!text) return null;

    try {
      const parsed = JSON.parse(text) as unknown;
      const found = deepFindEmailAndTier(parsed);
      if (found.email || found.tier || found.name) {
        return {
          label: found.email || found.name || "Google account",
          email: found.email,
          name: found.name,
          tier: found.tier,
          organization: found.organization,
          source: "agy-usage",
        };
      }
    } catch {
      const emailMatch = text.match(/[^\s"'<>]+@[^\s"'<>]+\.[^\s"'<>]+/);
      if (emailMatch) {
        return {
          label: emailMatch[0],
          email: emailMatch[0],
          source: "agy-usage",
        };
      }
    }
  } catch {
    // Ignore when CLI is offline or usage command unavailable
  }

  return null;
}

async function probeAgyLoginStatus(agent: AgentDescriptor): Promise<AccountInfo | null> {
  const env = buildCleanEnv();
  try {
    const { stdout } = await execAgentCommand(agent.command, ["login", "--status"], {
      env,
      timeout: 4000,
    });
    const emailMatch = stdout.match(/[^\s"'<>]+@[^\s"'<>]+\.[^\s"'<>]+/);
    if (emailMatch) {
      return { label: emailMatch[0], email: emailMatch[0], source: "agy-login-status" };
    }
  } catch {
    // ignore
  }
  return null;
}

function readLocalCliDisplayAccount(agentId: string): AccountInfo | null {
  const home = os.homedir();

  if (agentId === "gemini" || agentId === "agy") {
    const googleAccountsPath = path.join(home, ".gemini", "google_accounts.json");
    if (existsSync(googleAccountsPath)) {
      try {
        const raw = JSON.parse(readFileSync(googleAccountsPath, "utf8")) as { active?: string };
        if (typeof raw.active === "string" && raw.active.includes("@")) {
          return { label: raw.active, email: raw.active, source: "local-config" };
        }
      } catch {
        // ignore
      }
    }
  }

  if (agentId === "claude") {
    const claudeCfg = path.join(home, ".claude.json");
    if (existsSync(claudeCfg)) {
      try {
        const raw = JSON.parse(readFileSync(claudeCfg, "utf8")) as {
          oauthAccount?: { emailAddress?: string; organizationName?: string };
        };
        if (raw.oauthAccount?.emailAddress) {
          return {
            label: raw.oauthAccount.emailAddress,
            email: raw.oauthAccount.emailAddress,
            organization: raw.oauthAccount.organizationName,
            source: "local-config",
          };
        }
      } catch {
        // ignore
      }
    }
  }

  return null;
}

export async function probeCliAccount(agent: AgentDescriptor): Promise<AccountInfo | null> {
  if (!agent.installed) return null;
  if (agent.id === "agy") {
    const fromStatus = await probeAgyLoginStatus(agent);
    const fromUsage = await probeAgyUsage(agent);
    const merged = mergeAccountInfo(fromStatus, fromUsage);
    if (merged) return merged;
  }
  return readLocalCliDisplayAccount(agent.id);
}

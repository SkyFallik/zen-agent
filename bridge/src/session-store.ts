import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatMessage } from "./protocol.js";

export interface PersistedSession {
  id: string;
  title: string;
  agentId: string;
  agentName: string;
  messages: ChatMessage[];
  updatedAt: number;
}

const MAX_SESSIONS = 50;
const MAX_MESSAGES_PER_SESSION = 100;

export class SessionStore {
  private filePath: string;
  private saveTimer: NodeJS.Timeout | null = null;
  private latestSnapshot: PersistedSession[] = [];
  private dirty = false;

  constructor(configDir: string) {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    this.filePath = path.join(configDir, "sessions.json");
    if (existsSync(this.filePath) && process.platform !== "win32") {
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Ignore on filesystems without POSIX modes
      }
    }
  }

  load(): PersistedSession[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      const loaded = raw
        .filter(
          (item): item is PersistedSession =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as PersistedSession).id === "string" &&
            Array.isArray((item as PersistedSession).messages) &&
            (item as PersistedSession).messages.length > 0
        )
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, MAX_SESSIONS);
      this.latestSnapshot = loaded;
      return loaded;
    } catch (err) {
      console.error("[zen-agent] failed to read sessions.json:", err);
      return [];
    }
  }

  scheduleSave(sessions: PersistedSession[]): void {
    this.latestSnapshot = sessions
      .filter((s) => s.messages.length > 0)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, MAX_SESSIONS)
      .map((s) => ({
        ...s,
        messages: s.messages.slice(-MAX_MESSAGES_PER_SESSION),
      }));
    this.dirty = true;

    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushNow();
    }, 300);
  }

  flushNow(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return;

    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.latestSnapshot, null, 2), { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") {
        try {
          chmodSync(tmp, 0o600);
        } catch {
          // Ignore on non-POSIX FS
        }
      }
      renameSync(tmp, this.filePath);
      this.dirty = false;
    } catch (err) {
      console.error("[zen-agent] failed to persist sessions.json:", err);
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // Ignore temp cleanup failure
      }
    }
  }
}

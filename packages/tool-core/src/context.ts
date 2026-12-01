import type { CriticalRule, Mode } from "./schemas.js";

/** Names that remediation never touches, regardless of configuration. */
export const BASELINE_DENYLIST = [
  "systemd",
  "init",
  "kthreadd",
  "Xorg",
  "Hyprland",
  "wayland",
  "sshd",
  "kiro",
  "systemd-journald",
  "systemd-logind",
  "systemd-udevd",
  "dbus-daemon",
  "dbus-broker",
  "Xwayland",
  "gdm",
  "sddm",
  "nvidia-persistenced",
] as const;

/** Sorted, deduplicated union of the baseline and extra names. Baseline names cannot be removed. */
export function buildDenylist(extra: readonly string[]): string[] {
  return [...new Set<string>([...BASELINE_DENYLIST, ...extra])].sort();
}

export interface PriorityEffect {
  /** Current nice value, or null when it cannot be read. May throw an OS error. */
  getNice(pid: number): number | null;
  /** Sets the nice value. May throw an OS error (for example ESRCH or EPERM). */
  setNice(pid: number, nice: number): void;
}

export interface SelfPids {
  readonly server: number;
  readonly parent: number;
}

export interface ToolContext {
  readonly mode: Mode;
  readonly denylist: readonly string[];
  readonly selfPids: SelfPids | null;
  readonly priorityEffect?: PriorityEffect;
}

/**
 * Returns the denylist rule that matches a process name or executable path, or null.
 * A name matches when it equals the entry (case-sensitive), starts with the entry
 * followed by "-" or ".", or when the executable basename equals the entry.
 */
export function matchDenylist(
  name: string | null,
  exe: string | null,
  denylist: readonly string[],
): Extract<CriticalRule, "denylist_name" | "denylist_prefix" | "denylist_exe"> | null {
  const base = exe === null ? null : exe.slice(exe.lastIndexOf("/") + 1);
  for (const entry of denylist) {
    if (name !== null) {
      if (name === entry) return "denylist_name";
      if (name.startsWith(`${entry}-`) || name.startsWith(`${entry}.`)) return "denylist_prefix";
    }
    if (base !== null && base === entry) return "denylist_exe";
  }
  return null;
}

/**
 * Returns the critical rule that protects a process, or null.
 * PIDs 0, 1 and 2 are reserved. The MCP server's own PID and its parent PID are protected.
 * Denylist names are matched with matchDenylist.
 */
export function isCriticalProcess(
  name: string | null,
  exe: string | null,
  pid: number,
  selfPids: SelfPids | null,
  denylist: readonly string[],
): CriticalRule | null {
  if (pid === 0 || pid === 1 || pid === 2) return "reserved_pid";
  if (selfPids !== null) {
    if (pid === selfPids.server) return "mcp_server_self";
    if (pid === selfPids.parent) return "mcp_server_parent";
  }
  return matchDenylist(name, exe, denylist);
}

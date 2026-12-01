/**
 * Build-time deploy target. Cloud builds set VITE_DEPLOY_TARGET=cloud and ship no live path.
 */
const rawTarget: unknown = import.meta.env.VITE_DEPLOY_TARGET;
export const IS_CLOUD: boolean = rawTarget === "cloud";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Accepts only an http URL whose host is loopback. Returns null for any other value. */
function loopbackHttpUrl(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // Not a URL at all: the caller gets null, which disables live mode.
    return null;
  }
  return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname) ? value : null;
}

const LOCAL_DAEMON_URL = "http://127.0.0.1:8765/events";
const rawDaemonUrl: unknown = import.meta.env.VITE_DAEMON_URL;

/** Daemon SSE URL. Local builds only; cloud builds get null. */
export const DAEMON_URL: string | null = IS_CLOUD
  ? null
  : loopbackHttpUrl(
      typeof rawDaemonUrl === "string" && rawDaemonUrl !== "" ? rawDaemonUrl : LOCAL_DAEMON_URL,
    );

export const LIVE_AVAILABLE: boolean = DAEMON_URL !== null;

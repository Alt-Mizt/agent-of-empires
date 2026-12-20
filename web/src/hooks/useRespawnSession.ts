import { useState } from "react";
import type { StartupCause } from "../lib/acpTypes";

export type RespawnState = "idle" | "retrying" | "ok" | "failed";

/** Keep a sandbox diagnosis alongside the full message a Retry hands to the startup banner. */
function failureDetail(body: string): { message: string; cause?: StartupCause } {
  try {
    const { message, cause } = JSON.parse(body);
    if (typeof message === "string" && message) {
      if (cause?.kind === "sandbox_config_permission_denied" && typeof cause.path === "string") {
        return { message, cause };
      }
      return { message };
    }
  } catch {
    // Plain text.
  }
  return { message: body };
}

interface RespawnSnapshot {
  resetKey: string | null;
  incident: number;
  state: RespawnState;
  error: string | null;
  /** The failure's full body, untruncated, for comparing with the error it retried. */
  detail: string | null;
}

export function useRespawnSession(
  sessionId: string,
  resetKey: string | null = null,
  {
    restart = false,
    onFailed,
  }: {
    /** Restart instead: stop the Worker or its start in progress, then start a replacement. */
    restart?: boolean;
    /** Called with the failure's HTTP status, or null when the request never got one, and its full detail. */
    onFailed?: (status: number | null, error: string, detail: string, cause?: StartupCause) => void;
  } = {},
) {
  const [snapshot, setSnapshot] = useState<RespawnSnapshot>({
    resetKey,
    incident: 0,
    state: "idle",
    error: null,
    detail: null,
  });
  if (resetKey !== snapshot.resetKey) {
    setSnapshot({ resetKey, incident: snapshot.incident + 1, state: "idle", error: null, detail: null });
  }
  const isCurrent = snapshot.resetKey === resetKey;
  const state = isCurrent ? snapshot.state : "idle";
  const error = isCurrent ? snapshot.error : null;
  const detail = isCurrent ? snapshot.detail : null;

  const respawn = async (): Promise<boolean> => {
    const activeResetKey = resetKey;
    const activeIncident = snapshot.incident;
    // A request can outlive its incident; don't let it write into the next one.
    const settle = (state: RespawnState, error: string | null, detail: string | null = error) =>
      setSnapshot((prev) =>
        prev.incident === activeIncident
          ? { resetKey: activeResetKey, incident: activeIncident, state, error, detail }
          : prev,
      );
    settle("retrying", null);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/acp/${restart ? "restart" : "spawn"}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (res.ok) {
        settle("ok", null);
        return true;
      }
      const { message: body, cause } = failureDetail(await res.text().catch(() => ""));
      // Another Device's restart is already doing this one's job.
      if (restart && res.status === 409 && body.startsWith("restart_in_progress")) {
        settle("ok", null);
        return true;
      }
      const error = `Server returned ${res.status}. ${body.slice(0, 200)}`.trim();
      settle("failed", error, body);
      onFailed?.(res.status, error, body || error, cause);
      return false;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      settle("failed", error);
      onFailed?.(null, error, error);
      return false;
    }
  };

  return { state, error, detail, respawn };
}

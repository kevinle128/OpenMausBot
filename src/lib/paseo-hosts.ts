// Client helpers for the Paseo daemons OpenMausBot connects to (Apps → Developer tools → Paseo). The routes are admin-only.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/state/store";
import { matchesCatalogSearch } from "../../shared/app-suggestions";
import { FORGE_APPS_CATEGORY } from "./forge-apps";

export interface PaseoHost {
  id: string;
  label: string;
  connection: string;
  enabled: boolean;
  serverId: string | null;
  passwordSaved: boolean;
  status: "connected" | "connecting" | "disabled" | "error";
  /** One fixed code such as `incorrect_password`, `unreachable` or `duplicate_daemon`; never a password. */
  lastError: string | null;
}

export const PASEO_HOSTS_REFRESH_MS = 30_000;
/** A timed reload that has not settled by then is aborted, so a stalled request cannot block the later ones. */
export const PASEO_HOSTS_RELOAD_TIMEOUT_MS = 20_000;

export interface PaseoHostInput { label: string; connection: string; password?: string }
export interface PaseoHostPatch { label?: string; connection?: string; password?: string; enabled?: boolean }

export function paseoMatchesSearch(search: string): boolean {
  return matchesCatalogSearch(`Paseo ${FORGE_APPS_CATEGORY} agents daemon hosts`, search);
}

const send = (path: string, method: string, body?: object) =>
  api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });

export const addPaseoHost = (input: PaseoHostInput) => send("/api/paseo/hosts", "POST", input);
export const updatePaseoHost = (id: string, patch: PaseoHostPatch) => send(`/api/paseo/hosts/${encodeURIComponent(id)}`, "PUT", patch);
export const removePaseoHost = (id: string) => send(`/api/paseo/hosts/${encodeURIComponent(id)}`, "DELETE");

/** The hosts, or null until they load and for a session the server refuses (not an admin): the tile is then not shown. */
export function usePaseoHosts(refreshKey = 0) {
  const [hosts, setHosts] = useState<PaseoHost[] | null>(null);
  const generation = useRef(0);
  const applied = useRef(0);

  /** `background`: the timed reload, which a Cloud home does not count as someone using it and which waits while the page is hidden (src/state/api.ts). */
  const reload = useCallback(async (signal?: AbortSignal) => {
    const started = ++generation.current;
    try {
      const loaded = await api<{ hosts?: PaseoHost[] }>("/api/paseo/hosts", ...(signal ? [{ background: true, signal }] as const : []));
      // An aborted read can still return an empty body; a failed or aborted poll never discards an earlier in-flight read.
      if (started > applied.current && !signal?.aborted) {
        applied.current = started;
        setHosts(loaded.hosts ?? []);
      }
    } catch {
      if (started > applied.current && !signal?.aborted) setHosts((current) => current);
    }
  }, []);
  const refresh = useCallback(() => reload(), [reload]);

  useEffect(() => { void refresh(); }, [refresh, refreshKey]);
  useEffect(() => {
    // One timed reload at a time: a hidden page holds it until the page shows, and closing the tile cancels it.
    const closed = new AbortController();
    let waiting = false;
    const timer = setInterval(() => {
      if (waiting) return;
      waiting = true;
      const attempt = new AbortController();
      const stop = () => attempt.abort();
      closed.signal.addEventListener("abort", stop, { once: true });
      const bound = setTimeout(() => { stop(); waiting = false; }, PASEO_HOSTS_RELOAD_TIMEOUT_MS);
      void reload(attempt.signal).finally(() => {
        clearTimeout(bound);
        closed.signal.removeEventListener("abort", stop);
        waiting = false;
      });
    }, PASEO_HOSTS_REFRESH_MS);
    return () => {
      clearInterval(timer);
      closed.abort();
    };
  }, [reload]);

  return { hosts, refresh };
}

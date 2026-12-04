import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { inForgeAppsCategory } from "@/lib/forge-apps";
import { t } from "@/lib/i18n";
import {
  addPaseoHost,
  paseoMatchesSearch,
  removePaseoHost,
  updatePaseoHost,
  usePaseoHosts,
  type PaseoHost,
} from "@/lib/paseo-hosts";
import { PaseoHostTile } from "./PaseoHostTile";

const refusal = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

/** The Paseo tile rendered inline inside Apps → Developer tools, next to GitHub Event and GitLab Event. Only an admin session
 * can read the hosts; for any other the list stays null and nothing is drawn. */
export function PaseoHostCards({ filter, category, search, refreshKey = 0, onCount }: {
  filter: "all" | "connected" | "mcp";
  category: string | null;
  search: string;
  refreshKey?: number;
  onCount?: (connected: number, shown: number) => void;
}) {
  const { hosts, refresh } = usePaseoHosts(refreshKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<PaseoHost | null>(null);

  const searching = search.trim().length > 0;
  const connected = hosts?.some((host) => host.status === "connected") ?? false;
  const visible = hosts !== null
    && filter !== "mcp"
    && (searching || category === null || inForgeAppsCategory(category))
    && (searching || filter !== "connected" || connected)
    && paseoMatchesSearch(search);

  useEffect(() => {
    onCount?.(connected ? 1 : 0, visible ? 1 : 0);
  }, [connected, visible, onCount]);

  /** Runs one change and reloads the list; answers the server's refusal, or null. */
  const run = useCallback(async (change: () => Promise<unknown>): Promise<string | null> => {
    try {
      await change();
    } catch (failure) {
      return refusal(failure);
    }
    await refresh();
    return null;
  }, [refresh]);

  const rowChange = (change: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void run(change).then(setError).finally(() => setBusy(false));
  };

  if (!visible || hosts === null) return null;

  return (
    <>
      <PaseoHostTile
        hosts={hosts}
        busy={busy}
        error={error}
        onAdd={(input) => run(() => addPaseoHost(input))}
        onUpdate={(id, input) => run(() => updatePaseoHost(id, input))}
        onToggle={(host) => rowChange(() => updatePaseoHost(host.id, { enabled: !host.enabled }))}
        onRemove={setRemoving}
      />
      <ConfirmDialog
        open={removing !== null}
        layer="z-[60]"
        tone="danger"
        title={t("paseoHosts.remove")}
        confirmLabel={t("paseoHosts.remove")}
        body={removing ? t("paseoHosts.removeBody", { label: removing.label }) : ""}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          const host = removing;
          setRemoving(null);
          if (host) rowChange(() => removePaseoHost(host.id));
        }}
      />
    </>
  );
}

import { useEffect, useState } from "react";
import {
  connectForgeApp,
  disconnectForgeApp,
  forgeMatchesSearch,
  inForgeAppsCategory,
  useForgeApps,
  type ForgeId,
} from "@/lib/forge-apps";
import { EventConnectorTile } from "./EventConnectorTile";

/** Unified GitHub & self-hosted GitLab app tiles rendered inline inside Apps → Developer tools. */
export function EventConnectorCards({ filter, category, search, refreshKey = 0, cards, onCount }: {
  filter: "all" | "connected" | "mcp";
  category: string | null;
  search: string;
  refreshKey?: number;
  cards?: ReadonlyArray<{ slug: string; logo: string | null }> | null;
  onCount?: (connected: number, shown: number) => void;
}) {
  const { apps, replace } = useForgeApps(refreshKey);
  const [busyId, setBusyId] = useState<ForgeId | null>(null);
  const [errors, setErrors] = useState<Record<string, string | null>>({});

  const searching = search.trim().length > 0;
  const visible = (apps ?? []).filter((app) => {
    if (filter === "mcp") return false;
    if (!searching && category !== null && !inForgeAppsCategory(category)) return false;
    if (!searching && filter === "connected" && !app.connected) return false;
    return forgeMatchesSearch(app, search);
  });
  const connectedCount = (apps ?? []).filter((app) => app.connected).length;

  useEffect(() => {
    onCount?.(connectedCount, visible.length);
  }, [connectedCount, visible.length, onCount]);

  if (visible.length === 0) return null;

  const run = (id: ForgeId, task: Promise<Parameters<typeof replace>[0]>): Promise<boolean> => {
    setBusyId(id);
    setErrors((current) => ({ ...current, [id]: null }));
    return task
      .then((updated) => { replace(updated); return true; })
      .catch((failure) => {
        setErrors((current) => ({ ...current, [id]: failure instanceof Error ? failure.message : String(failure) }));
        return false;
      })
      .finally(() => setBusyId((current) => (current === id ? null : current)));
  };

  return (
    <>
      {visible.map((app) => (
        <EventConnectorTile
          key={app.id}
          app={app}
          logo={cards?.find((c) => c.slug === app.id)?.logo ?? null}
          busy={busyId === app.id}
          error={errors[app.id] ?? null}
          onConnect={(input) => run(app.id, connectForgeApp(app.id, input))}
          onDisconnect={() => run(app.id, disconnectForgeApp(app.id))}
        />
      ))}
    </>
  );
}

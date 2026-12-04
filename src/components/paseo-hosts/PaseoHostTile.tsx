import { Check, Loader2 } from "lucide-react";
import { useState } from "react";
import paseoLogo from "@/assets/paseo/logo.png";
import { ServiceIcon } from "@/components/ServiceIcon";
import { Switch } from "@/components/SettingsPrimitives";
import { t } from "@/lib/i18n";
import type { PaseoHost, PaseoHostInput } from "@/lib/paseo-hosts";
import { PaseoHostForm } from "./PaseoHostForm";

const BUTTON = "inline-flex h-7 min-w-[64px] shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink hover:bg-raised-hover disabled:opacity-40";

function Status({ host }: { host: PaseoHost }) {
  if (host.status === "connected") {
    return <span className="inline-flex items-center gap-1 text-[12px] text-success"><Check size={12} strokeWidth={2.5} aria-hidden="true" />{t("paseoHosts.statusConnected")}</span>;
  }
  if (host.status === "disabled") return <span className="text-[12px] text-ink-secondary">{t("paseoHosts.statusOff")}</span>;
  const code = host.lastError && <span className="font-mono text-danger" data-error-code={host.lastError}>{host.lastError}</span>;
  if (host.status === "error") {
    return <span className="inline-flex items-center gap-1.5 text-[12px]"><span className="text-danger">{t("paseoHosts.statusError")}</span>{code}</span>;
  }
  const waiting = <span className="inline-flex items-center gap-1 text-ink-secondary"><Loader2 size={12} className="animate-spin" aria-hidden="true" />{t(host.lastError ? "paseoHosts.statusRetrying" : "paseoHosts.statusConnecting")}</span>;
  return <span className="inline-flex items-center gap-1.5 text-[12px]">{waiting}{code}</span>;
}

function HostRow({ host, busy, onToggle, onEdit, onRemove }: {
  host: PaseoHost;
  busy: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <div data-paseo-host={host.id} className="flex items-center gap-3 rounded-lg bg-inset px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="truncate text-[13px] font-semibold leading-5 text-ink">{host.label}</span>
          <Status host={host} />
        </div>
        <p className="truncate font-mono text-[12px] leading-4 text-ink-secondary" title={host.connection}>{host.connection}</p>
        <p className="text-[12px] leading-4 text-ink-secondary" data-password-saved={host.passwordSaved}>{t(host.passwordSaved ? "paseoHosts.passwordSaved" : "paseoHosts.passwordNotSaved")}</p>
      </div>
      <Switch checked={host.enabled} disabled={busy} aria-label={t("paseoHosts.enable", { label: host.label })} onClick={onToggle} />
      <button type="button" disabled={busy} onClick={onEdit} className={BUTTON}>{t("paseoHosts.edit")}</button>
      <button type="button" disabled={busy} onClick={onRemove} className={BUTTON}>{t("paseoHosts.remove")}</button>
    </div>
  );
}

/** The Paseo tile in Apps → Developer tools: the hosts OpenMausBot connects to, with Add, Edit, the on/off switch and Remove. */
export function PaseoHostTile({ hosts, busy, error, onAdd, onUpdate, onToggle, onRemove }: {
  hosts: readonly PaseoHost[];
  busy: boolean;
  error: string | null;
  onAdd: (input: PaseoHostInput) => Promise<string | null>;
  onUpdate: (id: string, input: PaseoHostInput) => Promise<string | null>;
  onToggle: (host: PaseoHost) => void;
  onRemove: (host: PaseoHost) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = hosts.find((host) => host.id === editingId);
  const connected = hosts.length > 0 && hosts.every((host) => host.status === "connected");

  const finish = (close: () => void) => (refusal: string | null) => { if (refusal === null) close(); return refusal; };

  return (
    <div
      data-event-source-tile="paseo"
      className="flex min-w-0 flex-col rounded-xl px-2 py-2 transition-colors hover:bg-raised/40 @xl:col-span-2"
    >
      <div className="flex items-center gap-3">
        <ServiceIcon card={{ logo: paseoLogo, domain: null, label: "Paseo" }} className="size-10 shrink-0 rounded-[8px]" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold leading-5 text-ink">Paseo</span>
            {connected && <Check size={13} strokeWidth={2.5} className="shrink-0 text-success" aria-label={t("apps.connected")} />}
          </div>
          <p className="truncate text-[13px] leading-[18px] text-ink-secondary">{t("paseoHosts.subtitle", { count: hosts.length })}</p>
        </div>
        <button type="button" onClick={() => { setAdding(true); setEditingId(null); }} className={BUTTON}>{t("paseoHosts.add")}</button>
      </div>
      <div className="ps-[52px]">
        {adding && (
          <PaseoHostForm
            onSubmit={(input) => onAdd(input).then(finish(() => setAdding(false)))}
            onCancel={() => setAdding(false)}
          />
        )}
        {hosts.length > 0 && (
          <div className={adding ? "mt-3 flex flex-col gap-1.5" : "mt-2 flex flex-col gap-1.5"}>
            {hosts.map((host) => (
              <HostRow
                key={host.id}
                host={host}
                busy={busy}
                onToggle={() => onToggle(host)}
                onEdit={() => { setEditingId(host.id); setAdding(false); }}
                onRemove={() => onRemove(host)}
              />
            ))}
          </div>
        )}
        {editing && (
          <PaseoHostForm
            key={editing.id}
            host={editing}
            onSubmit={(input) => onUpdate(editing.id, input).then(finish(() => setEditingId(null)))}
            onCancel={() => setEditingId(null)}
          />
        )}
        {error && <p role="alert" className="mt-1.5 text-[12px] text-danger">{error}</p>}
      </div>
    </div>
  );
}

import { Loader2 } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { PaseoHost, PaseoHostInput } from "@/lib/paseo-hosts";

const INPUT = "h-8 w-full min-w-0 rounded-lg bg-inset px-2.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none focus:ring-1 focus:ring-accent/50";
const BUTTON = "inline-flex h-7 min-w-[64px] shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink hover:bg-raised-hover disabled:opacity-40";
const TAB = "flex-1 py-1.5 text-[12px]";

type Mode = "direct" | "ssh";

/** Adds a host (`host` unset: Direct or SSH) or edits one (its label and address; an empty password keeps the saved one). `onSubmit`
 * answers null when the daemon accepted it, or the server's refusal to show under the form. */
export function PaseoHostForm({ host, onSubmit, onCancel }: {
  host?: PaseoHost;
  onSubmit: (input: PaseoHostInput) => Promise<string | null>;
  onCancel: () => void;
}) {
  const editing = host !== undefined;
  const [mode, setMode] = useState<Mode>("direct");
  const [label, setLabel] = useState(host?.label ?? "");
  const [connection, setConnection] = useState(host?.connection ?? "");
  const [sshTarget, setSshTarget] = useState("");
  const [sshPort, setSshPort] = useState("");
  const [daemonPort, setDaemonPort] = useState("");
  const [password, setPassword] = useState("");
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const address = mode === "ssh"
    ? `ssh://${sshTarget.trim()}${sshPort.trim() ? `:${sshPort.trim()}` : ""}?daemonPort=${daemonPort.trim()}`
    : connection.trim();
  const complete = label.trim() !== "" && (mode === "ssh" ? sshTarget.trim() !== "" && daemonPort.trim() !== "" : address !== "");

  const submit = () => {
    if (!complete || testing) return;
    setTesting(true);
    setError(null);
    void onSubmit({ label: label.trim(), connection: address, ...(password ? { password } : {}) })
      .then((refusal) => setError(refusal))
      .finally(() => setTesting(false));
  };
  const enter = (event: { key: string }) => { if (event.key === "Enter") submit(); };
  const input = (name: string, value: string, set: (value: string) => void, placeholder: string, extra: { type?: string } = {}) => (
    <input
      type={extra.type ?? "text"}
      name={name}
      value={value}
      disabled={testing}
      autoComplete="off"
      spellCheck={false}
      aria-label={placeholder}
      placeholder={placeholder}
      onChange={(event) => set(event.target.value)}
      onKeyDown={enter}
      className={INPUT}
    />
  );

  return (
    <div
      data-paseo-form={editing ? "edit" : mode}
      className={cn("flex flex-col items-start gap-2", editing ? "mt-1.5 rounded-lg border border-hairline/40 p-2.5" : "mt-2")}
    >
      {!editing && (
        <div className="flex w-full overflow-hidden rounded-lg border border-hairline/40">
          <button type="button" aria-pressed={mode === "direct"} onClick={() => setMode("direct")} className={cn(TAB, mode === "direct" ? "bg-raised text-ink" : "text-ink-secondary hover:bg-raised/60 hover:text-ink")}>{t("paseoHosts.direct")}</button>
          <button type="button" aria-pressed={mode === "ssh"} onClick={() => setMode("ssh")} className={cn(TAB, "border-s border-hairline/40", mode === "ssh" ? "bg-raised text-ink" : "text-ink-secondary hover:bg-raised/60 hover:text-ink")}>SSH</button>
        </div>
      )}
      {input("label", label, setLabel, t(editing ? "paseoHosts.editLabel" : "paseoHosts.fieldLabel"))}
      {mode === "direct" && input("connection", connection, setConnection, t(editing ? "paseoHosts.editConnection" : "paseoHosts.fieldConnection"))}
      {mode === "ssh" && (
        <>
          {input("sshTarget", sshTarget, setSshTarget, "user@host")}
          <div className="grid w-full grid-cols-2 gap-2">
            {input("sshPort", sshPort, setSshPort, t("paseoHosts.fieldSshPort"))}
            {input("daemonPort", daemonPort, setDaemonPort, t("paseoHosts.fieldDaemonPort"))}
          </div>
        </>
      )}
      {input("password", password, setPassword, t(host?.passwordSaved ? "paseoHosts.editPassword" : "paseoHosts.fieldPassword"), { type: "password" })}
      <p className="text-[12px] leading-4 text-ink-secondary">{t(editing ? "paseoHosts.editHint" : "paseoHosts.addHint")}</p>
      <div className="flex items-center gap-3">
        <button type="button" disabled={!complete || testing} onClick={submit} className={BUTTON}>
          {testing ? <Loader2 size={14} className="animate-spin" /> : t(editing ? "common.save" : "connectors.action.connect")}
        </button>
        <button type="button" onClick={onCancel} className="inline-flex items-center gap-1 text-[12px] font-medium text-accent-text hover:underline disabled:opacity-40">{t("common.cancel")}</button>
      </div>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    </div>
  );
}

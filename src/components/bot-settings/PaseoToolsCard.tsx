import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { Bot } from "@/state/store";
import { Switch } from "../SettingsPrimitives";

/** Whether this bot may start agents that run commands on the person's Paseo hosts: off until a person turns it on. */
export function PaseoToolsCard({ bot, patch }: { bot: Bot; patch: (patch: { paseoTools: boolean }) => void }) {
  const admin = useOwnerOrAdmin();
  const on = bot.paseoTools === true;
  return (
    <div className="rounded-xl bg-card p-4" data-testid="access-paseo-tools" data-paseo-tools={on}>
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="text-[15px] font-medium text-ink">{t("botAccess.paseoTools.title")}</div>
          <div className="mt-0.5 text-[13px] text-ink-secondary">{t("botAccess.paseoTools.description")}</div>
        </div>
        <Switch checked={on} disabled={admin === false} aria-label={t("botAccess.paseoTools.switch")} onClick={() => patch({ paseoTools: !on })} className="disabled:cursor-not-allowed" />
      </div>
    </div>
  );
}

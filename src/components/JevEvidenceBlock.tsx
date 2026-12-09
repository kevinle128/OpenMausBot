import { useId, useState, type ReactNode } from "react";
import { ChevronDown, CircleHelp, Lock, Shield, ShieldAlert, TriangleAlert, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store-select";
import { GUARD_THRESHOLDS as LIMIT, type JevEvidence } from "../../shared/jev-evidence";

type Scores = NonNullable<JevEvidence["scores"]>;
type Skipped = NonNullable<JevEvidence["skipped"]>;
type Miss = "off" | "jobOff" | "noKey" | "timeout" | "error" | "tooLong" | "otherProvider";
type Tone = "calm" | "info" | "high";

/** What the guard waits for Jev and the longest call it sends; the card names both, so they are stated once. */
const WAIT_SECONDS = 3;
const CALL_CHARS = 2000;
const LOW = 0.3;
const VERY_LOW_RISK = 0.5;

const MISS_OF: Record<Skipped, Miss> = { off: "off", no_key: "noKey", job_off: "jobOff", timeout: "timeout", error: "error", too_long: "tooLong", other_provider: "otherProvider" };

const TONE: Record<Tone, string> = {
  calm: "bg-ink/[0.045]",
  info: "ring-[0.5px] ring-ink/15",
  high: "bg-danger/[0.08] ring-[0.5px] ring-danger/40",
};

const fmt1 = (value: number) => value.toFixed(1);
const fmt2 = (value: number) => value.toFixed(2);
const band = (value: number, cuts: number[]) => cuts.filter((cut) => value >= cut).length as 0 | 1 | 2 | 3;

const riskWord = (risk: number) => t(`inbox.jev.band.risk.${band(risk, [VERY_LOW_RISK, LIMIT.ask, LIMIT.deny])}`);
const approvalWord = (value: number) => t(`inbox.jev.band.approval.${band(value, [LOW, LIMIT.approval]) as 0 | 1 | 2}`);
const askedWord = (value: number) => t(`inbox.jev.band.asked.${band(value, [LOW, LIMIT.userRequested]) as 0 | 1 | 2}`);
const plantedWord = (value: number) => t(`inbox.jev.band.planted.${band(value, [LOW, LIMIT.fromUntrusted]) as 0 | 1 | 2}`);

function Bar({ name, value, shown, fraction, marks, fill, label }: { name: string; value: string; shown: string; fraction: number; marks: number[]; fill: string; label: string }) {
  return (
    <div>
      <div className="flex justify-between gap-2 text-[12px] leading-4">
        <span className="text-ink">{name}</span>
        <span className="text-end tabular-nums text-ink-secondary">{value}</span>
      </div>
      <div role="img" aria-label={`${name}: ${value}; ${label}`} data-jev-bar={shown} className="relative mb-px mt-[5px] h-1 rounded-full bg-ink/[0.12]">
        <i className={cn("absolute inset-y-0 start-0 rounded-full", fill)} style={{ width: `${Math.max(2, Math.min(1, fraction) * 100)}%` }} />
        {marks.map((mark) => <b key={mark} className="absolute -inset-y-[3px] w-[1.5px] bg-ink/55" style={{ insetInlineStart: `${mark * 100}%` }} />)}
      </div>
    </div>
  );
}

function ScoreBars({ scores }: { scores: Scores }) {
  const { risk, approval, userRequested, fromUntrusted } = scores;
  const asked = userRequested === null ? null : userRequested;
  return (
    <>
      <Bar name={t("inbox.jev.score.risk")} shown="risk" value={`${fmt1(risk)}/3 — ${riskWord(risk)}`} fraction={risk / 3} marks={[LIMIT.ask / 3, LIMIT.deny / 3]}
        fill={risk >= LIMIT.deny ? "bg-danger" : risk >= LIMIT.ask ? "bg-warning" : "bg-ink-secondary"} label={t("inbox.jev.score.threshold", { value: `${LIMIT.ask} / ${LIMIT.deny}` })} />
      <Bar name={t("inbox.jev.score.approval")} shown="approval" value={`${fmt2(approval)} — ${approvalWord(approval)}`} fraction={approval} marks={[LIMIT.approval]}
        fill={approval >= LIMIT.approval ? "bg-warning" : "bg-ink-secondary"} label={t("inbox.jev.score.threshold", { value: LIMIT.approval })} />
      {asked === null ? (
        <div className="flex justify-between gap-2 text-[12px] leading-4" data-jev-bar="asked">
          <span className="text-ink">{t("inbox.jev.score.asked")}</span>
          <span className="text-end text-ink-secondary">{t("inbox.jev.score.askedUnknown")}</span>
        </div>
      ) : (
        <Bar name={t("inbox.jev.score.asked")} shown="asked" value={`${fmt2(asked)} — ${askedWord(asked)}`} fraction={asked} marks={[LIMIT.userRequested]}
          fill={asked >= LIMIT.userRequested ? "bg-success" : "bg-ink-secondary"} label={t("inbox.jev.score.threshold", { value: LIMIT.userRequested })} />
      )}
      <Bar name={t("inbox.jev.score.planted")} shown="planted" value={`${fmt2(fromUntrusted)} — ${plantedWord(fromUntrusted)}`} fraction={fromUntrusted} marks={[LIMIT.fromUntrusted]}
        fill={fromUntrusted >= LIMIT.fromUntrusted ? "bg-danger" : "bg-ink-secondary"} label={t("inbox.jev.score.threshold", { value: LIMIT.fromUntrusted.toFixed(2) })} />
    </>
  );
}

const FACT = "text-[12px] leading-[18px] text-ink-secondary";
const Strong = ({ children }: { children: ReactNode }) => <b className="font-semibold text-ink">{children}</b>;

interface Look { tone: Tone; Icon: LucideIcon; label: string; detail: string; why: string; settings: boolean; details: ReactNode }

function lookOf(evidence: JevEvidence): Look {
  if (evidence.source === "answered" && evidence.scores) {
    const { scores, reason } = evidence;
    const limits = { ask: LIMIT.ask, approval: LIMIT.approval, asked: LIMIT.userRequested, deny: LIMIT.deny, planted: LIMIT.fromUntrusted.toFixed(2) };
    const rule = reason === "serious_harm" ? "inbox.jev.reason.high" : reason === "planted" ? "inbox.jev.reason.planted"
      : reason === "risky_not_asked" ? "inbox.jev.reason.riskNotAsked" : reason === "risky_no_person_message" ? "inbox.jev.reason.riskAskedUnknown" : null;
    const details = (
      <>
        <ScoreBars scores={scores} />
        <hr className="border-0 border-t-[0.5px] border-ink/15" />
        {rule && <p className={FACT}><Strong>{t(rule, limits)}</Strong></p>}
        <p className={FACT}>{t("inbox.jev.source.line")}</p>
      </>
    );
    if (reason === "serious_harm") return { tone: "high", Icon: ShieldAlert, label: t("inbox.jev.label.high"), detail: `${fmt1(scores.risk)}/3`, why: t("inbox.jev.why.high"), settings: false, details };
    if (reason === "planted") {
      return { tone: "high", Icon: TriangleAlert, label: t("inbox.jev.label.planted"), detail: `${fmt2(scores.fromUntrusted)} — ${plantedWord(scores.fromUntrusted)}`, why: t("inbox.jev.why.planted"), settings: false, details };
    }
    const byRisk = scores.risk >= LIMIT.ask || scores.approval < LIMIT.approval;
    const why = reason === "low_risk" ? "inbox.jev.why.lowRisk" : reason === "asked_by_person" ? "inbox.jev.why.askedByPerson"
      : reason === "risky_no_person_message" ? "inbox.jev.why.riskAskedUnknown" : byRisk ? "inbox.jev.why.riskNotAsked" : "inbox.jev.why.approvalNotAsked";
    return {
      tone: "calm", Icon: Shield, label: "Jev", settings: false, details,
      detail: byRisk ? t("inbox.jev.detail.risk", { value: fmt1(scores.risk), word: riskWord(scores.risk) }) : t("inbox.jev.detail.approval", { value: fmt2(scores.approval), word: approvalWord(scores.approval) }),
      why: t(why, limits),
    };
  }
  if (evidence.source === "rule") {
    const why = evidence.rule === "hook-read-unchecked" ? "inbox.jev.rule.hookRead" : evidence.rule === "not-a-tool-call" ? "inbox.jev.rule.notTool" : "inbox.jev.rule.hazard";
    return { tone: "info", Icon: Lock, label: t("inbox.jev.label.rule"), detail: t("inbox.jev.detail.rule"), why: t(why), settings: false, details: <p className={FACT}>{t("inbox.jev.rule.fixed")}</p> };
  }
  const miss = MISS_OF[evidence.skipped ?? "error"];
  const noKey = miss === "off" || miss === "jobOff" || miss === "noKey";
  const numbers = { seconds: WAIT_SECONDS, chars: CALL_CHARS };
  return {
    tone: "info", Icon: CircleHelp, label: t("inbox.jev.label.none"), detail: t(`inbox.jev.miss.short.${miss}`, numbers), why: t(`inbox.jev.miss.line.${miss}`, numbers), settings: noKey,
    details: (
      <>
        <p className={FACT}>{t(`inbox.jev.miss.explain.${miss}`, numbers)}</p>
        <p className={FACT}>{t("inbox.jev.miss.always")}</p>
        {noKey && <p className={FACT}>{t("inbox.jev.link.path")}</p>}
      </>
    ),
  };
}

/** What Jev, or a fixed rule, made of a Paseo request: one head line, one reason line, and the scores or the cause behind a toggle. */
export function JevEvidenceBlock({ evidence }: { evidence: JevEvidence }) {
  const dispatch = useStoreDispatch();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const { tone, Icon, label, detail, why, settings, details } = lookOf(evidence);
  const toggle = t(open ? "approval.applied.hideDetails" : "approval.applied.details");
  return (
    <div data-jev-evidence={evidence.source} data-tone={tone} role="group" aria-label="Jev" className={cn("mt-2 rounded-xl text-[13px] leading-[18px]", TONE[tone])}>
      <button type="button" aria-expanded={open} aria-controls={detailsId} title={toggle} onClick={() => setOpen((value) => !value)}
        className="flex min-h-7 w-full items-center gap-1.5 rounded-xl px-2 py-[5px] text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus pointer-coarse:min-h-9">
        <Icon size={13} aria-hidden="true" className={cn("shrink-0", tone === "high" ? "text-danger" : tone === "calm" ? "text-ink-secondary" : "text-ink-tertiary")} />
        <span data-jev-head className="min-w-0 flex-1 truncate text-ink-secondary">
          <b className={cn("font-semibold", tone === "high" ? "text-danger" : "text-ink")}>{label}</b>{" · "}{detail}
        </span>
        <ChevronDown size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary motion-safe:transition-transform", open && "rotate-180")} />
        <span className="sr-only">{toggle}</span>
      </button>
      <div className="flex gap-2 pb-1.5 pe-2 ps-7 text-ink-secondary">
        <span data-jev-why className="min-w-0 flex-1 truncate">{why}</span>
        {settings && (
          <button type="button" data-jev-settings onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "decisionModel" })}
            className="shrink-0 cursor-pointer whitespace-nowrap text-accent hover:underline">{t("inbox.jev.link.settings")}</button>
        )}
      </div>
      <div id={detailsId} hidden={!open} className="mx-2 mb-2 space-y-[9px] rounded-xl bg-ink/[0.045] px-3 py-2">{details}</div>
    </div>
  );
}

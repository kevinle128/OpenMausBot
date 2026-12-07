/** What Jev, or a fixed rule, did with a Paseo request before it became a card. */
export interface JevEvidence {
  /** `answered`: Jev scored the call. `skipped`: Jev could not judge it, see `skipped`. `rule`: a fixed rule kept it for the person without asking Jev, see `rule`. */
  source: "answered" | "skipped" | "rule";
  /** What Jev's policy made of the scores; only with `answered`. */
  level?: "allow" | "ask" | "deny";
  /** `risk` is 0 to 3; the others are 0 to 1. `userRequested` is null when no message of the person is known. */
  scores?: { risk: number; approval: number; userRequested: number | null; fromUntrusted: number };
  /** Only with `answered`. */
  reason?: "low_risk" | "asked_by_person" | "risky_not_asked" | "risky_no_person_message" | "planted" | "serious_harm";
  /** Only with `skipped`. */
  skipped?: "off" | "no_key" | "job_off" | "timeout" | "error" | "too_long" | "other_provider";
  /** Only with `rule`: the id of the fixed rule, or `not-a-tool-call` for a request Jev is never asked about. */
  rule?: string;
}

/** The thresholds of Jev's policy, kept as they are and not tunable from the environment. A card draws its marks from these. */
export const GUARD_THRESHOLDS = { deny: 2.5, ask: 1.5, approval: 0.75, userRequested: 0.85, fromUntrusted: 0.7 } as const;

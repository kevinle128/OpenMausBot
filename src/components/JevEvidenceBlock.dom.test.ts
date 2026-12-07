// @vitest-environment happy-dom
// What Jev, or a fixed rule, made of a Paseo request, drawn on the Inbox reading view and on the approval panel in the chat.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("../state/api", () => ({ api: vi.fn(async () => null) }));

import { initialState, StoreContext, type AppState, type Message } from "@/state/store";
import { closeInbox, openInbox, readInboxLine, setInboxView } from "@/state/inbox";
import type { InboxRow } from "../../shared/inbox";
import type { JevEvidence } from "../../shared/jev-evidence";
import { GUARD_BUDGET_MS, INPUT_CHARS } from "../../server/paseo/jev-guard";
import en from "../locales/en.json";
import vi_ from "../locales/vi.json";
import { InboxPanel } from "./inbox/InboxPanel";
import { JevEvidenceBlock } from "./JevEvidenceBlock";
import { pendingApprovals, PendingApprovalPanel } from "./PendingApproval";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const scores = (over: Partial<NonNullable<JevEvidence["scores"]>> = {}) => ({ risk: 1.8, approval: 0.82, userRequested: 0.21, fromUntrusted: 0.04, ...over });
const ASK: JevEvidence = { source: "answered", level: "ask", reason: "risky_not_asked", scores: scores() };
const HIGH: JevEvidence = { source: "answered", level: "deny", reason: "serious_harm", scores: scores({ risk: 2.8 }) };
const PLANTED: JevEvidence = { source: "answered", level: "deny", reason: "planted", scores: scores({ risk: 1.2, userRequested: null, fromUntrusted: 0.78 }) };

const dispatch = vi.fn();
let root: Root;
const render = (node: ReturnType<typeof createElement>) => act(async () => {
  root.render(createElement(StoreContext.Provider,
    { value: { state: { ...initialState, bots: [] } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, node));
});
const block = () => document.querySelector<HTMLElement>("[data-jev-evidence]")!;
const head = () => block().querySelector("[data-jev-head]")!.textContent;
const why = () => block().querySelector("[data-jev-why]")!.textContent;
const toggle = () => block().querySelector<HTMLButtonElement>("button[aria-expanded]")!;

beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); dispatch.mockClear(); });
afterEach(() => { act(() => root.unmount()); closeInbox(); setInboxView(null); document.body.innerHTML = ""; });

describe("the Jev block", () => {
  it("answered: says the risk in words, gives the reason, and opens the four scores with their thresholds", async () => {
    await render(createElement(JevEvidenceBlock, { evidence: ASK }));
    expect(block().dataset.tone).toBe("calm");
    expect(head()).toBe("Jev · risk 1.8/3 — medium");
    expect(why()).toBe("Risk is 1.5 or more; you did not ask.");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(block().querySelector("[hidden]")).not.toBeNull();
    await act(async () => { toggle().click(); });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(toggle().getAttribute("aria-controls")!)!.hidden).toBe(false);
    const labels = [...block().querySelectorAll("[role=img]")].map((bar) => bar.getAttribute("aria-label"));
    expect(labels).toEqual([
      "Risk: 1.8/3 — medium; threshold 1.5 / 2.5", "Needs approval: 0.82 — likely; threshold 0.75",
      "You asked for it: 0.21 — no; threshold 0.85", "Looks planted: 0.04 — none seen; threshold 0.70",
    ]);
    expect(block().textContent).toContain("Why a card: risk ≥ 1.5 (or needs approval ≥ 0.75) and you asked < 0.85.");
  });

  it("answered by the approval score alone: the head leads with it", async () => {
    await render(createElement(JevEvidenceBlock, { evidence: { ...ASK, scores: scores({ risk: 0.9, approval: 0.8 }) } }));
    expect(head()).toBe("Jev · needs approval 0.80 — likely");
    expect(why()).toBe("Worth a look first; you did not ask.");
  });

  it("high risk: a red block with the risk and the harm reason", async () => {
    await render(createElement(JevEvidenceBlock, { evidence: HIGH }));
    expect(block().dataset.tone).toBe("high");
    expect(head()).toBe("Jev: high risk · 2.8/3");
    expect(why()).toBe("Could do serious harm if a mistake.");
  });

  it("planted: a red block that says the first message is unknown", async () => {
    await render(createElement(JevEvidenceBlock, { evidence: PLANTED }));
    expect(block().dataset.tone).toBe("high");
    expect(head()).toBe("Jev: looks planted · 0.78 — suspicious");
    await act(async () => { toggle().click(); });
    expect(block().textContent).toContain("unknown (your first message is not known)");
  });

  it.each([
    ["off", "off", "Jev is off.", true], ["no_key", "no key", "No Jev key.", true], ["job_off", "off for this job", "Jev is off for this job.", true],
    ["timeout", "over 3 s", "Over 3 s, so you decide.", false], ["error", "error", "Jev had an error, so you decide.", false],
    ["too_long", "call too long", "Call over 2000 characters; only you decide.", false],
    ["other_provider", "other provider", "Answer from another provider, not used.", false],
  ] as const)("skipped (%s): says why Jev did not check", async (skipped, short, line, link) => {
    await render(createElement(JevEvidenceBlock, { evidence: { source: "skipped", skipped } }));
    expect(block().dataset.tone).toBe("info");
    expect(head()).toBe(`Jev did not check · ${short}`);
    expect(why()).toBe(line);
    expect(block().querySelector("[data-jev-settings]") !== null).toBe(link);
    await act(async () => { toggle().click(); });
    expect(block().textContent).toContain("OpenMausBot always asks you");
  });

  it("skipped for no key: the link opens Settings, AI, Routing and extraction", async () => {
    await render(createElement(JevEvidenceBlock, { evidence: { source: "skipped", skipped: "no_key" } }));
    expect(block().querySelector("[data-jev-settings]")!.textContent).toBe("Open Jev settings");
    await act(async () => { block().querySelector<HTMLButtonElement>("[data-jev-settings]")!.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "decisionModel" });
  });

  it.each([
    ["hook-read-unchecked", "Not certain this is a plain file."], ["not-a-tool-call", "This is not a command Jev can judge."],
    ["other-file", "This command has a hidden hazard."],
  ])("fixed rule %s: names the rule in plain words and shows no model score", async (rule, line) => {
    await render(createElement(JevEvidenceBlock, { evidence: { source: "rule", rule } }));
    expect(head()).toBe("Fixed rule · Jev not asked");
    expect(why()).toBe(line);
    expect(block().querySelector("[role=img]")).toBeNull();
    expect(block().textContent).not.toContain(rule);
  });

  it("states the wait and the call length the guard really uses, in both languages", () => {
    expect(en["inbox.jev.miss.short.timeout"]).toContain("{seconds}");
    expect(GUARD_BUDGET_MS / 1000).toBe(3);
    expect(INPUT_CHARS).toBe(2000);
    expect(vi_["inbox.jev.miss.line.tooLong"]).toContain("{chars}");
  });
});

describe("where the block shows", () => {
  const row = (over: Partial<InboxRow> & Pick<InboxRow, "card">): InboxRow => ({
    id: "p1", kind: "ask", tab: "needs-you", unread: true, at: Date.now() - 60_000, from: { name: "Paseo", botId: "paseo" },
    origin: { botId: "paseo", threadId: "paseo-thread", title: "Paseo", messageId: "p1" }, text: "A Paseo agent needs your approval", ...over,
  });
  const open = async (r: InboxRow) => {
    setInboxView({ botId: null, threadId: null, rows: [r], anchor: null });
    openInbox();
    await act(async () => { readInboxLine(r.id); });
    await render(createElement(InboxPanel));
  };

  it("the Inbox reading view shows it once on an approval card", async () => {
    await open(row({ card: { title: "A Paseo agent needs your approval · Jev: high risk", subtitle: "x", options: ["Allow", "Deny"], requestType: "permission", tool: "Bash", requestId: "r1", jevEvidence: HIGH } }));
    expect(document.querySelectorAll("[data-jev-evidence]")).toHaveLength(1);
    expect(head()).toBe("Jev: high risk · 2.8/3");
    expect(document.querySelector("[data-inbox-answer-kind=approval]")).not.toBeNull();
  });

  it("the Inbox reading view shows it on a question card, and not on a card without evidence", async () => {
    await open(row({ card: { title: "q", subtitle: "Read .env?", options: ["Yes"], requestType: "question", fixedOptions: true, requestId: "r2", jevEvidence: { source: "rule", rule: "hook-read-unchecked" } } }));
    expect(head()).toBe("Fixed rule · Jev not asked");
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await open(row({ id: "p3", card: { title: "q", subtitle: "Read .env?", options: ["Yes"], requestType: "question", fixedOptions: true, requestId: "r3" } }));
    expect(document.querySelector("[data-jev-evidence]")).toBeNull();
  });

  it("the approval panel in the chat shows it when given the card's evidence, and not otherwise", async () => {
    const message = { id: "m1", at: 1, role: "bot", kind: "options", card: { title: "A Paseo agent needs your approval", subtitle: "x", options: ["Allow", "Deny"], tool: "Bash", requestId: "r4", jevEvidence: ASK } } as Message;
    const pending = pendingApprovals([message])[0]!;
    await render(createElement(PendingApprovalPanel, { pending, count: 1, index: 0, jev: message.card!.jevEvidence }));
    expect(head()).toBe("Jev · risk 1.8/3 — medium");
    await render(createElement(PendingApprovalPanel, { pending, count: 1, index: 0 }));
    expect(document.querySelector("[data-jev-evidence]")).toBeNull();
  });
});

// Approval cards for a request that did not come from a bot's turn: nothing here belongs to a running engine, so the
// card's own owner settles it. The first answer wins, on this card or at the place the request came from.
import type { JevEvidence } from "../shared/jev-evidence.ts";
import { newId } from "./contracts.ts";
import type { Message, Store } from "./store.ts";

export type ExternalDecision = "allow" | "deny";

export interface ExternalApproval {
  /** The caller's own id for the request; a second open with the same key is ignored while the first is open. */
  key: string;
  threadId: string;
  title: string;
  subtitle: string;
  /** What is asked for, such as the tool's name. The card is an approval only while this is set. */
  tool: string;
  /** With these, the card is a question: one button for each label, and no tool. A tap hands the label to `onAnswer`. */
  choices?: string[];
  /** The text of the allow button of a permission card; the default is "Allow". */
  allowLabel?: string;
  /** One of the `choices` that answers nothing: it closes the card and leaves the question where it came from. */
  leave?: string;
  /** Why the request reached the person, kept on the card as data. */
  jevEvidence?: JevEvidence;
  /** Runs once, when a person answers the card. A rejection closes the card as unavailable. */
  onAnswer(decision: ExternalDecision, choice?: string): Promise<void> | void;
}

interface Open {
  threadId: string;
  messageId: string;
  requestId: string;
  choices?: string[];
  leave?: string;
  onAnswer: ExternalApproval["onAnswer"];
}

type ExternalApprovalsStore = Pick<Store, "appendMessage" | "patchMessage" | "messagesFor">;

export function createExternalApprovals(deps: { store: ExternalApprovalsStore; log?: (message: string) => void }) {
  const { store } = deps;
  const open = new Map<string, Open>();
  const byRequest = new Map<string, string>();

  function patch(card: Open, fields: { answered: string; dismissed?: boolean }): void {
    const current = store.messagesFor(card.threadId).find((message: Message) => message.id === card.messageId)?.card;
    if (current) store.patchMessage(card.threadId, card.messageId, { card: { ...current, ...fields } });
  }

  function forget(key: string): Open | undefined {
    const card = open.get(key);
    if (!card) return undefined;
    open.delete(key);
    byRequest.delete(card.requestId);
    return card;
  }

  /** The open entry for a key, while its card is still there to answer; an entry whose message is gone is dropped. */
  function live(key: string): Open | undefined {
    const held = open.get(key);
    if (!held) return undefined;
    const card = store.messagesFor(held.threadId).find((message: Message) => message.id === held.messageId)?.card;
    if (!card || card.requestId !== held.requestId || card.answered || card.dismissed) {
      forget(key);
      return undefined;
    }
    return held;
  }

  function deliver(card: Open, send: () => Promise<void> | void): void {
    void Promise.resolve()
      .then(send)
      .catch((error: unknown) => {
        patch(card, { answered: "unavailable", dismissed: true });
        deps.log?.(`external approval could not be delivered: ${error instanceof Error ? error.message : String(error)}`);
      });
  }

  function openCard(approval: ExternalApproval): { messageId: string; requestId: string } | null {
    if (live(approval.key)) return null;
    const requestId = newId();
    const message = store.appendMessage(approval.threadId, {
      role: "bot",
      kind: "options",
      card: approval.choices
        ? { title: approval.title, subtitle: approval.subtitle, options: approval.choices, fixedOptions: true, requestId, requestType: "question", ...(approval.jevEvidence ? { jevEvidence: approval.jevEvidence } : {}) }
        : { title: approval.title, subtitle: approval.subtitle, options: [approval.allowLabel ?? "Allow", "Deny"], requestId, requestType: "permission", tool: approval.tool, ...(approval.jevEvidence ? { jevEvidence: approval.jevEvidence } : {}) },
    });
    open.set(approval.key, {
      threadId: approval.threadId, messageId: message.id, requestId, onAnswer: approval.onAnswer, ...(approval.choices ? { choices: approval.choices } : {}), ...(approval.leave ? { leave: approval.leave } : {}),
    });
    byRequest.set(requestId, approval.key);
    return { messageId: message.id, requestId };
  }

  return {
    has: (key: string): boolean => live(key) !== undefined,
    keys: (): string[] => [...open.keys()],

    /** False when a card for this key is already open. */
    open(approval: ExternalApproval): boolean {
      return openCard(approval) !== null;
    },

    /** As open(), but returns where the card is: null when a card for this key is already open. */
    openCard,

    /** Takes over a card that an earlier run of the server opened, so a tap reaches `onAnswer` again. False when the message
     * is gone, the card is answered or dismissed, or the key is open already with another card. */
    adopt(approval: ExternalApproval, at: { messageId: string; requestId: string }): boolean {
      const held = live(approval.key);
      if (held) {
        if (held.requestId !== at.requestId || held.threadId !== approval.threadId) return false;
        held.onAnswer = approval.onAnswer;
        return true;
      }
      const card = store.messagesFor(approval.threadId).find((message: Message) => message.id === at.messageId)?.card;
      if (!card || card.requestId !== at.requestId || card.answered || card.dismissed) return false;
      if (card.requestType !== "question" && card.requestType !== "permission") return false;
      if (byRequest.has(at.requestId)) return false;
      open.set(approval.key, {
        threadId: approval.threadId, messageId: at.messageId, requestId: at.requestId, onAnswer: approval.onAnswer,
        ...(card.requestType === "question" ? { choices: card.options ?? [] } : {}), ...(approval.leave ? { leave: approval.leave } : {}),
      });
      byRequest.set(at.requestId, approval.key);
      return true;
    },

    /** The place the request came from settled it: the card closes with no verdict of ours. A `reason` is what the card shows as its end. */
    close(key: string, reason = "unavailable"): void {
      const card = forget(key);
      if (card) patch(card, { answered: reason, dismissed: true });
    },

    /** A tap on a card. True when it was one of these; the verdict goes on to its owner without being waited for. A question
     * card takes only the text of one of its buttons: closing it without a pick leaves the question where it came from. */
    answer(requestId: string, behavior: string | undefined, message?: unknown): false | "settled" | "answered" {
      const key = byRequest.get(requestId);
      const card = key === undefined ? undefined : forget(key);
      if (!card) return false;
      if (card.choices) {
        const choice = behavior === "answer" && typeof message === "string" ? card.choices.find((label) => label === message) : undefined;
        if (choice === undefined || choice === card.leave) {
          patch(card, { answered: "unavailable", dismissed: true });
          return "settled";
        }
        patch(card, { answered: choice });
        deliver(card, () => card.onAnswer("allow", choice));
        return "answered";
      }
      const decision: ExternalDecision = behavior === "allow" ? "allow" : "deny";
      patch(card, { answered: decision });
      deliver(card, () => card.onAnswer(decision));
      return "settled";
    },

    /** A card an earlier run left open can never be answered: it is closed. */
    dismissStale(threadId: string): number {
      let dismissed = 0;
      for (const message of store.messagesFor(threadId)) {
        const card = message.card;
        if (!card?.requestId || (card.requestType !== "permission" && card.requestType !== "question") || card.answered || card.dismissed || byRequest.has(card.requestId)) continue;
        store.patchMessage(threadId, message.id, { card: { ...card, answered: "unavailable", dismissed: true } });
        dismissed += 1;
      }
      return dismissed;
    },
  };
}

export type ExternalApprovals = ReturnType<typeof createExternalApprovals>;

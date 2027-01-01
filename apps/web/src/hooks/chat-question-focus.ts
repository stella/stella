import { focusUnlessWriting } from "@stll/ui/editable-target";

const AWAITS_READER = "data-awaits-reader";
const FIRST_ANSWER = "data-first-answer";
const CHAT_END = "data-chat-end";

/** Tells the chat around a card that the card started or stopped waiting. */
const WAITING_CHANGED = "stll:waiting-changed";

type WaitingCard = {
  /** The id of what the card asks. */
  id: string;
} & (
  | { /** What it asks. */ label: string; labelledBy?: never }
  | { /** The ids of the elements that say so. */ labelledBy: string }
);

/** Spread on a card while it waits on the reader. The chat stops at it, and
 *  can give it the focus; the Tab key passes it by. */
export const awaitsReader = (waiting: WaitingCard | null) => {
  if (waiting === null) {
    return {};
  }
  const tellChat = (card: HTMLElement | null) => {
    card?.dispatchEvent(new Event(WAITING_CHANGED, { bubbles: true }));
  };
  return {
    [AWAITS_READER]: waiting.id,
    ...(waiting.labelledBy === undefined
      ? { "aria-label": waiting.label }
      : { "aria-labelledby": waiting.labelledBy }),
    ref: (card: HTMLElement | null) => {
      tellChat(card);
      return () => {
        tellChat(card);
      };
    },
    role: "group" as const,
    tabIndex: -1,
  };
};

/** Spread on the answer that takes the focus as its question starts to wait. */
export const firstAnswer = { [FIRST_ANSWER]: "" } as const;

/** Spread on an empty box right after the chat's content. */
export const chatEnd = { [CHAT_END]: "", tabIndex: -1 } as const;

const waitingCards = (content: Element) =>
  Array.from(
    content.querySelectorAll<HTMLElement>(`[${AWAITS_READER}]`),
    (card) => ({ card, id: card.getAttribute(AWAITS_READER) ?? "" }),
  );

/** The first question in the chat that waits on the reader. */
export const firstWaitingCard = (content: Element) =>
  waitingCards(content).at(0) ?? null;

/** Takes the focus to where the button to the chat's end takes the view: the
 *  question that waits, no answer to it, or else the end. */
export const focusChatEnd = (content: Element) => {
  const end = content.parentElement?.querySelector<HTMLElement>(
    `:scope > [${CHAT_END}]`,
  );
  // The chat scrolls there by itself.
  (firstWaitingCard(content)?.card ?? end)?.focus({ preventScroll: true });
};

type QuestionFocusOptions = {
  content: Element;
  /** Whether the chat shows its reader the first question. */
  showsQuestion: () => boolean;
};

/**
 * Gives the focus to the first question that waits in `content`, unless the
 * person writes: to its first answer as it starts to wait, and to the card
 * itself once the question that held the focus is answered, so that a key
 * still held down answers nothing.
 *
 * The chat does this, not the card: only the chat knows its reader. It decides
 * once the commit that drew the card is over, when it knows them for sure.
 */
export const giveFocusToQuestions = ({
  content,
  showsQuestion,
}: QuestionFocusOptions) => {
  const page = content.ownerDocument;
  const cardAround = (target: EventTarget | null) =>
    waitingCards(content).find(
      ({ card }) => target instanceof Node && card.contains(target),
    ) ?? null;
  let stage: "opening" | "open" | "closed" = "opening";
  let waiting: readonly string[] = [];
  /** The card of this chat the focus was last in, until the reader takes it
   *  elsewhere. */
  let held = cardAround(page.activeElement);
  /** How often the focus moved in the commit that is under way. */
  let moves = 0;

  /** Whether a question that starts to wait may take the focus: not from where
   *  the same commit put it, nor out of a question the reader may be
   *  answering, unless they open this chat beside it. */
  const mayTakeFocus = (isOpening: boolean) => {
    const answering = page.activeElement?.closest(`[${AWAITS_READER}]`);
    return (
      moves === 0 && (!answering || (isOpening && !content.contains(answering)))
    );
  };

  const decide = () => {
    if (stage === "closed") {
      return;
    }
    const isOpening = stage === "opening";
    stage = "open";
    const cards = waitingCards(content);
    const waitedBefore = waiting;
    waiting = cards.map(({ id }) => id);
    const left = held !== null && !waiting.includes(held.id) ? held : null;
    if (left !== null) {
      held = null;
    }
    const first = cards.at(0);
    if (first === undefined) {
      return;
    }
    const active = page.activeElement;
    const isAnswered =
      left !== null &&
      (active === null || active === page.body || left.card.contains(active));
    const starts = !waitedBefore.includes(first.id);
    if (
      !(isAnswered || (starts && mayTakeFocus(isOpening))) ||
      !showsQuestion()
    ) {
      return;
    }
    focusUnlessWriting(
      isAnswered
        ? first.card
        : first.card.querySelector<HTMLElement>(`[${FIRST_ANSWER}]`),
      // The chat brings its card into view.
      { preventScroll: true },
    );
  };
  const decideAfterCommit = () => {
    queueMicrotask(decide);
  };

  const onFocusIn = ({ target }: FocusEvent) => {
    held = cardAround(target);
    moves += 1;
    // Later than every decision the same commit asked for.
    queueMicrotask(() => {
      queueMicrotask(() => {
        moves -= 1;
      });
    });
  };
  // An answer that is taken out of the page drops the focus; a reader who
  // presses beside the card does so too, and the answer is still there.
  const onFocusOut = ({ target }: FocusEvent) => {
    queueMicrotask(() => {
      if (
        page.activeElement === page.body &&
        target instanceof Element &&
        target.isConnected
      ) {
        held = null;
      }
    });
  };
  page.addEventListener("focusin", onFocusIn);
  page.addEventListener("focusout", onFocusOut);
  content.addEventListener(WAITING_CHANGED, decideAfterCommit);
  decideAfterCommit();
  return () => {
    stage = "closed";
    page.removeEventListener("focusin", onFocusIn);
    page.removeEventListener("focusout", onFocusOut);
    content.removeEventListener(WAITING_CHANGED, decideAfterCommit);
  };
};

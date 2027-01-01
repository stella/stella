// Decisions behind the chat transcript's stick-to-bottom behaviour, kept free
// of DOM access so every transition can be driven from a test. The hook in
// `use-stick-to-bottom.ts` reads the scroll metrics, hands them here, and
// applies the outcome (scroll the element, update the visible flags).

// The view is "pinned" (auto-scroll follows, button hidden) only when
// essentially at the bottom. A scroll-up past this both releases the lock and
// shows the button in lockstep — keeping that threshold small is what stops
// the resize observer from yanking the view back and flickering the button.
export const PINNED_BOTTOM_THRESHOLD_PX = 8;

export type ScrollMetrics = {
  readonly clientHeight: number;
  readonly scrollHeight: number;
  readonly scrollTop: number;
};

/** The first question in the chat that waits on the reader. */
export type WaitingQuestion = {
  readonly id: string;
  /** Where its card starts in the content. */
  readonly start: number;
  /** Where a view that just shows its answers ends. */
  readonly answersEnd: number;
  /** Where a view that shows them ends, with the room a chat leaves there. */
  readonly viewEnd: number;
};

export type ChatView = ScrollMetrics & {
  readonly question: WaitingQuestion | null;
};

/** Follow state owned by one attached scroll element. */
export type FollowState = {
  /** The reader left what is followed, so content growth is not followed
   *  until they return to it or press the button. The button shows exactly
   *  then. */
  readonly userScrolledUp: boolean;
  /** The element's scroll offset at the previous scroll event. */
  readonly lastScrollTop: number;
  /** The last question that waited here: the view moves up to one only as it
   *  starts to wait. */
  readonly question: string | null;
};

/** The offset a reader who follows is at: the end, or the end of a question
 *  that waits on them, whatever stands below it. The room below the question
 *  gives way to its first lines, and those to its answers. */
export const followTarget = ({
  clientHeight,
  question,
  scrollHeight,
}: Omit<ChatView, "scrollTop">): number => {
  const end = Math.max(0, scrollHeight - clientHeight);
  if (question === null) {
    return end;
  }
  const withRoom = Math.min(question.viewEnd - clientHeight, question.start);
  const target = Math.max(0, withRoom, question.answersEnd - clientHeight);
  return Math.min(end, target);
};

/**
 * State for a freshly attached scroll element. The escape state belongs to
 * the element, not the provider: the provider outlives a thread switch, so a
 * new viewport starts pinned and measures from its own offset instead of the
 * previous element's.
 */
export const attachFollowState = (scrollTop: number): FollowState => ({
  lastScrollTop: scrollTop,
  question: null,
  userScrolledUp: false,
});

/**
 * A scroll event on the element. An upward move escapes the lock unless the
 * reader is selecting text; landing near the target, or below it, re-arms it.
 *
 * The button's own smooth scroll moves towards the target, so it never
 * escapes, and a reader who interrupts it by touch, keyboard or scrollbar (no
 * wheel event) gets the button back at once. Releasing the lock only near the
 * target is what prevents the resize-observer yank-and-flicker, without a dead
 * band.
 */
export const followAfterScroll = (
  state: FollowState,
  view: ChatView,
  isSelecting: () => boolean,
): FollowState => {
  const { scrollTop } = view;
  const scrolledUp = scrollTop < state.lastScrollTop && !isSelecting();
  const atTarget = followTarget(view) - scrollTop <= PINNED_BOTTOM_THRESHOLD_PX;
  // An event that moved nothing is the app's own (`followAfterHold`,
  // `followAfterOwnScroll`), not the reader's return to the end.
  const moved = scrollTop !== state.lastScrollTop;
  return {
    ...state,
    lastScrollTop: scrollTop,
    userScrolledUp:
      (state.userScrolledUp || scrolledUp) && !(atTarget && moved),
  };
};

/**
 * Wheel-escape detection. The browser may cancel an ongoing programmatic
 * scroll when a wheel event fires, so an upward wheel escapes immediately
 * rather than waiting for the resulting scroll event. Content that fits the
 * viewport cannot scroll, so a wheel there changes nothing; nor does one from
 * below a waiting question, until its scroll passes the question.
 */
export const followAfterWheel = (
  state: FollowState,
  deltaY: number,
  view: ChatView,
): FollowState =>
  deltaY >= 0 ||
  view.scrollHeight <= view.clientHeight ||
  view.scrollTop - followTarget(view) > PINNED_BOTTOM_THRESHOLD_PX
    ? state
    : { ...state, userScrolledUp: true };

/** The reader asks for the newest, or wrote it: following goes on from the
 *  target, which the view scrolls to. */
export const followAfterRequest = (
  state: FollowState,
  { question }: Pick<ChatView, "question">,
): FollowState => ({
  ...state,
  question: question?.id ?? state.question,
  userScrolledUp: false,
});

/** The view was moved to something in the transcript, at its very end maybe:
 *  following pauses, so it stays there however the content grows, until the
 *  reader returns to the end. */
export const followAfterHold = (
  state: FollowState,
  { scrollTop }: Pick<ScrollMetrics, "scrollTop">,
): FollowState => ({
  ...state,
  lastScrollTop: scrollTop,
  userScrolledUp: true,
});

/** The app scrolled the view itself. Its event comes later, maybe after the
 *  reader turned up, and then finds the offset already read. */
export const followAfterOwnScroll = (
  state: FollowState,
  { scrollTop }: Pick<ScrollMetrics, "scrollTop">,
): FollowState => ({ ...state, lastScrollTop: scrollTop });

/** Whether the question waited here before: the view is not taken up to it. */
const isKnownQuestion = (state: FollowState, { question }: ChatView) =>
  question !== null && question.id === state.question;

/** Whether the view is at the waiting question, or goes there as it starts to
 *  wait: not for a reader who is further up, went on below it or selects text. */
export const showsQuestion = (
  state: FollowState,
  view: ChatView,
  isSelecting: () => boolean,
): boolean =>
  view.question !== null &&
  !state.userScrolledUp &&
  !(
    isKnownQuestion(state, view) &&
    view.scrollTop - followTarget(view) > PINNED_BOTTOM_THRESHOLD_PX
  ) &&
  !isSelecting();

export type ContentResizeDecision = {
  /** Where the view goes, if it moves. */
  readonly scrollTo: number | null;
  readonly state: FollowState;
};

/**
 * The content grew or shrank (streaming text, an image loading, a fold
 * opening). Following continues only while the reader has not escaped; the
 * layout change itself is never read as an escape. Text they select holds the
 * view, which pauses following once the target is out of it.
 *
 * Growth never moves the view up from below a waiting question, but for the
 * moment that question starts to wait.
 */
export const decideContentResize = (
  state: FollowState,
  view: ChatView,
  isSelecting: () => boolean,
): ContentResizeDecision => {
  const { question, scrollTop } = view;
  const seen = { ...state, question: question?.id ?? state.question };
  const ahead = followTarget(view) - scrollTop;
  if (
    state.userScrolledUp ||
    ahead === 0 ||
    (ahead < 0 && isKnownQuestion(state, view))
  ) {
    return { scrollTo: null, state: seen };
  }
  if (isSelecting()) {
    const userScrolledUp = Math.abs(ahead) > PINNED_BOTTOM_THRESHOLD_PX;
    return { scrollTo: null, state: { ...seen, userScrolledUp } };
  }
  return { scrollTo: scrollTop + ahead, state: seen };
};

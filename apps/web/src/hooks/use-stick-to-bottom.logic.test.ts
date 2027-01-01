import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  attachFollowState,
  decideContentResize,
  followAfterHold,
  followAfterOwnScroll,
  followAfterRequest,
  followAfterScroll,
  followAfterWheel,
  followTarget,
  PINNED_BOTTOM_THRESHOLD_PX,
} from "@/hooks/use-stick-to-bottom.logic";
import type {
  ChatView,
  FollowState,
  WaitingQuestion,
} from "@/hooks/use-stick-to-bottom.logic";

const SMOOTH_SCROLL_STEP_PX = 120;

/**
 * A transcript viewport driven the way the hook drives the browser: scroll
 * offsets are clamped, every offset change dispatches a scroll event, a
 * content resize is followed by one observer frame, and user input cancels
 * a smooth scroll. `buttonVisible` is what the scroll
 * button shows.
 */
class TranscriptViewport {
  contentHeight: number;
  clientHeight: number;
  scrollTop = 0;
  question: WaitingQuestion | null = null;
  selecting = false;
  smoothScrollInFlight = false;
  private follow: FollowState;

  constructor(contentHeight: number, clientHeight: number) {
    this.contentHeight = contentHeight;
    this.clientHeight = clientHeight;
    this.follow = attachFollowState(this.scrollTop);
    this.frame();
  }

  get metrics(): ChatView {
    return {
      question: this.question,
      clientHeight: this.clientHeight,
      scrollHeight: Math.max(this.contentHeight, this.clientHeight),
      scrollTop: this.scrollTop,
    };
  }

  get maxScrollTop(): number {
    return this.metrics.scrollHeight - this.clientHeight;
  }

  get target(): number {
    return followTarget(this.metrics);
  }

  get isPaused(): boolean {
    return this.follow.userScrolledUp;
  }

  get buttonVisible(): boolean {
    return this.maxScrollTop > 0 && this.isPaused;
  }

  /** A card starts to wait on the reader, or none does any more. */
  ask(question: WaitingQuestion | null, deltaHeight = 0): void {
    this.question = question;
    this.resizeContent(deltaHeight);
  }

  /** Scrollbar drag, touch or keyboard: no wheel event. */
  drag(deltaY: number): void {
    this.smoothScrollInFlight = false;
    this.moveTo(this.scrollTop + deltaY);
  }

  wheel(deltaY: number): void {
    this.smoothScrollInFlight = false;
    this.follow = followAfterWheel(this.follow, deltaY, this.metrics);
    this.moveTo(this.scrollTop + deltaY);
  }

  /** Content grows or shrinks (streaming, an image, a fold); the browser
   *  clamps the offset, then the resize observer's frame runs. */
  resizeContent(deltaHeight: number): void {
    this.contentHeight = Math.max(0, this.contentHeight + deltaHeight);
    this.moveTo(this.scrollTop);
    this.frame();
  }

  resizeViewport(deltaHeight: number): void {
    this.clientHeight = Math.max(80, this.clientHeight + deltaHeight);
    this.moveTo(this.scrollTop);
  }

  pressScrollToBottom(): void {
    this.follow = followAfterRequest(this.follow, this.metrics);
    this.smoothScrollInFlight = this.scrollTop < this.target;
  }

  smoothScrollStep(): void {
    if (!this.smoothScrollInFlight) {
      return;
    }
    this.moveTo(Math.min(this.target, this.scrollTop + SMOOTH_SCROLL_STEP_PX));
    this.smoothScrollInFlight = this.scrollTop < this.target;
  }

  /** A link opens the transcript at `scrollTop`; the scroll's own event then
   *  finds the offset it already read. */
  hold(scrollTop: number): void {
    this.smoothScrollInFlight = false;
    this.scrollTop = Math.min(Math.max(0, scrollTop), this.maxScrollTop);
    this.follow = followAfterHold(this.follow, this.metrics);
    this.follow = followAfterScroll(
      this.follow,
      this.metrics,
      () => this.selecting,
    );
  }

  /** Content arrives, and no observer frame has reported it yet. */
  growUnreported(deltaHeight: number): void {
    this.contentHeight += deltaHeight;
  }

  /** The thread switches: the provider stays, a new viewport mounts. */
  remount(contentHeight: number, scrollTop: number): void {
    this.contentHeight = contentHeight;
    this.scrollTop = Math.min(scrollTop, this.maxScrollTop);
    this.smoothScrollInFlight = false;
    this.follow = attachFollowState(this.scrollTop);
  }

  private frame(): void {
    const decision = decideContentResize(
      this.follow,
      this.metrics,
      () => this.selecting,
    );
    this.follow = decision.state;
    if (decision.scrollTo === null) {
      return;
    }
    this.smoothScrollInFlight = false;
    this.scrollTop = decision.scrollTo;
    this.follow = followAfterOwnScroll(this.follow, this.metrics);
  }

  private moveTo(scrollTop: number): void {
    const clamped = Math.min(Math.max(0, scrollTop), this.maxScrollTop);
    if (clamped === this.scrollTop) {
      return;
    }
    this.scrollTop = clamped;
    this.follow = followAfterScroll(
      this.follow,
      this.metrics,
      () => this.selecting,
    );
  }
}

/** A long transcript already following its end. */
const followingTranscript = (): TranscriptViewport => {
  const viewport = new TranscriptViewport(4000, 600);
  expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
  return viewport;
};

describe("following the end of the transcript", () => {
  test("follows streamed content while the reader stays at the end", () => {
    const viewport = followingTranscript();

    viewport.resizeContent(300);
    viewport.resizeContent(45);

    expect(viewport.scrollTop).toBe(4345 - 600);
    expect(viewport.buttonVisible).toBe(false);
  });

  test("pauses the moment the reader scrolls up and keeps their place while content grows", () => {
    const viewport = followingTranscript();

    viewport.drag(-40);
    const readingAt = viewport.scrollTop;
    expect(viewport.buttonVisible).toBe(true);

    viewport.resizeContent(500);

    expect(viewport.scrollTop).toBe(readingAt);
    expect(viewport.buttonVisible).toBe(true);
  });

  test("an upward wheel pauses before its scroll event arrives", () => {
    const view = {
      clientHeight: 600,
      question: null,
      scrollHeight: 4000,
      scrollTop: 3400,
    };

    const state = followAfterWheel(attachFollowState(3400), -1, view);

    expect(state.userScrolledUp).toBe(true);
    expect(
      decideContentResize(state, { ...view, scrollHeight: 4200 }, () => false)
        .scrollTo,
    ).toBeNull();
  });

  test("an upward wheel over content that fits the viewport changes nothing", () => {
    const state = attachFollowState(0);

    expect(
      followAfterWheel(state, -120, {
        clientHeight: 600,
        question: null,
        scrollHeight: 600,
        scrollTop: 0,
      }),
    ).toEqual(state);
  });

  test("scrolling up while selecting text does not pause following", () => {
    const viewport = followingTranscript();
    viewport.selecting = true;
    viewport.drag(-200);
    expect(viewport.buttonVisible).toBe(false);

    viewport.selecting = false;
    viewport.resizeContent(100);
    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });

  test("selected text holds the view, and the button shows once the end is out of it", () => {
    const viewport = followingTranscript();
    viewport.selecting = true;
    viewport.resizeContent(PINNED_BOTTOM_THRESHOLD_PX);
    expect(viewport.buttonVisible).toBe(false);
    viewport.resizeContent(100);
    expect(viewport.scrollTop).toBe(4000 - 600);
    expect(viewport.buttonVisible).toBe(true);

    // The selection is gone; the reader still decides.
    viewport.selecting = false;
    viewport.resizeContent(100);
    expect(viewport.scrollTop).toBe(4000 - 600);

    viewport.drag(10_000);
    viewport.resizeContent(100);
    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });
});

describe("layout changes made by the app", () => {
  test("content above the view growing (an image loading) is followed, not read as a scroll", () => {
    const viewport = followingTranscript();

    viewport.resizeContent(800);

    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });

  test("content shrinking under a pinned view (a fold closing) keeps following", () => {
    const viewport = followingTranscript();

    // The browser clamps the offset upward, which arrives as a scroll-up.
    viewport.resizeContent(-700);
    expect(viewport.scrollTop).toBe(4000 - 700 - 600);
    viewport.resizeContent(250);

    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });

  test("a viewport that shrinks (the composer growing) keeps following", () => {
    const viewport = followingTranscript();

    viewport.resizeViewport(-150);
    viewport.resizeViewport(150);
    viewport.resizeContent(90);

    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });
});

describe("re-arming", () => {
  test("re-arms only once the reader's scroll lands at the bottom", () => {
    const viewport = followingTranscript();
    viewport.drag(-900);

    viewport.drag(900 - PINNED_BOTTOM_THRESHOLD_PX - 1);
    const shortOfBottom = viewport.scrollTop;
    viewport.resizeContent(200);
    expect(viewport.scrollTop).toBe(shortOfBottom);
    expect(viewport.buttonVisible).toBe(true);

    viewport.drag(viewport.maxScrollTop - viewport.scrollTop);
    viewport.resizeContent(200);
    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });

  test("a fast flick back to the bottom re-arms following", () => {
    const viewport = followingTranscript();
    viewport.drag(-2500);

    // One large event the browser clamps at the end.
    viewport.wheel(10_000);
    viewport.resizeContent(150);

    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });

  test("the button keeps itself hidden through its own smooth scroll and re-arms following", () => {
    const viewport = followingTranscript();
    viewport.drag(-1000);

    viewport.pressScrollToBottom();
    while (viewport.smoothScrollInFlight) {
      viewport.smoothScrollStep();
      expect(viewport.buttonVisible).toBe(false);
    }
    viewport.resizeContent(120);

    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });

  test.each(["drag", "wheel"] satisfies (keyof TranscriptViewport)[])(
    "a reader who interrupts the button's smooth scroll by %s sees the button again",
    (input) => {
      const viewport = followingTranscript();
      viewport.drag(-1500);
      viewport.pressScrollToBottom();
      viewport.smoothScrollStep();
      viewport.smoothScrollStep();
      const before = viewport.scrollTop;

      viewport[input](-300);
      expect(viewport.scrollTop).toBeLessThan(before);
      viewport.resizeContent(200);

      expect(viewport.scrollTop).toBe(before - 300);
      expect(viewport.buttonVisible).toBe(true);
    },
  );
});

describe("a place a link opened the transcript at", () => {
  test.each([1200, 4000 - 600])(
    "stays in view while content grows, from offset %d",
    (scrollTop) => {
      const viewport = followingTranscript();
      viewport.hold(scrollTop);
      // Following is paused, and the button resumes it.
      expect(viewport.buttonVisible).toBe(true);

      viewport.resizeContent(300);
      viewport.resizeContent(900);

      expect(viewport.scrollTop).toBe(scrollTop);
      expect(viewport.buttonVisible).toBe(true);
    },
  );

  test("gives way once the reader returns to the end", () => {
    const viewport = followingTranscript();
    viewport.hold(1200);

    viewport.drag(10_000);
    viewport.resizeContent(200);

    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });
});

describe("a new viewport after a thread switch", () => {
  test("starts pinned and measures scrolls from its own offset, not the previous one", () => {
    const viewport = followingTranscript();
    viewport.drag(-3000);
    expect(viewport.buttonVisible).toBe(true);

    viewport.remount(5000, 0);
    expect(viewport.buttonVisible).toBe(false);
    // A downward scroll on the new element must not compare against the
    // old element's larger offset and read as a scroll-up.
    viewport.drag(50);
    viewport.resizeContent(100);

    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });
});

describe("a question that waits, with cards below it", () => {
  /** A question of 300 px that a view which ends at `viewEnd` shows. */
  const asks = (id: string, viewEnd: number): WaitingQuestion => ({
    answersEnd: viewEnd - 24,
    id,
    start: viewEnd - 324,
    viewEnd,
  });
  const FIRST = asks("first", 3900);
  const AT_FIRST = 3900 - 600;
  /** 900 px of cards stand below the question. */
  const asked = () => {
    const viewport = followingTranscript();
    viewport.ask(FIRST, 800);
    return viewport;
  };

  test("its end is what a following reader is at, and no button shows", () => {
    const viewport = asked();
    expect(viewport.scrollTop).toBe(AT_FIRST);
    expect(viewport.buttonVisible).toBe(false);

    // The card itself gets higher.
    viewport.ask(asks("first", 3960), 60);
    expect(viewport.scrollTop).toBe(AT_FIRST + 60);
    expect(viewport.buttonVisible).toBe(false);
  });

  test.each([
    ["fits with the room below it", 500, 3900 - 600],
    ["fits without that room", 590, 3876 - 590],
    ["does not fit", 900, 3876 - 600],
  ])("the view of one that %s", (_what, height, expected) => {
    const viewport = followingTranscript();
    viewport.ask({ ...FIRST, start: FIRST.answersEnd - height }, 800);
    expect(viewport.scrollTop).toBe(expected);
  });

  test("a reader who went on below it stays there as things grow", () => {
    const viewport = asked();
    viewport.wheel(500);
    viewport.resizeContent(200);
    viewport.resizeContent(-100);
    viewport.ask(asks("first", 3960), 60);
    expect(viewport.scrollTop).toBe(AT_FIRST + 500);

    // Turning back towards it is no way up past it yet.
    viewport.wheel(-100);
    expect(viewport.buttonVisible).toBe(false);
    viewport.resizeContent(200);
    expect(viewport.scrollTop).toBe(AT_FIRST + 400);
  });

  test("the view moves up to it once, as it starts to wait", () => {
    const viewport = asked();
    viewport.drag(10_000);
    const below = viewport.scrollTop;
    // Its card is gone for a moment and comes back.
    viewport.ask(null);
    viewport.ask(FIRST);
    viewport.resizeContent(50);
    expect(viewport.scrollTop).toBe(below);

    viewport.ask(asks("second", 3800));
    expect(viewport.scrollTop).toBe(3800 - 600);
  });

  test("one that came while the reader was further up never moves them, nor once they are back at the end", () => {
    const viewport = followingTranscript();
    viewport.drag(-1000);
    const readingAt = viewport.scrollTop;
    viewport.ask(FIRST, 800);
    expect(viewport.scrollTop).toBe(readingAt);
    expect(viewport.buttonVisible).toBe(true);

    viewport.drag(10_000);
    expect(viewport.buttonVisible).toBe(false);
    const end = viewport.scrollTop;
    viewport.resizeContent(100);
    expect(viewport.scrollTop).toBe(end);
  });

  test("a reader who scrolls back down to it follows again", () => {
    const viewport = asked();
    viewport.drag(-500);
    expect(viewport.buttonVisible).toBe(true);
    viewport.drag(500);
    expect(viewport.buttonVisible).toBe(false);
  });

  test("the button goes to it", () => {
    const viewport = asked();
    viewport.drag(-500);
    viewport.pressScrollToBottom();
    while (viewport.smoothScrollInFlight) {
      viewport.smoothScrollStep();
      expect(viewport.buttonVisible).toBe(false);
    }
    expect(viewport.scrollTop).toBe(AT_FIRST);
  });

  test("once answered the next one is followed, then the end", () => {
    const viewport = asked();
    viewport.ask(asks("second", 4300));
    expect(viewport.scrollTop).toBe(4300 - 600);
    viewport.ask(null);
    expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
    expect(viewport.buttonVisible).toBe(false);
  });

  test("answered or withdrawn, it leaves a reader who scrolled up where they are", () => {
    const viewport = asked();
    viewport.drag(-500);
    viewport.ask(asks("second", 4300));
    viewport.ask(null, -60);
    viewport.resizeContent(300);
    expect(viewport.scrollTop).toBe(AT_FIRST - 500);
    expect(viewport.buttonVisible).toBe(true);
  });

  test("it comes while text is selected: the view holds and the button goes to it", () => {
    const viewport = followingTranscript();
    viewport.selecting = true;
    viewport.ask(asks("first", 4200), 800);
    expect(viewport.scrollTop).toBe(4000 - 600);
    expect(viewport.buttonVisible).toBe(true);

    viewport.pressScrollToBottom();
    while (viewport.smoothScrollInFlight) {
      viewport.smoothScrollStep();
    }
    expect(viewport.scrollTop).toBe(4200 - 600);
    expect(viewport.buttonVisible).toBe(false);
  });
});

type ViewportEvent =
  | { readonly kind: "drag" | "wheel"; readonly deltaY: number }
  | { readonly kind: "content" | "viewport"; readonly deltaHeight: number }
  | { readonly kind: "hold"; readonly scrollTop: number }
  | { readonly kind: "select"; readonly on: boolean }
  | { readonly kind: "press" | "step" };

const viewportEvent: fc.Arbitrary<ViewportEvent> = fc.oneof(
  fc.record({
    deltaY: fc.integer({ max: 1500, min: -1500 }),
    kind: fc.constantFrom("drag" as const, "wheel" as const),
  }),
  fc.record({
    deltaHeight: fc.integer({ max: 900, min: -600 }),
    kind: fc.constant("content" as const),
  }),
  fc.record({
    deltaHeight: fc.integer({ max: 200, min: -200 }),
    kind: fc.constant("viewport" as const),
  }),
  fc.record({
    kind: fc.constant("hold" as const),
    scrollTop: fc.integer({ max: 6000, min: 0 }),
  }),
  fc.record({ kind: fc.constant("select" as const), on: fc.boolean() }),
  fc.record({ kind: fc.constantFrom("press" as const, "step" as const) }),
);

describe("random reading sessions", () => {
  test("the button shows exactly while following is paused, and only a paused reader is left in place", async () => {
    await assertProperty(
      "the button shows exactly while following is paused, and only a paused reader is left in place",
      fc.property(
        fc.integer({ max: 6000, min: 0 }),
        fc.integer({ max: 900, min: 200 }),
        fc.array(viewportEvent, { maxLength: 60, size: "max" }),
        (contentHeight, clientHeight, events) => {
          const viewport = new TranscriptViewport(contentHeight, clientHeight);
          // Reference: the reader pauses following by scrolling up (not
          // while selecting) or wheeling up over scrollable content, and
          // resumes it by landing at the bottom or pressing the button. A
          // link that opens the transcript at a place pauses it too, and so
          // does selected text that holds the view while the end leaves it.
          let paused = false;
          const landedAtBottom = () =>
            viewport.maxScrollTop - viewport.scrollTop <=
            PINNED_BOTTOM_THRESHOLD_PX;

          for (const event of events) {
            const before = viewport.scrollTop;
            switch (event.kind) {
              case "drag":
              case "wheel": {
                const scrollable = viewport.maxScrollTop > 0;
                viewport[event.kind](event.deltaY);
                if (
                  (event.kind === "wheel" && event.deltaY < 0 && scrollable) ||
                  (viewport.scrollTop < before && !viewport.selecting)
                ) {
                  paused = true;
                }
                break;
              }
              case "hold":
                viewport.hold(event.scrollTop);
                paused = true;
                expect(viewport.isPaused).toBe(true);
                continue;
              case "content": {
                viewport.resizeContent(event.deltaHeight);
                const clampedTo = Math.min(before, viewport.maxScrollTop);
                if (paused || viewport.selecting) {
                  // Left in place, apart from the browser's clamp.
                  expect(viewport.scrollTop).toBe(clampedTo);
                  paused ||= !landedAtBottom();
                } else {
                  expect(viewport.scrollTop).toBe(viewport.maxScrollTop);
                }
                break;
              }
              case "viewport":
                viewport.resizeViewport(event.deltaHeight);
                break;
              case "select":
                viewport.selecting = event.on;
                break;
              case "press":
                if (viewport.buttonVisible) {
                  viewport.pressScrollToBottom();
                  paused = false;
                }
                break;
              case "step":
                viewport.smoothScrollStep();
                break;
              default:
                event satisfies never;
            }
            if (viewport.scrollTop !== before && landedAtBottom()) {
              paused = false;
            }
            expect(viewport.isPaused).toBe(paused);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

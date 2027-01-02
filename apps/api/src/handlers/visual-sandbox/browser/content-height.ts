import {
  VISUAL_FRAME_START_HEIGHT,
  VISUAL_SANDBOX_LIMITS,
} from "@stll/api-contract/visual-sandbox";

// Important in a layer, so it wins over a page's own important rule.
const POSITIONED_BODY =
  "@layer stella-measure{body{position:relative!important}}";

/** The sheet, or null in an engine that cannot adopt one (Safari 15). */
const createPositionedBody = (view: Window & typeof globalThis) => {
  if (!("adoptedStyleSheets" in view.document) || !("CSSStyleSheet" in view)) {
    return null;
  }
  try {
    const sheet = new view.CSSStyleSheet();
    sheet.replaceSync(POSITIONED_BODY);
    return sheet;
  } catch {
    // The interface can exist without its constructor.
    return null;
  }
};

/** How often one round may be stopped and started again. */
const MAX_STOPS = 3;

/**
 * Stops a view that is shorter in a taller frame and taller in a shorter one.
 * When going down brought the content back up before any frame fitted it, the
 * frame stays at the largest height of that round until the content asks for
 * another height there, or the frame's width changes. A frame that fits ends
 * the round, so content a person hides and shows keeps its frame following.
 */
const createFrameSettler = (view: Window) => {
  type Stop = { at: number; asked: number | undefined; width: number };
  let stop: Stop | undefined;
  let stops = 0;
  let last = 0;
  let largest = 0;
  let fell = false;
  let frameBeforeFall = 0;
  const isFrameAt = (height: number) =>
    Math.abs(view.innerHeight - height) <= 1;
  const follow = (height: number, isDown: boolean) => {
    stop = undefined;
    last = height;
    largest = height;
    fell = isDown;
    frameBeforeFall = view.innerHeight;
    return height;
  };
  return (height: number) => {
    if (isFrameAt(height)) {
      stops = 0;
      return follow(height, false);
    }
    if (stop !== undefined) {
      stop.at = Math.max(stop.at, height);
      if (stops > MAX_STOPS) {
        return stop.at;
      }
      if (stop.width !== view.innerWidth) {
        return follow(height, height < stop.at);
      }
      if (!isFrameAt(stop.at)) {
        return stop.at;
      }
      stop.asked ??= height;
      return stop.asked === height ? stop.at : follow(height, height < stop.at);
    }
    largest = Math.max(largest, height);
    // A frame its page keeps taller has not gone down: the content changed.
    if (height > last && fell && view.innerHeight < frameBeforeFall) {
      stops += 1;
      stop = { at: largest, asked: undefined, width: view.innerWidth };
      return stop.at;
    }
    if (!fell && height < last) {
      fell = true;
      frameBeforeFall = view.innerHeight;
    }
    last = height;
    return height;
  };
};

/**
 * Measures the height the view's content needs, so its frame follows it down
 * as well as up. The root's `scrollHeight` is never below the frame's own
 * height, and would keep a frame as tall as it ever was. It stays the measure
 * where a sheet cannot be adopted or the view has no body.
 *
 * Content positioned against the page counts only while the body is its
 * containing block. The body is that during the measurement alone, which ends
 * before anything is painted, so no view is laid out differently. A sheet does
 * it, not the style attribute, which a page may observe. Below the start
 * height a view keeps its frame: one sized by the frame would follow its own
 * shrinking.
 */
export const createVisualHeightMeter = (view: Window & typeof globalThis) => {
  const { document } = view;
  const positionedBody = createPositionedBody(view);
  const contentHeight = (body: HTMLElement, position: "own" | "measured") => {
    const root = document.documentElement.getBoundingClientRect();
    // From the page's top edge, so a body's own margin above is in it. A
    // margin that moves the body up does not move what the page positions.
    const top = body.getBoundingClientRect().top - root.top;
    const bodyTop = position === "own" ? top : Math.max(0, top);
    return Math.max(
      VISUAL_FRAME_START_HEIGHT,
      Math.round(root.height),
      Math.round(bodyTop + body.clientTop + body.scrollHeight),
    );
  };
  const measure = () => {
    // Not there while a script in the head asks.
    const body = document.querySelector("body");
    if (positionedBody === null || body === null) {
      return Math.max(1, Math.ceil(document.documentElement.scrollHeight));
    }
    if (view.getComputedStyle(body).position !== "static") {
      return contentHeight(body, "own");
    }
    const sheets = [...document.adoptedStyleSheets];
    document.adoptedStyleSheets = [...sheets, positionedBody];
    try {
      return contentHeight(body, "measured");
    } finally {
      document.adoptedStyleSheets = sheets;
    }
  };
  const settle = createFrameSettler(view);
  return () => settle(Math.min(VISUAL_SANDBOX_LIMITS.height, measure()));
};

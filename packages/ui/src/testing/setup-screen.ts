// What `conventions-ux` asks of a setup screen, measured on the rendered
// screen. One set of limits and one way to measure for every browser suite
// that shows setup: the desktop's windows, the web's steps and an add-in's
// pane. The screens mark what is measured themselves, through
// `@stll/ui/setup-screen` and `@stll/ui/setup-stage`.
//
// The browser side runs in the page; the e2e tsconfig is node-only.
/// <reference lib="dom" />
import type { Locator } from "@playwright/test";

import { clausesOf } from "../lib/clauses";

const LIMITS = {
  /** A title is read at a glance. */
  titleLines: 2,
  /** One line that says why; it may wrap once. */
  reasonLines: 2,
  /** One line that says what a choice means; it may wrap once. */
  choiceLines: 2,
  /** How much larger the title is than the text under it. */
  titleStep: 1.8,
  /** The least of the stage the picture spans; less reads as empty. */
  pictureShare: 0.2,
  /** The least of the screen the stage takes, beside the text or above it. */
  stageShare: 0.2,
} as const;

/**
 * Everything about a setup screen that breaks a rule every setup screen keeps,
 * each as a sentence: a title read at a glance, one line that says why, a
 * picture of the product on the glass, exactly one main action in view and
 * inside its row, one kind of row, choices of a title and one line, cards that
 * run from where the title starts to where the main action ends, nothing under
 * the row of actions, controls composed with their text, no text on see-
 * through glass, the steps first, a stage with nothing but its picture, no
 * line of text cut by the stage's edge, no words in the edge of their card,
 * and a title that breaks where its sentence does.
 * `screen` holds the text and the stage.
 */
export const findSetupFaults = async (screen: Locator): Promise<string[]> => [
  ...(await screen.evaluate(measureScreen, LIMITS)),
  ...(await screen.evaluate(findOddRows)),
  ...(await screen.evaluate(findCrowdedChoices, LIMITS)),
  ...(await screen.evaluate(findCardsOffTheEdge)),
  ...(await screen.evaluate(findWordsUnderActions)),
  ...(await findLooseParts(screen)),
  ...(await screen.evaluate(findSeeThroughText)),
  ...(await screen.evaluate(findMisplacedSteps)),
  ...(await screen.evaluate(findThingsOnTheStage)),
  ...(await screen.evaluate(findCutLines)),
  ...(await screen.evaluate(findWordsInTheEdge)),
  ...(await findBrokenClauses(screen.locator("h1"))),
];

/** Clauses of a title that take two lines although one would hold them,
 *  however the title is built. */
export const findBrokenClauses = async (title: Locator): Promise<string[]> =>
  await title.evaluate(
    (heading: Element, clauses: string[]) => {
      const { width: line } = heading.getBoundingClientRect();
      return clauses
        .filter((clause) => countLines(clause) !== 1 && widthOf(clause) <= line)
        .map((clause) => `"${clause}" breaks although it fits on a line`);

      function countLines(clause: string) {
        const texts = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
        for (let node = texts.nextNode(); node; node = texts.nextNode()) {
          const start = node.textContent?.indexOf(clause) ?? -1;
          if (start !== -1) {
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, start + clause.length);
            return new Set(
              [...range.getClientRects()].map(({ top }) => Math.round(top)),
            ).size;
          }
        }
        // Split between elements, so not set as one clause.
        return 0;
      }

      /** On a line of its own, in the title's type. */
      function widthOf(clause: string) {
        const probe = document.createElement("span");
        probe.textContent = clause;
        probe.style.cssText =
          "position: absolute; visibility: hidden; white-space: nowrap";
        heading.append(probe);
        const { width } = probe.getBoundingClientRect();
        probe.remove();
        return width;
      }
    },
    clausesOf((await title.textContent()) ?? ""),
  );

/**
 * Parts of a card that were put in it but not composed with it: a control
 * with nothing beside it on its line, and a value cut off by its own field.
 * A card is a rounded, bordered box that holds text and a control.
 */
export const findLooseParts = async (screen: Locator): Promise<string[]> =>
  await screen.evaluate((root) => {
    const isBox = (element: Element) => {
      const style = getComputedStyle(element);
      return (
        style.borderTopWidth !== "0px" && style.borderTopLeftRadius !== "0px"
      );
    };
    const cardOf = (control: Element) => {
      let element = control.parentElement;
      while (element && element !== root && !isBox(element)) {
        element = element.parentElement;
      }
      return element === root ? null : element;
    };
    const loose: string[] = [];
    for (const control of root.querySelectorAll("button, [role=combobox]")) {
      const card = cardOf(control);
      if (!card || control.closest("[data-slot=setup-stage]")) {
        continue;
      }
      const name =
        control.textContent.trim() ||
        (control.getAttribute("aria-label") ?? "");
      const { bottom, top } = control.getBoundingClientRect();
      const accompanied =
        isRowOfItsOwn(control) ||
        [...card.querySelectorAll("input, textarea")].some((field) => {
          const box = field.getBoundingClientRect();
          return box.top < bottom && box.bottom > top;
        }) ||
        hasTextBeside(card, control);
      if (!accompanied && bottom > 0) {
        loose.push(`"${name}" is alone on its line of a card`);
      }
      const cut = [control, ...control.querySelectorAll("*")].some(
        (part) =>
          part.scrollWidth > part.clientWidth + 1 &&
          getComputedStyle(part).textOverflow === "ellipsis",
      );
      if (cut) {
        loose.push(`"${name}" is cut off by its own field`);
      }
    }
    return loose;

    /** A row that is itself the control brings its own name and detail. */
    function isRowOfItsOwn(control: Element) {
      const texts = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      let count = 0;
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        count += node.textContent?.trim() ? 1 : 0;
      }
      return count > 1;
    }

    function hasTextBeside(card: Element, control: Element) {
      const { bottom, top } = control.getBoundingClientRect();
      const texts = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        if (control.contains(node) || !node.textContent?.trim()) {
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        if (
          [...range.getClientRects()].some(
            (line) => line.top < bottom && line.bottom > top,
          )
        ) {
          return true;
        }
      }
      return false;
    }
  });

/** Words of the picture that a piece drawn after them lies on, for a scene
 *  whose smaller pieces stand beside the text or over empty space. */
export const findCoveredWords = async (screen: Locator): Promise<string[]> =>
  await screen.evaluate((root) => {
    const title = root.querySelector("h1");
    if (!title) {
      return [];
    }
    // What only places the pieces has, like the title, no background, so it
    // does not count.
    const undrawn = getComputedStyle(title).backgroundColor;
    const piecesOf = (element: Element): Element[] =>
      getComputedStyle(element).backgroundColor === undrawn
        ? [...element.children].flatMap(piecesOf)
        : [element];
    const pieces = [...root.querySelectorAll("[data-setup-scene]")]
      .flatMap(piecesOf)
      .filter((piece) => piece.checkVisibility({ opacityProperty: true }));
    const covered: string[] = [];
    for (const [index, piece] of pieces.entries()) {
      const above = pieces
        .slice(index + 1)
        .map((element) => element.getBoundingClientRect());
      const texts = document.createTreeWalker(piece, NodeFilter.SHOW_TEXT);
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        const text = node.textContent?.trim();
        if (text && isUnder(node, above)) {
          covered.push(text);
        }
      }
    }
    return covered;

    function isUnder(words: Node, boxes: DOMRect[]) {
      const range = document.createRange();
      range.selectNodeContents(words);
      return [...range.getClientRects()].some((line) =>
        boxes.some(
          (box) =>
            Math.min(line.right, box.right) - Math.max(line.left, box.left) >
              1 &&
            Math.min(line.bottom, box.bottom) - Math.max(line.top, box.top) > 1,
        ),
      );
    }
  });

/** What someone cannot see of the field they type in, or of its label: it is
 *  scrolled away, behind the row of actions or below the screen. Measure it on
 *  the part of a phone's screen that its keyboard leaves. */
export const findHiddenField = async (screen: Locator): Promise<string[]> =>
  await screen.evaluate((root) => {
    const field = document.activeElement;
    if (
      !(
        field instanceof HTMLInputElement ||
        field instanceof HTMLTextAreaElement
      ) ||
      !root.contains(field)
    ) {
      return ["no field has the focus"];
    }
    const labels = [
      ...(field.labels ?? []),
      ...(field.getAttribute("aria-labelledby")?.split(/\s+/u) ?? []).flatMap(
        (id) => document.querySelector(`#${CSS.escape(id)}`) ?? [],
      ),
    ];
    const footer = root.querySelector("[data-slot=setup-footer]");
    return [field, ...labels].filter(isOutOfView).map((part) => {
      const name =
        part.textContent.trim() ||
        part.getAttribute("aria-label") ||
        part.tagName;
      return `"${name}" is out of view while someone types`;
    });

    function isOutOfView(part: Element) {
      const { bottom, top } = part.getBoundingClientRect();
      let end = window.innerHeight;
      let start = 0;
      if (footer && !footer.contains(part)) {
        end = Math.min(end, footer.getBoundingClientRect().top);
      }
      for (let frame = part.parentElement; frame; frame = frame.parentElement) {
        if (getComputedStyle(frame).overflowY !== "visible") {
          const box = frame.getBoundingClientRect();
          end = Math.min(end, box.bottom);
          start = Math.max(start, box.top);
        }
      }
      return top < start - 1 || bottom > end + 1;
    }
  });

/** Where the screen's main action ends, for a flow whose main action stays
 *  in one place from screen to screen. */
export const readMainActionPlace = async (screen: Locator): Promise<string> =>
  await screen
    .locator("[data-step-action=primary]")
    .evaluate((action: Element) => {
      const { bottom, left, right } = action.getBoundingClientRect();
      const end = getComputedStyle(action).direction === "rtl" ? left : right;
      return `${String(Math.round(end))},${String(Math.round(bottom))}`;
    });

function measureScreen(root: Element, limits: typeof LIMITS): string[] {
  const title = root.querySelector("h1");
  const reason = title?.nextElementSibling;
  const stage = root.querySelector("[data-slot=setup-stage]");
  if (!title || !reason || !stage) {
    return ["it lacks a title, the line under it or a stage"];
  }
  const faults: string[] = [];
  // The words alone: a box around them, such as a clause's, is no line.
  const textBoxes = (element: Element) => {
    const boxes: DOMRect[] = [];
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const box of range.getClientRects()) {
        boxes.push(box);
      }
    }
    return boxes;
  };
  const lines = (element: Element) =>
    new Set(textBoxes(element).map(({ bottom }) => Math.round(bottom))).size;
  // The box of one line of text grows with its font size alone.
  const size = (element: Element) => textBoxes(element).at(0)?.height ?? 0;
  if (lines(title) > limits.titleLines) {
    faults.push(`its title takes ${String(lines(title))} lines`);
  }
  if (lines(reason) > limits.reasonLines) {
    faults.push(`its reason takes ${String(lines(reason))} lines`);
  }
  if (size(title) / size(reason) < limits.titleStep) {
    faults.push("its title is barely larger than the line under it");
  }

  const field = stage.getBoundingClientRect();
  const stageShare =
    (field.width * field.height) / (window.innerWidth * window.innerHeight);
  if (stageShare < limits.stageShare) {
    faults.push(`its stage takes ${stageShare.toFixed(2)} of the screen`);
  }
  const scenes = stage.querySelectorAll("[data-setup-scene]").length;
  if (scenes !== 1) {
    faults.push(`its stage shows ${String(scenes)} pictures`);
  }
  // What only places the pieces has, like the title, no background, so it
  // does not count.
  const undrawn = getComputedStyle(title).backgroundColor;
  const pieces = (element: Element): Element[] =>
    getComputedStyle(element).backgroundColor === undrawn
      ? [...element.children].flatMap(pieces)
      : [element];
  const drawn = [...stage.querySelectorAll("[data-setup-scene]")].flatMap(
    pieces,
  );
  const picture = shareOfStage(drawn);
  if (picture < limits.pictureShare) {
    faults.push(`its picture takes ${picture.toFixed(2)} of the stage`);
  }

  const actions = [...root.querySelectorAll("[data-step-action=primary]")];
  if (actions.length !== 1) {
    faults.push(`it has ${String(actions.length)} main actions`);
  }
  for (const action of actions) {
    const { bottom, left, right, top } = action.getBoundingClientRect();
    if (top < 0 || Math.floor(bottom) > window.innerHeight) {
      faults.push("its main action is out of view");
    }
    const row = action
      .closest("[data-slot=setup-footer]")
      ?.getBoundingClientRect();
    if (row && (left < row.left - 1 || right > row.right + 1)) {
      faults.push("its main action runs past its row");
    }
  }
  return faults;

  /** The part of the stage from the picture's first edge to its last, with
   *  what hangs off a piece, such as an open menu, and without what runs off
   *  the stage. */
  function shareOfStage(elements: Element[]) {
    const boxes = elements
      .flatMap((element) => [element, ...element.querySelectorAll("*")])
      .map((element) => element.getBoundingClientRect())
      .filter(({ height, width }) => height > 0 && width > 0);
    const span = (start: "left" | "top", end: "bottom" | "right") => {
      let first = field[end];
      let last = field[start];
      for (const box of boxes) {
        first = Math.min(first, box[start]);
        last = Math.max(last, box[end]);
      }
      return Math.max(
        0,
        Math.min(last, field[end]) - Math.max(first, field[start]),
      );
    };
    return (
      (span("left", "right") * span("top", "bottom")) /
      (field.width * field.height)
    );
  }
}

/** Choices that say more than a title and one line, or that show controls for
 *  an answer nobody has chosen. */
function findCrowdedChoices(root: Element, limits: typeof LIMITS): string[] {
  return [...root.querySelectorAll("[data-slot=choice-card]")].flatMap(
    (card) => {
      const label = card.querySelector("label");
      const [title, ...rest] = label?.querySelectorAll("span > span") ?? [];
      const name = title?.textContent.trim() ?? "";
      const said = rest.filter(
        ({ parentElement, textContent }) =>
          textContent.trim() !== "" && parentElement === title?.parentElement,
      );
      const rows = new Set<number>();
      for (const line of said) {
        const words = document.createRange();
        words.selectNodeContents(line);
        for (const { bottom, height, width } of words.getClientRects()) {
          if (height > 0 && width > 0) {
            rows.add(Math.round(bottom));
          }
        }
      }
      const isChosen =
        label?.querySelector("input")?.matches(":checked") ?? false;
      const controls = [
        ...card.querySelectorAll("a, button, input, select, textarea"),
      ].filter((control) => !label?.contains(control));
      return [
        ...(said.length === 1
          ? []
          : [`the choice "${name}" says ${String(said.length)} things`]),
        ...(rows.size > limits.choiceLines
          ? [`the choice "${name}" takes ${String(rows.size)} lines`]
          : []),
        ...(isChosen || controls.length === 0
          ? []
          : [`the choice "${name}" shows its details before it is chosen`]),
      ];
    },
  );
}

/** Rows with an icon tile that are drawn in more than one way: another tile,
 *  another edge or another size of title. */
function findOddRows(root: Element): string[] {
  const isTile = (element: Element) => {
    const { height, width } = element.getBoundingClientRect();
    return (
      width >= 24 &&
      width <= 48 &&
      Math.abs(width - height) < 1 &&
      !element.textContent.trim() &&
      element.closest("button, kbd, label, svg, [data-slot=setup-stage]") ===
        null &&
      (element.matches("img") || element.querySelector("img, svg") !== null)
    );
  };
  const looks = new Set<string>();
  for (const tile of root.querySelectorAll("*")) {
    const beside = tile.nextElementSibling;
    if (
      !beside ||
      !isTile(tile) ||
      (tile.parentElement && isTile(tile.parentElement))
    ) {
      continue;
    }
    // The row's title is the first text beside its tile.
    const title = [...beside.querySelectorAll("*")].find(
      ({ children, textContent }) =>
        children.length === 0 && textContent.trim() !== "",
    );
    const size = title ? getComputedStyle(title).fontSize : "no text";
    const { left, width } = tile.getBoundingClientRect();
    const kind = tile.matches("img") ? "picture" : "tile";
    looks.add(
      `${kind} ${String(Math.round(width))} at ${String(Math.round(left))}, title ${size}`,
    );
  }
  return looks.size > 1
    ? [`its rows are drawn in different ways: ${[...looks].join("; ")}`]
    : [];
}

/** Cards whose edges are not the title's and the main action's. A card is a
 *  filled box with a solid border, outside the picture and the controls. */
function findCardsOffTheEdge(root: Element): string[] {
  const action = root.querySelector("[data-step-action=primary]");
  const title = root.querySelector("h1");
  if (!action || !title) {
    return [];
  }
  const { backgroundColor: undrawn, direction } = getComputedStyle(title);
  const edges = (element: Element) => {
    const { left, right } = element.getBoundingClientRect();
    return direction === "rtl"
      ? { end: left, start: right }
      : { end: right, start: left };
  };
  const cards = [...root.querySelectorAll("*")].filter((element) => {
    const style = getComputedStyle(element);
    return (
      style.borderLeftStyle === "solid" &&
      style.borderLeftWidth !== "0px" &&
      style.borderRightWidth !== "0px" &&
      style.backgroundColor !== undrawn &&
      element.getBoundingClientRect().width > 0 &&
      element.closest(
        "a, button, input, kbd, [data-slot=input-control], [data-slot=input-group], [data-slot=setup-stage]",
      ) === null
    );
  });
  const { start } = edges(title);
  const { end } = edges(action);
  return cards
    .filter(
      (card) => !cards.some((other) => other !== card && other.contains(card)),
    )
    .map(edges)
    .filter(
      (card) =>
        Math.abs(card.start - start) >= 1 || Math.abs(card.end - end) >= 1,
    )
    .map(
      (card) =>
        `a card runs from ${String(card.start)} to ${String(card.end)}, its column from ${String(start)} to ${String(end)}`,
    );
}

/** Words and controls outside the row of actions that stand in it all the
 *  same, such as a list too long for the screen. What a list has scrolled away is not seen,
 *  and neither is what a long step still has to scroll out from under the
 *  row. */
function findWordsUnderActions(root: Element): string[] {
  const rowTop = topOfRowOverScroll();
  const actions = [...root.querySelectorAll("[data-step-action]")].map(
    (action) => action.getBoundingClientRect(),
  );
  const under: string[] = [];
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const text = node.textContent?.trim();
    const parent = node.parentElement;
    if (
      !text ||
      !parent ||
      parent.closest(
        "[data-step-action], [data-slot=setup-footer], [data-slot=setup-stage]",
      )
    ) {
      continue;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    const seen = seenPartOf(range.getBoundingClientRect(), parent);
    if (
      actions.some(
        ({ bottom, top }) =>
          Math.min(seen.bottom, rowTop, bottom) - Math.max(seen.top, top) > 1,
      )
    ) {
      under.push(`"${text}" stands in the row of actions`);
    }
  }
  return [...under, ...controlsOverRow()];

  /** Controls of the step that are drawn over the row they scroll under. */
  function controlsOverRow() {
    const footer = root.querySelector("[data-slot=setup-footer]");
    if (!footer) {
      return [];
    }
    return [...root.querySelectorAll("a, button, input, textarea")].flatMap(
      (control) => {
        const { height, left, top, width } = control.getBoundingClientRect();
        const topmost = document
          .elementsFromPoint(left + width / 2, top + height / 2)
          .find((element) => element === control || footer.contains(element));
        const row = footer.getBoundingClientRect();
        const middle = top + height / 2;
        return !footer.contains(control) &&
          topmost === control &&
          middle > row.top &&
          middle < row.bottom
          ? [
              `"${control.getAttribute("aria-label") ?? control.textContent.trim()}" is drawn over the row of actions`,
            ]
          : [];
      },
    );
  }

  /** Where the row starts, if the step scrolls under it. */
  function topOfRowOverScroll() {
    const footer = root.querySelector("[data-slot=setup-footer]");
    if (!footer || getComputedStyle(footer).position !== "sticky") {
      return Infinity;
    }
    let frame = footer.parentElement;
    while (frame && getComputedStyle(frame).overflowY !== "auto") {
      frame = frame.parentElement;
    }
    return frame && frame.scrollHeight > frame.clientHeight
      ? footer.getBoundingClientRect().top
      : Infinity;
  }

  function seenPartOf(box: DOMRect, holder: Element) {
    let { bottom, top } = box;
    for (
      let element: Element | null = holder;
      element && element !== root;
      element = element.parentElement
    ) {
      if (getComputedStyle(element).overflowY !== "visible") {
        const window = element.getBoundingClientRect();
        bottom = Math.min(bottom, window.bottom);
        top = Math.max(top, window.top);
      }
    }
    return { bottom, top };
  }
}

/** Text on a see-through panel that has only the glass behind it. A panel of
 *  95% counts as solid; read from eight bits, it comes out just under. */
function findSeeThroughText(root: Element): string[] {
  const stage = root.querySelector("[data-slot=setup-stage]");
  if (!stage) {
    return [];
  }
  const probe = document.createElement("canvas").getContext("2d", {
    willReadFrequently: true,
  });
  const opacityOf = (element: Element) => {
    if (!probe) {
      return 0;
    }
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = getComputedStyle(element).backgroundColor;
    probe.fillRect(0, 0, 1, 1);
    return (probe.getImageData(0, 0, 1, 1).data[3] ?? 0) / 255;
  };
  const found: string[] = [];
  const texts = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const text = node.textContent?.trim();
    if (!text) {
      continue;
    }
    let seeThrough = false;
    let solid = false;
    let element = node.parentElement;
    while (element && element !== stage && !solid) {
      const opacity = opacityOf(element);
      solid = opacity > 0.94;
      seeThrough ||= opacity > 0 && !solid;
      element = element.parentElement;
    }
    if (seeThrough && !solid) {
      found.push(`"${text}" stands on see-through glass`);
    }
  }
  return found;
}

/** Steps that are not the first thing on the screen: something stands above
 *  them, a screen reader hears something before them, a step's name does not
 *  fit on its line, or a row as narrow as a phone's names more than the open
 *  step. A screen of its own, such as a sign-in, has none. */
function findMisplacedSteps(root: Element): string[] {
  const steps = root.querySelector("[data-slot=step-progress]");
  const title = root.querySelector("h1");
  const stage = root.querySelector("[data-slot=setup-stage]");
  if (!steps || !title || !stage) {
    return [];
  }
  const faults: string[] = [];
  const place = steps.getBoundingClientRect();
  const picture = stage.getBoundingClientRect();
  const isAbove = ({ bottom, left, right }: DOMRect) =>
    bottom <= place.top && right > place.left && left < place.right;
  if (isAbove(picture)) {
    faults.push("its picture stands above the steps");
  }
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const text = node.textContent?.trim();
    if (!text || steps.contains(node) || stage.contains(node)) {
      continue;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    if (box.height > 0 && isAbove(box)) {
      faults.push(`"${text}" stands above the steps`);
    }
  }
  const follows = (first: Element, second: Element) =>
    first.compareDocumentPosition(second) === Node.DOCUMENT_POSITION_FOLLOWING;
  const isStacked = picture.top >= place.bottom;
  const order = isStacked ? [steps, stage, title] : [steps, title];
  for (const [index, element] of order.entries()) {
    const next = order[index + 1];
    if (next && !follows(element, next)) {
      faults.push("a screen reader hears it in another order than it stands");
    }
  }
  const row = new Set<number>();
  for (const step of steps.children) {
    row.add(Math.round(step.getBoundingClientRect().top));
    // Its name alone: the boxes around it end a pixel apart from it.
    const lines = new Set<number>();
    const names = document.createTreeWalker(step, NodeFilter.SHOW_TEXT);
    for (let name = names.nextNode(); name; name = names.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(name);
      for (const { bottom, height, width } of range.getClientRects()) {
        if (height > 0 && width > 0) {
          lines.add(Math.round(bottom));
        }
      }
    }
    if (lines.size > 1) {
      faults.push(`the step "${step.textContent.trim()}" takes two lines`);
    }
  }
  if (row.size > 1) {
    faults.push("its steps take more than one row");
  }
  // The row's own breakpoint, `@sm`; a name only read aloud is a pixel wide.
  const named = [...steps.children].filter(
    (step) =>
      (step
        .querySelector("[data-slot=step-progress-name]")
        ?.getBoundingClientRect().width ?? Infinity) > 1,
  );
  if (
    place.width < 384 &&
    !named.every((step) => step.matches("[aria-current=step]"))
  ) {
    faults.push("its steps name more than the open one");
  }
  if (place.left < 0 || place.right > window.innerWidth) {
    faults.push("its steps run off the screen");
  }
  return faults;
}

/** Text and controls of the page that lie on the stage without being part of
 *  its picture, wherever in the page they are written. What a long step has
 *  scrolled away is not seen, so it lies nowhere. */
function findThingsOnTheStage(root: Element): string[] {
  const stage = root.querySelector("[data-slot=setup-stage]");
  if (!stage) {
    return [];
  }
  const field = stage.getBoundingClientRect();
  const { bottom, top } = seenHeightOf(stage);
  const isOnStage = (box: DOMRect) =>
    Math.min(box.right, field.right) - Math.max(box.left, field.left) > 1 &&
    Math.min(box.bottom, bottom) - Math.max(box.top, top) > 1;
  const found = new Set<string>();
  const isSeen = (element: Element) =>
    !stage.contains(element) &&
    element.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    });
  for (const control of document.body.querySelectorAll(
    "a, button, input, textarea, img, svg, [role=button]",
  )) {
    if (isSeen(control) && isOnStage(control.getBoundingClientRect())) {
      const name =
        control.getAttribute("aria-label") ?? control.textContent.trim();
      found.add(`"${name || control.tagName}" lies on the picture's stage`);
    }
  }
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const text = node.textContent?.trim();
    const parent = node.parentElement;
    if (!text || !parent || !isSeen(parent)) {
      continue;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    if ([...range.getClientRects()].some(isOnStage)) {
      found.add(`"${text}" lies on the picture's stage`);
    }
  }
  return [...found];

  /** Without what the step has scrolled away. */
  function seenHeightOf(picture: Element) {
    let { bottom: end, top: start } = picture.getBoundingClientRect();
    // What it is placed on does not scroll it.
    const isPlaced =
      picture instanceof HTMLElement &&
      getComputedStyle(picture).position === "absolute";
    for (
      let frame = isPlaced ? picture.offsetParent : picture.parentElement;
      frame;
      frame = frame.parentElement
    ) {
      if (getComputedStyle(frame).overflowY !== "visible") {
        const window = frame.getBoundingClientRect();
        end = Math.min(end, window.bottom);
        start = Math.max(start, window.top);
      }
    }
    return { bottom: end, top: start };
  }
}

/** Lines of the picture that the stage's edge cuts through. Where the stage
 *  fades into the page, a line may end in the fade, and beside the text the
 *  subject may run off the side. */
function findCutLines(root: Element): string[] {
  const stage = root.querySelector("[data-slot=setup-stage]");
  if (!stage) {
    return [];
  }
  const field = stage.getBoundingClientRect();
  const fade = stage
    .querySelector("[data-slot=setup-stage-fade]")
    ?.getBoundingClientRect();
  const fadeTop = fade && fade.height > 0 ? fade.top : field.bottom;
  const crosses = (from: number, to: number, edge: number) =>
    from < edge - 1 && to > edge + 1;
  const isBesideTheText = field.width < root.getBoundingClientRect().width - 1;
  const sides = isBesideTheText ? [] : [field.left, field.right];
  const cut = new Set<string>();
  const texts = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const text = node.textContent?.trim();
    const parent = node.parentElement;
    if (!text || !parent?.checkVisibility({ opacityProperty: true })) {
      continue;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const line of range.getClientRects()) {
      const seen = seenPartOf(line, parent);
      if (seen.right <= seen.left || seen.bottom <= seen.top) {
        continue;
      }
      if (
        sides.some((side) => crosses(seen.left, seen.right, side)) ||
        crosses(seen.top, seen.bottom, field.top) ||
        (crosses(seen.top, seen.bottom, field.bottom) && seen.top < fadeTop)
      ) {
        cut.add(`"${text}" is cut by the edge of its stage`);
      }
    }
  }
  return [...cut];

  /** Without what a piece inside the stage has already cut off. */
  function seenPartOf(box: DOMRect, holder: Element) {
    let { bottom, left, right, top } = box;
    for (
      let element: Element | null = holder;
      element && element !== stage;
      element = element.parentElement
    ) {
      if (getComputedStyle(element).overflowX !== "visible") {
        const window = element.getBoundingClientRect();
        bottom = Math.min(bottom, window.bottom);
        left = Math.max(left, window.left);
        right = Math.min(right, window.right);
        top = Math.max(top, window.top);
      }
    }
    return { bottom, left, right, top };
  }
}

/** Words of the picture that run into the space their card keeps clear at its
 *  sides. Words shortened to fit end before it. */
function findWordsInTheEdge(root: Element): string[] {
  const found: string[] = [];
  for (const scene of root.querySelectorAll("[data-setup-scene]")) {
    const texts = document.createTreeWalker(scene, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const text = node.textContent?.trim();
      if (
        text &&
        node.parentElement?.checkVisibility() &&
        runsIntoTheEdge(node, scene)
      ) {
        found.push(`"${text}" runs into the edge of its card`);
      }
    }
  }
  return found;

  function runsIntoTheEdge(words: Node, scene: Element) {
    const range = document.createRange();
    range.selectNodeContents(words);
    let { left: first, right: last } = range.getBoundingClientRect();
    for (
      let element = words.parentElement;
      element && element !== scene;
      element = element.parentElement
    ) {
      const { display, position, textOverflow } = getComputedStyle(element);
      const { left, right, width } = element.getBoundingClientRect();
      // The picture is drawn larger than it is laid out where there is room.
      const scale = element.offsetWidth === 0 ? 1 : width / element.offsetWidth;
      if (textOverflow === "ellipsis") {
        // Shortened words end with the field that shortens them.
        first = Math.max(first, left);
        last = Math.min(last, right);
      } else if (
        display !== "inline" &&
        (first < left + paddingOf(element, "padding-left") * scale - 1 ||
          last > right - paddingOf(element, "padding-right") * scale + 1)
      ) {
        return true;
      }
      // Placed by hand, so what is around it keeps nothing clear for it.
      if (position === "absolute") {
        return false;
      }
    }
    return false;
  }

  function paddingOf(element: Element, side: "padding-left" | "padding-right") {
    const padding = element.computedStyleMap().get(side);
    return padding instanceof CSSUnitValue ? padding.value : 0;
  }
}

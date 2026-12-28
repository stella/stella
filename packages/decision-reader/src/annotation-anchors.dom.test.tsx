import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, expect, test } from "bun:test";

import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { AnnotationAnchorSource } from "./annotation-anchors";

// The DOM exists before React and the menu load, so their layout effects run.
GlobalRegistrator.register();
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const {
  AnswerActivationProvider,
  annotationTextAnchors,
  renderLinkAnnotations,
  withLinkAnswers,
} = await import("./annotation-anchors");

afterAll(async () => {
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await unregisterDomEnvironment();
});

const TEXT = "selected words";
const NORMAL = {
  blockAnchorId: "p-1",
  color: "yellow",
  endOffset: TEXT.length,
  id: "original-highlight",
  kind: "highlight",
  quote: TEXT,
  startOffset: 0,
  style: "highlight",
} as const satisfies AnnotationAnchorSource;
const FIRST = {
  ...NORMAL,
  activationLabel: "Expand answer",
  activationTitle: "Is the appeal admissible?",
  color: "sky",
  id: "answer-one",
  style: "underline",
} as const satisfies AnnotationAnchorSource;
const SECOND = {
  ...FIRST,
  activationTitle: "Which court decides costs?",
  id: "answer-two",
} as const satisfies AnnotationAnchorSource;

/** Renders `view` under a reader that opens answers into `activations`. */
const mount = async (view: ReactNode) => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const activations: string[] = [];
  await act(async () => {
    root.render(
      <AnswerActivationProvider
        activate={(id) => {
          activations.push(id);
        }}
      >
        {view}
      </AnswerActivationProvider>,
    );
  });
  return {
    activations,
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
};

const press = async (element: HTMLElement) => {
  await act(async () => {
    element.focus();
    // A native button presses itself on Enter and Space.
    element.click();
  });
};

const renderRuns = (annotations: readonly AnnotationAnchorSource[]) =>
  annotationTextAnchors(annotations, TEXT).map((anchor) => (
    <span key={anchor.key}>
      {anchor.render(TEXT.slice(anchor.start, anchor.end), {
        isRangeStart: true,
      })}
    </span>
  ));

test("one answer on the words is one button that opens it", async () => {
  const view = await mount(renderRuns([NORMAL, FIRST]));
  try {
    const buttons = view.container.querySelectorAll("button");
    expect(buttons.length).toBe(1);
    const [button] = buttons;
    if (button === undefined) {
      panic("Missing answer button");
    }
    expect(button.getAttribute("aria-label")).toBe("Expand answer");
    expect(button.hasAttribute("aria-haspopup")).toBe(false);
    // The marks stay marks: the run around them is the one control.
    expect(
      view.container.querySelectorAll("[role=button], [tabindex]").length,
    ).toBe(0);
    await press(button);
    expect(view.activations).toEqual(["answer-one"]);
    expect(view.container.textContent).toBe(TEXT);
  } finally {
    await view.unmount();
  }
});

test("two answers on the same words are both reachable from one button, each named apart", async () => {
  const view = await mount(renderRuns([NORMAL, FIRST, SECOND]));
  try {
    const buttons = view.container.querySelectorAll("button");
    expect(buttons.length).toBe(1);
    const [button] = buttons;
    if (button === undefined) {
      panic("Missing answer button");
    }
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    // No control inside another.
    expect(button.querySelector("button, a, [role=button]")).toBeNull();
    for (const [title, id] of [
      [SECOND.activationTitle, "answer-two"],
      [FIRST.activationTitle, "answer-one"],
    ] as const) {
      await press(button);
      const item =
        [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
          (candidate) => candidate.textContent === title,
        ) ?? panic(`Missing the menu item for ${title}`);
      expect(document.querySelectorAll("[role=menuitem]").length).toBe(2);
      await act(async () => {
        item.click();
      });
      expect(view.activations.at(-1)).toBe(id);
    }
    expect(view.activations).toEqual(["answer-two", "answer-one"]);
  } finally {
    await view.unmount();
  }
});

test("an answer on a link's words has its own button beside the link", async () => {
  const view = await mount(
    withLinkAnswers(
      [FIRST],
      <a href="/decisions/1">
        {renderLinkAnnotations({ annotations: [FIRST], children: TEXT })}
      </a>,
    ),
  );
  try {
    const link = view.container.querySelector("a") ?? panic("Missing link");
    // The link holds only the marked words.
    expect(link.querySelector("button, [role=button], [tabindex]")).toBeNull();
    const button =
      view.container.querySelector("button") ?? panic("Missing answer button");
    expect(link.contains(button)).toBe(false);
    expect(button.getAttribute("aria-label")).toBe("Expand answer");
    await press(button);
    expect(view.activations).toEqual(["answer-one"]);
  } finally {
    await view.unmount();
  }
});

test("a reader that opens no answers draws them as marks", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<>{renderRuns([NORMAL, FIRST, SECOND])}</>);
    });
    expect(container.querySelectorAll("button").length).toBe(0);
    const comment = annotationTextAnchors(
      [
        {
          ...NORMAL,
          id: "original-comment",
          kind: "comment",
          color: null,
          style: null,
        },
      ],
      TEXT,
    );
    await act(async () => {
      root.render(
        <>
          {comment.map((anchor) => (
            <span key={anchor.key}>
              {anchor.render(TEXT, { isRangeStart: true })}
            </span>
          ))}
        </>,
      );
    });
    const mark =
      container.querySelector('[data-annotation-id="original-comment"]') ??
      panic("Missing original comment");
    expect(mark.classList.contains("decoration-dotted")).toBe(true);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

test("answer menu falls back to the stored quote without rewriting U+FFFC", async () => {
  const quote = `selected ${OBJECT_SIGN} words`;
  const a1: AnnotationAnchorSource = {
    blockAnchorId: "p-1",
    color: "sky",
    endOffset: quote.length,
    id: "answer-sign-1",
    kind: "highlight",
    quote,
    startOffset: 0,
    style: "underline",
    activationLabel: "Expand answer",
  };
  const a2: AnnotationAnchorSource = {
    ...a1,
    id: "answer-sign-2",
  };
  const anchors = annotationTextAnchors([a1, a2], quote);
  const { container, unmount } = await mount(
    <>
      {anchors.map((anchor) => (
        <span key={anchor.key}>
          {anchor.render(quote, { isRangeStart: true })}
        </span>
      ))}
    </>,
  );
  try {
    const button = container.querySelector("button") ?? panic("Missing button");
    await press(button);
    const items = [...document.querySelectorAll('[role="menuitem"]')].map(
      (node) => node.textContent,
    );
    expect(items).toEqual([quote, quote]);
  } finally {
    await unmount();
  }
});

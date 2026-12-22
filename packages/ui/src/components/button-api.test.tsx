import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { Button, ButtonTextRun } from "./button";

const classesOf = (markup: string): string[] =>
  /class="(?<cls>[^"]*)"/u.exec(markup)?.groups?.["cls"]?.split(" ") ?? [];

describe("Button selected", () => {
  test("marks the current choice without touching its ARIA state", () => {
    const markup = renderToStaticMarkup(
      <Button aria-pressed selected variant="muted">
        Open
      </Button>,
    );

    expect(markup).toContain('data-pressed=""');
    expect(markup).toContain('aria-pressed="true"');
  });

  test("an unselected button carries no pressed marker", () => {
    const markup = renderToStaticMarkup(
      <Button selected={false} variant="muted">
        Closed
      </Button>,
    );

    // The classes name the state; the attribute that turns it on is absent.
    expect(markup).not.toContain('data-pressed=""');
  });

  test.each([
    "ghost",
    "muted",
    "muted-destructive",
    "outline",
    "secondary",
  ] as const)(
    "the %s variant's selected treatment differs from its hover",
    (variant) => {
      const classes = classesOf(
        renderToStaticMarkup(<Button variant={variant}>Option</Button>),
      );
      const selected = classes.filter((cls) => cls.startsWith("data-pressed:"));
      const hover = classes
        .filter((cls) => cls.startsWith("[:hover:not([data-pressed])]:"))
        .map((cls) => cls.replace("[:hover:not([data-pressed])]:", ""));

      expect(selected.length).toBeGreaterThan(0);
      expect(hover.length).toBeGreaterThan(0);
      // Hover never paints a selected button, and selected is not hover's
      // fill alone: it adds an edge or a different surface.
      expect(
        selected
          .map((cls) => cls.replace("data-pressed:", ""))
          .some((cls) => !hover.includes(cls)),
      ).toBe(true);
      expect(
        classes.some((cls) => cls.includes("[:hover,[data-pressed]]")),
      ).toBe(false);
    },
  );
});

describe("Button size inline", () => {
  test("draws no box and takes the type of its line", () => {
    const classes = classesOf(
      renderToStaticMarkup(
        <Button size="inline" variant="link">
          show more
        </Button>,
      ),
    );

    expect(classes).toContain("p-0");
    expect(classes).toContain("h-auto");
    expect(classes).toContain("text-[length:inherit]");
    expect(classes).not.toContain("h-9");
    expect(classes.some((cls) => cls.includes("active:scale"))).toBe(false);
  });

  test("sits in the line with copyable text and wraps inside its own box", () => {
    const classes = classesOf(
      renderToStaticMarkup(
        <Button size="inline" tooltip="Open the cited provision" variant="link">
          § 2 odst. 1
        </Button>,
      ),
    );

    expect(classes).toContain("inline");
    expect(classes).not.toContain("inline-flex");
    expect(classes).toContain("select-text");
    expect(classes).not.toContain("select-none");
    expect(classes).toContain("whitespace-normal");
    expect(classes).not.toContain("whitespace-nowrap");
    expect(classes).toContain("focus-visible:ring-2");
  });

  test("keeps its tooltip", () => {
    const markup = renderToStaticMarkup(
      <Button size="inline" tooltip="Open the cited provision" variant="link">
        § 2
      </Button>,
    );

    expect(markup).toContain("data-base-ui-tooltip-trigger");
  });

  test("a quiet inline button paints no hover fill", () => {
    const classes = classesOf(
      renderToStaticMarkup(
        <Button size="inline" variant="muted">
          edit
        </Button>,
      ),
    );

    expect(classes).toContain("[:hover:not([data-pressed])]:bg-transparent");
    expect(classes).not.toContain("[:hover:not([data-pressed])]:bg-accent");
  });
});

describe("Button variant plain", () => {
  test("is a box-less target laid out like a native button", () => {
    const classes = classesOf(
      renderToStaticMarkup(
        <Button className="w-full" variant="plain">
          <span>Card</span>
        </Button>,
      ),
    );

    expect(classes).toContain("inline-block");
    expect(classes).toContain("text-start");
    expect(classes).toContain("focus-visible:ring-2");
    expect(classes).toContain("rounded-lg");
    expect(classes).toContain("w-full");
    expect(classes).not.toContain("border");
    expect(classes).not.toContain("h-9");
    expect(classes.some((cls) => cls.includes("active:scale"))).toBe(false);
    expect(classes).not.toContain("disabled:opacity-64");
  });

  test("keeps the button's disabled disposition and tooltip", () => {
    const markup = renderToStaticMarkup(
      <Button disabled tooltip="Archived" variant="plain">
        Card
      </Button>,
    );

    expect(markup).toContain('aria-disabled="true"');
    expect(markup).toContain("data-base-ui-tooltip-trigger");
  });

  test("paints a selected treatment that only the pressed marker turns on", () => {
    const selected = renderToStaticMarkup(
      <Button selected variant="plain">
        Card
      </Button>,
    );
    const unselected = renderToStaticMarkup(
      <Button variant="plain">Card</Button>,
    );

    expect(classesOf(selected)).toEqual(
      expect.arrayContaining([
        "data-pressed:outline-2",
        "data-pressed:outline-solid",
      ]),
    );
    expect(selected).toContain('data-pressed=""');
    expect(unselected).not.toContain('data-pressed=""');
  });
});

describe("ButtonTextRun", () => {
  test("a native label holds the button it labels, then the text", () => {
    const markup = renderToStaticMarkup(
      <p>
        Viz{" "}
        <ButtonTextRun onClick={() => undefined}>
          rozsudek Nejvyššího soudu ze dne 30. 11. 2016, sp. zn. 29 Cdo
          4632/2015
        </ButtonTextRun>
        .
      </p>,
    );
    const inner = /<label[^>]*>(?<inner>.*)<\/label>/u.exec(markup)?.groups?.[
      "inner"
    ];

    expect(inner).toMatch(
      /^<button[^>]*type="button"[^>]*><\/button>rozsudek/u,
    );
    expect(markup).toContain("select-text");
    expect(markup).not.toContain("data-trigger-disabled");
    expect(markup).not.toContain("role=");
  });

  test("a run looks like a link unless a text mark it holds draws the line", () => {
    const labelClasses = (markup: string) =>
      /<label class="(?<classes>[^"]*)"/u.exec(markup)?.groups?.["classes"] ??
      "";
    const link = labelClasses(
      renderToStaticMarkup(
        <ButtonTextRun onClick={() => undefined}>the agreement</ButtonTextRun>,
      ),
    );
    const marked = labelClasses(
      renderToStaticMarkup(
        <ButtonTextRun onClick={() => undefined} variant="plain">
          the agreement
        </ButtonTextRun>,
      ),
    );

    expect(link.split(" ")).toContain("underline");
    expect(marked.split(" ")).not.toContain("underline");
    expect(marked.split(" ")).toContain("select-text");
  });
});

describe("Button focusRing", () => {
  test("draws the ring inside the box when asked", () => {
    const inside = classesOf(
      renderToStaticMarkup(
        <Button focusRing="inside" variant="plain">
          Thumb
        </Button>,
      ),
    );
    const outside = classesOf(
      renderToStaticMarkup(<Button variant="plain">Thumb</Button>),
    );

    // An outline paints above the box's content; a ring (a shadow) below
    // it, where an image filling the box would cover it.
    expect(inside).toContain("focus-visible:outline-2");
    expect(inside).toContain("focus-visible:-outline-offset-2");
    expect(inside).toContain("focus-visible:outline-ring");
    expect(inside).not.toContain("focus-visible:ring-2");
    expect(inside).not.toContain("focus-visible:ring-offset-1");
    expect(outside).toContain("focus-visible:ring-2");
    expect(outside).toContain("focus-visible:ring-offset-1");
    expect(outside).not.toContain("focus-visible:outline-2");
  });

  test("draws no ring when its container shows the focus", () => {
    const classes = classesOf(
      renderToStaticMarkup(
        <Button focusRing="container" variant="plain">
          Thumb
        </Button>,
      ),
    );

    expect(classes).toContain("outline-none");
    expect(classes).toContain("focus-visible:ring-0");
    expect(classes).not.toContain("focus-visible:ring-2");
    expect(classes).not.toContain("focus-visible:outline-2");
  });

  test("a selected plain button is marked pressed and draws its ring", () => {
    const markup = renderToStaticMarkup(
      <Button selected variant="plain">
        Thumb
      </Button>,
    );

    expect(markup).toContain('data-pressed=""');
    expect(classesOf(markup)).toContain("data-pressed:outline-2");
    expect(
      renderToStaticMarkup(<Button variant="plain">Thumb</Button>),
    ).not.toContain('data-pressed=""');
  });
});

describe("Button consolidated additions", () => {
  test("an inline action without a variant is an underlined link", () => {
    const classes = classesOf(
      renderToStaticMarkup(<Button size="inline">retry</Button>),
    );

    expect(classes).toContain("underline");
    expect(classes).not.toContain("bg-primary");
  });

  test("a plain button's ring follows its shape", () => {
    const box = classesOf(
      renderToStaticMarkup(<Button variant="plain">Card</Button>),
    );
    const round = classesOf(
      renderToStaticMarkup(
        <Button shape="round" variant="plain">
          Avatar
        </Button>,
      ),
    );

    expect(box).toContain("rounded-lg");
    expect(round).toContain("rounded-full");
    expect(round).not.toContain("rounded-lg");
  });

  test("icon-2xs is an icon size, named by its tooltip", () => {
    const markup = renderToStaticMarkup(
      <Button
        aria-label="Delete note"
        size="icon-2xs"
        variant="muted-destructive"
      >
        <span />
      </Button>,
    );

    expect(markup).toContain("size-5");
    expect(markup).toContain("data-base-ui-tooltip-trigger");
    expect(markup).toContain("text-muted-foreground");
  });
});

describe("Button plain positioning", () => {
  test("is the containing block for anything it overlays", () => {
    const classes = classesOf(
      renderToStaticMarkup(<Button variant="plain">Card</Button>),
    );

    expect(classes).toContain("relative");
  });
});

describe("Button loading keeps its width", () => {
  test("without an icon the label stays, transparent, under a centred loader", () => {
    const markup = renderToStaticMarkup(<Button loading>Save draft</Button>);

    expect(markup).toContain('data-slot="button-loading-label"');
    expect(markup).toMatch(/data-slot="button-label"[^>]*>Save draft</u);
    // The label itself is transparent; the loader's `starting:opacity-0`
    // must not stand in for it.
    const label = /<span[^>]*data-slot="button-loading-label"[^>]*>/u.exec(
      markup,
    )?.[0];
    expect(label).toMatch(/class="(?:[^"]* )?opacity-0(?: [^"]*)?"/u);
    expect(markup).toContain("absolute inset-0 m-auto");
    expect(markup).toContain('aria-busy="true"');
  });

  test("with an icon the loader takes the icon's place", () => {
    const markup = renderToStaticMarkup(
      <Button icon={<svg data-testid="icon" />} loading>
        Retry
      </Button>,
    );

    expect(markup).not.toContain("button-loading-label");
    expect(markup).not.toContain('data-testid="icon"');
    expect(markup).not.toContain("absolute inset-0 m-auto");
  });

  test("an icon that draws nothing is no icon: the label keeps its place", () => {
    for (const icon of ["", true, []]) {
      const markup = renderToStaticMarkup(
        <Button icon={icon} loading>
          Save draft
        </Button>,
      );

      expect(markup).toMatch(/data-slot="button-label"[^>]*>Save draft</u);
      expect(markup).toContain("absolute inset-0 m-auto");
    }
  });

  test("an idle button renders its content directly", () => {
    const markup = renderToStaticMarkup(<Button>Save draft</Button>);

    expect(markup).not.toContain("button-loading-label");
    expect(markup).not.toContain("button-loader");
  });
});

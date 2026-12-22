import { describe, expect, test } from "bun:test";

import { cva as createVariants, type VariantProps } from "./variants";

describe("cva (class-variance-authority compatibility)", () => {
  test("without config returns base plus class or className", () => {
    const bare = createVariants("base-class");
    expect(bare()).toBe("base-class");
    expect(bare({ class: "extra" })).toBe("base-class extra");
    expect(bare({ className: "extra-name" })).toBe("base-class extra-name");
    expect(createVariants()({ className: "only" })).toBe("only");
  });

  test("variants without defaults", () => {
    const button = createVariants("btn", {
      variants: {
        intent: {
          primary: "btn-primary",
          secondary: "btn-secondary",
        },
        size: {
          sm: "btn-sm",
          lg: "btn-lg",
        },
      },
    });

    expect(button()).toBe("btn");
    expect(button({ intent: "primary" })).toBe("btn btn-primary");
    expect(button({ intent: "secondary", size: "lg" })).toBe(
      "btn btn-secondary btn-lg",
    );
    expect(button({ intent: undefined, size: null })).toBe("btn");
  });

  test("defaultVariants: undefined uses default, explicit null suppresses default", () => {
    const badge = createVariants("badge", {
      variants: {
        tone: {
          info: "tone-info",
          warn: "tone-warn",
        },
        size: {
          sm: "size-sm",
          md: "size-md",
        },
      },
      defaultVariants: {
        tone: "info",
        size: "md",
      },
    });

    expect(badge()).toBe("badge tone-info size-md");
    expect(badge({ tone: undefined })).toBe("badge tone-info size-md");
    expect(badge({ tone: null })).toBe("badge size-md");
    expect(badge({ tone: "warn", size: null })).toBe("badge tone-warn");
  });

  test("boolean and numeric zero variant keys", () => {
    const chip = createVariants("chip", {
      variants: {
        disabled: {
          true: "is-disabled",
          false: "is-enabled",
        },
        level: {
          0: "level-zero",
          1: "level-one",
        },
      },
      defaultVariants: {
        disabled: false,
        level: 0,
      },
    });

    expect(chip()).toBe("chip is-enabled level-zero");
    expect(chip({ disabled: true, level: 1 })).toBe(
      "chip is-disabled level-one",
    );
    expect(chip({ disabled: false, level: 0 })).toBe(
      "chip is-enabled level-zero",
    );
    expect(chip({ disabled: null, level: null })).toBe("chip");
  });

  test("compoundVariants with defaults, arrays, null suppression, and class/className ordering", () => {
    const button = createVariants("btn", {
      variants: {
        intent: {
          primary: "primary",
          secondary: "secondary",
          ghost: "ghost",
        },
        size: {
          sm: "sm",
          md: "md",
        },
        disabled: {
          true: "disabled",
          false: "enabled",
        },
      },
      compoundVariants: [
        {
          intent: ["primary", "secondary"],
          size: "md",
          class: "compound-multi",
        },
        {
          intent: "primary",
          disabled: false,
          className: "compound-default-bool",
        },
      ],
      defaultVariants: {
        intent: "primary",
        size: "md",
        disabled: false,
      },
    });

    expect(button()).toBe(
      "btn primary md enabled compound-multi compound-default-bool",
    );
    expect(button({ intent: "secondary" })).toBe(
      "btn secondary md enabled compound-multi",
    );
    expect(button({ intent: "ghost" })).toBe("btn ghost md enabled");
    expect(button({ disabled: null })).toBe("btn primary md compound-multi");
    expect(button({ className: "tail-class" })).toBe(
      "btn primary md enabled compound-multi compound-default-bool tail-class",
    );
    expect(button({ class: "tail-short" })).toBe(
      "btn primary md enabled compound-multi compound-default-bool tail-short",
    );
  });

  test("VariantProps extracts variant keys and omits class/className", () => {
    const sample = createVariants("x", {
      variants: {
        variant: { a: "a", b: "b" },
        active: { true: "on", false: "off" },
      },
    });
    type SampleProps = VariantProps<typeof sample>;
    const ok: SampleProps = { variant: "a", active: true };
    const nullable: SampleProps = { variant: null, active: undefined };
    expect(sample(ok)).toBe("x a on");
    expect(sample(nullable)).toBe("x");
  });
});

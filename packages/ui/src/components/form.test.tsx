import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { Form } from "./form";

describe("Form", () => {
  test("stacks its fields with the default gap", () => {
    const markup = renderToStaticMarkup(<Form aria-label="Profile" />);

    expect(markup).toMatch(/^<form /u);
    expect(markup).toContain('aria-label="Profile"');
    expect(markup).toContain("flex-col");
    expect(markup).toContain("gap-4");
  });

  test("an inline compact form lays a field and its action on one line", () => {
    const markup = renderToStaticMarkup(
      <Form density="compact" layout="inline" />,
    );

    expect(markup).toContain("flex-row");
    expect(markup).toContain("gap-2");
    expect(markup).not.toContain("flex-col");
    expect(markup).not.toContain("gap-4");
  });

  test("an inline form wraps onto the next line instead of overflowing", () => {
    const markup = renderToStaticMarkup(<Form layout="inline" />);

    expect(markup).toContain("flex-wrap");
  });

  test("a sections form adds no space and lets its body shrink", () => {
    const markup = renderToStaticMarkup(<Form layout="sections" />);

    expect(markup).toContain("flex-col");
    expect(markup).toContain("min-h-0");
    expect(markup).not.toMatch(/\bgap-/u);
  });

  test("className places the form beside its layout classes", () => {
    const markup = renderToStaticMarkup(
      <Form className="mt-7 flex-1" layout="sections" />,
    );

    expect(markup).toContain("mt-7");
    expect(markup).toContain("flex-1");
    expect(markup).toContain("min-h-0");
  });

  test("density is not offered where sections own their spacing", () => {
    const markup = renderToStaticMarkup(
      // @ts-expect-error: `sections` takes no density.
      <Form density="compact" layout="sections" />,
    );

    // A density forced past the types still adds no space between sections.
    expect(markup).not.toMatch(/\bgap-/u);
  });
});

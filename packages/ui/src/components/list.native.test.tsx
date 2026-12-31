import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { expect, mock, test } from "bun:test";

type NativeProps = { children?: ReactNode; className?: string };

const NativeView = ({ children, className }: NativeProps) => (
  <div className={className}>{children}</div>
);

let fontScale = 1;

await mock.module("react-native", () => ({
  ActivityIndicator: () => null,
  Pressable: NativeView,
  Text: ({ children }: NativeProps) => <span>{children}</span>,
  useWindowDimensions: () => ({ fontScale, height: 844, scale: 3, width: 390 }),
  View: NativeView,
}));

const { ListGroupHeader, ListItemContent, ListSurface } =
  await import("./list.native");

const rowOf = (scale: number, description?: string) => {
  fontScale = scale;
  return renderToStaticMarkup(
    <ListItemContent
      description={description}
      title="File the statement of defence"
      trailing="Dec 26"
    />,
  );
};
const NAME = "<span>File the statement of defence</span>";

test("the facts share one line under a name that has the whole width", () => {
  // The name stands alone, so a date never pushes it onto a second line.
  const usual = rowOf(1, "Harbour lease");
  expect(usual).toStartWith(`<div class="flex-1 gap-0.5">${NAME}<div `);
  expect(usual).toEndWith(
    "<span>Harbour lease</span></div><span>Dec 26</span></div></div>",
  );
  expect(usual).not.toContain("flex-wrap");
  // With large text the same line wraps where it must.
  const large = rowOf(1.5, "Harbour lease");
  expect(large).toStartWith(`<div class="flex-1 gap-0.5">${NAME}<div `);
  expect(large).toContain("flex-wrap");
});

test("a date alone stands beside the name, and under it with large text", () => {
  expect(rowOf(1)).toContain(
    `<div class="flex-1">${NAME}</div><div class="pt-0.5"><span>Dec 26</span></div>`,
  );
  // On the first line of a name of two, not between them.
  expect(rowOf(1)).toContain("flex-row items-start");
  expect(rowOf(1.5)).not.toContain("flex-row");
});

test("a glyph keeps the row's edge at every text size", () => {
  for (const scale of [1, 1.5]) {
    fontScale = scale;
    const row = renderToStaticMarkup(
      <ListItemContent end={<i />} title="Notifications" />,
    );
    // Beside the words, not among them: the last thing in the row itself.
    expect(row).toEndWith("</div><i></i></div>");
    expect(row).toStartWith('<div class="flex-1 flex-row items-center gap-3">');
  }
});

test("the dot of an unread row leaves every word where it was", () => {
  for (const scale of [1, 1.5]) {
    fontScale = scale;
    const [read, unread] = [false, true].map((state) =>
      renderToStaticMarkup(
        <ListItemContent title="Rent" trailing="Dec 26" unread={state} />,
      ),
    );
    const dot =
      /<div class="absolute [^"]*"><div class="bg-info [^"]*"><\/div><span> <\/span><\/div>/u;
    expect(read).not.toMatch(dot);
    expect(unread).toMatch(dot);
    expect(unread?.replace(dot, "")).toBe(read);
  }
});

test("a row's content is clipped inside the edge, never over it", () => {
  for (const place of ["only", "first", "middle", "last"] as const) {
    const surface = renderToStaticMarkup(
      <ListSurface place={place}>row</ListSurface>,
    );
    const [, edge = "", content = ""] =
      /^<div class="([^"]*)"><div class="([^"]*)">row<\/div><\/div>$/u.exec(
        surface,
      ) ?? [];
    expect(edge).toContain("border-border");
    expect(edge).not.toContain("overflow-hidden");
    expect(content).toContain("overflow-hidden");
    // Every corner the edge rounds, the content rounds too.
    const corners = (classes: string) =>
      [...classes.matchAll(/rounded(?:-[tb])?-/gu)].map(([corner]) => corner);
    expect(corners(content)).toEqual(corners(edge));
  }
});

test("a group's control leaves the heading's line only with large text", () => {
  const headerOf = (scale: number) => {
    fontScale = scale;
    return renderToStaticMarkup(
      <ListGroupHeader action={<i />}>No due date</ListGroupHeader>,
    );
  };
  expect(headerOf(1)).not.toContain("flex-wrap");
  expect(headerOf(1.5)).toContain("flex-wrap");
});

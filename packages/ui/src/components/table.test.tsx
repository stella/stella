import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import {
  SortableHead,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./table";

describe("Table", () => {
  test("wraps itself in a horizontal scroller unless the parent scrolls it", () => {
    const own = renderToStaticMarkup(<Table />);
    const parent = renderToStaticMarkup(<Table scroll="parent" />);

    expect(own).toContain('data-slot="table-container"');
    expect(parent).not.toContain('data-slot="table-container"');
    expect(parent.startsWith("<table")).toBe(true);
  });

  test("a card inset pads every column from the table's own data attribute", () => {
    const markup = renderToStaticMarkup(
      <Table inset="card">
        <TableHeader>
          <TableRow>
            <TableHead>Date</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>1 May</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );

    expect(markup).toContain('data-inset="card"');
    expect(markup.match(/in-data-\[inset=card\]:px-4/gu)).toHaveLength(2);
  });

  test("a sticky header sits on a muted band above the scrolling rows", () => {
    const sticky = renderToStaticMarkup(<TableHeader sticky />);
    const muted = renderToStaticMarkup(<TableHeader surface="muted" />);
    const plain = renderToStaticMarkup(<TableHeader />);

    expect(sticky).toContain("sticky top-0");
    expect(muted).toContain("bg-muted-subtle");
    expect(plain).not.toContain("bg-muted");
  });

  test("cells and rows carry tone, numerals and truncation as props", () => {
    const markup = renderToStaticMarkup(
      <TableRow tone="muted">
        <TableCell numeric>1,200.00</TableCell>
        <TableCell tone="muted" truncate>
          A long narrative
        </TableCell>
      </TableRow>,
    );

    expect(markup).toMatch(/<tr class="[^"]*text-muted-foreground/u);
    expect(markup).toContain("tabular-nums");
    const cell = /<td class="(?<classes>[^"]*)"[^>]*>A long narrative/u.exec(
      markup,
    )?.groups?.["classes"];
    expect(cell?.split(" ")).toEqual(
      expect.arrayContaining([
        "table-cell",
        "text-muted-foreground",
        "truncate",
        "max-w-full",
      ]),
    );
  });

  test("a flush cell leaves the padding to the control that fills it", () => {
    const flush = renderToStaticMarkup(<TableCell flush />);
    const padded = renderToStaticMarkup(<TableCell />);

    expect(flush).toContain("p-0");
    expect(flush).not.toContain("p-2.5");
    expect(flush).not.toContain("in-data-[inset=card]:px-4");
    expect(padded).toContain("p-2.5");
  });

  test("a figures column aligns its head and cells to the end in tabular numerals", () => {
    const markup = renderToStaticMarkup(
      <TableRow>
        <TableHead align="end" numeric>
          Amount
        </TableHead>
        <TableCell align="end" numeric>
          1,200.00
        </TableCell>
      </TableRow>,
    );

    expect(markup).toMatch(/<th class="[^"]*text-end[^"]*tabular-nums/u);
    expect(markup).toMatch(/<td class="[^"]*text-end[^"]*tabular-nums/u);
    expect(markup).not.toMatch(/<th class="[^"]*text-start/u);
  });

  test("numeric alone sets a figures column to the end", () => {
    const markup = renderToStaticMarkup(
      <TableRow>
        <TableHead numeric>Hours</TableHead>
        <TableCell numeric>12.5</TableCell>
        <TableCell align="start" numeric>
          12.5
        </TableCell>
      </TableRow>,
    );

    expect(markup).toMatch(/<th class="[^"]*text-end[^"]*tabular-nums/u);
    expect(markup.match(/<td class="[^"]*text-end/gu)).toHaveLength(1);
    expect(markup).toMatch(/<td class="[^"]*text-start[^"]*tabular-nums/u);
  });

  test("a text cell keeps the reading edge without an alignment class", () => {
    const markup = renderToStaticMarkup(<TableCell>Nájem</TableCell>);

    expect(markup).not.toContain("text-end");
    expect(markup).not.toContain("text-start");
  });

  test("a sortable head sorts through a design-system button", () => {
    const markup = renderToStaticMarkup(
      <SortableHead onSort={() => undefined} sortDirection="asc">
        Date
      </SortableHead>,
    );

    expect(markup).toContain('aria-sort="ascending"');
    expect(markup).toContain('data-slot="button"');
    expect(markup).toContain('type="button"');
    // The button cancels the head's own padding (px-2.5) and no more, so it
    // stays inside the first column instead of reaching past the table edge.
    const buttonClasses =
      /<button[^>]*class="(?<classes>[^"]*)"/u
        .exec(markup)
        ?.groups?.["classes"]?.split(" ") ?? [];
    expect(buttonClasses).toContain("px-2.5");
    expect(buttonClasses).toContain("-ms-2.5");
    expect(markup).not.toContain("-ms-3");
    expect(markup).not.toContain("flex-row-reverse");
  });

  test("a numeric sortable head puts its arrow before the label", () => {
    const markup = renderToStaticMarkup(
      <SortableHead numeric onSort={() => undefined} sortDirection={null}>
        Amount
      </SortableHead>,
    );

    expect(markup).toContain('aria-sort="none"');
    expect(markup).toMatch(/<th class="[^"]*text-end[^"]*tabular-nums/u);
    expect(markup).toContain("-me-2.5 flex-row-reverse");
  });
});

const matrix = (density?: "compact" | "prose") =>
  renderToStaticMarkup(
    <Table {...(density === undefined ? {} : { density })}>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">Item</TableHead>
          <TableHead scope="col">Contract</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow>
          <TableHead scope="row">Indemnity</TableHead>
          <TableCell>Present</TableCell>
        </TableRow>
      </TableBody>
    </Table>,
  );

describe("Table density", () => {
  test("a data table is the default", () => {
    expect(matrix()).toContain('data-density="default"');
  });

  test("a compact table marks itself so its cells can tighten", () => {
    const markup = matrix("compact");
    expect(markup).toContain('data-density="compact"');
    expect(markup).toContain("in-data-[density=compact]:py-1.5");
    expect(markup).toContain("in-data-[density=compact]:whitespace-normal");
    // Rows hold no row-wide target, so they do not highlight.
    expect(markup).toContain("in-data-[density=compact]:hover:bg-transparent");
    // A row header reads as the row's first cell.
    expect(markup).toContain(
      "in-data-[density=compact]:[tbody_&amp;]:font-normal",
    );
    expect(markup.match(/<th\b/gu)).toHaveLength(3);
    expect(markup).toContain('scope="row"');
  });

  test("a compact table keeps a gutter between body columns, as its header does", () => {
    const markup = matrix("compact");
    const cell = /<td class="([^"]*)"/u.exec(markup)?.[1] ?? "";
    const header = /<th class="([^"]*)"/u.exec(markup)?.[1] ?? "";
    // Without it an end-aligned amount runs into the next column's text.
    expect(cell.split(" ")).toContain("in-data-[density=compact]:pe-3");
    expect(header.split(" ")).toContain("in-data-[density=compact]:pe-3");
  });

  test("a prose table in wrap mode lets long tokens narrow their column", () => {
    const markup = matrix("prose");
    expect(markup).toContain('data-cell-text="wrap"');
    // `anywhere`, unlike `break-word`, lowers a cell's min-content width, so
    // an unbroken token cannot push the table past its box.
    expect(markup).toContain(
      "in-data-[cell-text=wrap]:in-data-[density=prose]:wrap-anywhere",
    );
    expect(markup).not.toContain("wrap-break-word");
  });
});

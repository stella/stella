// Advice under a picture in the agent driver's report: what a reader might
// want to look at again. It never fails a run and says nothing about a page
// where it finds nothing.

const MIN_LONG_LIST = 13;

type TextCount = { count: number; text: string };

export type SecondLook = {
  // Text drawn in capitals by the stylesheet, anywhere on the page.
  capitals: string[];
  // Lists over a dozen rows with no cap and no paging, named by their first row.
  longLists: { firstRow: string; rows: number }[];
  // The same words more than once in the main content.
  repeated: TextCount[];
};

/**
 * Reads the rendered page. It runs in the browser (`page.evaluate`), so it may
 * use nothing from this module but its argument.
 */
export const readSecondLook = (minLongList: number): SecondLook => {
  const textOf = (node: Node) =>
    (node.textContent ?? "").replaceAll(/\s+/gu, " ").trim();
  // The words an element writes itself, without those of the elements in it.
  const ownText = (element: Element) =>
    [...element.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent ?? "")
      .join("")
      .replaceAll(/\s+/gu, " ")
      .trim();
  const isShown = (element: Element) => {
    for (
      let current: Element | null = element;
      current !== null;
      current = current.parentElement
    ) {
      const style = getComputedStyle(current);
      // One pixel wide: text for screen readers only.
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.width === "1px"
      ) {
        return false;
      }
    }
    return true;
  };

  // Rows and cells repeat by nature, controls name an action, and `bdi` and
  // `dir="auto"` hold what people typed: names and titles.
  const REPEATS_BY_NATURE = [
    "table",
    "li",
    "nav",
    "a",
    "button",
    "label",
    "select",
    "time",
    "bdi",
    "svg",
    "[dir=auto]",
    "[contenteditable=true]",
    "[aria-hidden=true]",
    ...[
      "button",
      "cell",
      "grid",
      "gridcell",
      "link",
      "listbox",
      "listitem",
      "menu",
      "navigation",
      "option",
      "row",
      "tab",
      "table",
      "tree",
      "treegrid",
    ].map((role) => `[role=${role}]`),
  ].join(",");
  const counts = new Map<string, number>();
  const main = document.querySelector("main, [role=main]") ?? document.body;
  for (const element of main.querySelectorAll("*")) {
    const text = ownText(element);
    // A figure or a date may well stand twice.
    if (
      !/\p{L}{3}/u.test(text) ||
      /\p{N}/u.test(text) ||
      element.closest(REPEATS_BY_NATURE) !== null ||
      !isShown(element)
    ) {
      continue;
    }
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }

  const capitals = new Set<string>();
  for (const element of document.body.querySelectorAll("*")) {
    const text = ownText(element);
    if (
      text !== text.toUpperCase() &&
      getComputedStyle(element).textTransform === "uppercase" &&
      isShown(element)
    ) {
      capitals.add(text);
    }
  }

  const longLists: SecondLook["longLists"] = [];
  for (const list of main.querySelectorAll("ul, ol, [role=list]")) {
    const rows = [...list.children].filter(
      (row) => row.matches("li, [role=listitem]") && isShown(row),
    );
    const [firstRow] = rows;
    // A list that was capped keeps its toggle or was opened on purpose; a
    // collection that loads in pages says so beside it.
    const isCapped = list.querySelector(":scope > li > button[aria-expanded]");
    const isPaged = list
      .closest("section, [role=region], main, body")
      ?.querySelector("[data-slot=pagination]");
    if (
      firstRow === undefined ||
      rows.length < minLongList ||
      isCapped !== null ||
      (isPaged !== null && isPaged !== undefined) ||
      list.closest("nav, [role=navigation], [role=tree], [role=log]") !== null
    ) {
      continue;
    }
    longLists.push({ firstRow: textOf(firstRow), rows: rows.length });
  }

  return {
    capitals: [...capitals],
    longLists,
    repeated: [...counts]
      .filter(([, count]) => count > 1)
      .map(([text, count]) => ({ count, text })),
  };
};

const MAX_TEXT = 80;
const MAX_ENTRIES = 8;

const quote = (text: string) =>
  `"${text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text}"`;

const entryLines = (title: string, entries: readonly string[]) => {
  if (entries.length === 0) {
    return [];
  }
  const more = entries.length - MAX_ENTRIES;
  return [
    `- ${title}:`,
    ...entries.slice(0, MAX_ENTRIES).map((entry) => `  - ${entry}`),
    ...(more > 0 ? [`  - and ${String(more)} more`] : []),
  ];
};

/** The section's Markdown lines; none for a page with nothing to look at. */
export const formatSecondLook = (
  { capitals, longLists, repeated }: SecondLook,
  label?: string,
): string[] => {
  const lines = [
    ...entryLines(
      "Said more than once",
      repeated.map(
        ({ count, text }) => `${quote(text)}, ${String(count)} times`,
      ),
    ),
    ...entryLines("Drawn in capitals", capitals.map(quote)),
    ...entryLines(
      "Long list with no cap or paging",
      longLists.map(
        ({ firstRow, rows }) =>
          `${String(rows)} rows, starting with ${quote(firstRow)}`,
      ),
    ),
  ];
  if (lines.length === 0) {
    return [];
  }
  const title = "Worth a second look";
  return [
    "",
    label === undefined ? `### ${title}` : `### ${title}: ${label}`,
    "",
    ...lines,
  ];
};

type EvaluatingPage = {
  evaluate: (
    read: typeof readSecondLook,
    minLongList: number,
  ) => Promise<SecondLook>;
};

/** Advice only: a page that cannot be read says so and the run goes on. */
export const secondLookLines = async (
  page: EvaluatingPage,
  label?: string,
): Promise<string[]> =>
  await page.evaluate(readSecondLook, MIN_LONG_LIST).then(
    (found) => formatSecondLook(found, label),
    (error: unknown) => ["", `- Second look not taken: ${String(error)}`],
  );

import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { PluggableList } from "unified";

import { assertProperty } from "@stll/property-testing";
import {
  markdownLines,
  readFencedBlockAt,
} from "@stll/property-testing/commonmark-code-oracle";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

/**
 * Random chat answers for the renderer properties: the Markdown a model
 * streams, including the constructs that break incremental renderers (code
 * fences left open, nested or closed by the wrong fence, reference links whose
 * definition arrives last, footnotes) and the hostile ones a prompt-injected
 * answer can carry (unsafe link schemes, raw HTML).
 */

// Generation budgets bound DOM work per run, independently of product limits.
const MAX_WORDS_PER_INLINE = 3;
const MAX_INLINES_PER_PARAGRAPH = 4;
const MAX_CODE_LINES = 3;
const MAX_BLOCKS = 5;
const MAX_STREAM_CUTS = 4;
const MAX_LIST_ITEMS = 3;
const AT_LEAST_ONE = 1;
const IN_PAGE_LINK_WEIGHT = 4;
/** Text no generated word contains, so a restoration for it never matches. */
const ABSENT_ORIGINAL = "Zephyrine Quandt";

const word = fc.constantFrom(
  "alpha",
  "beta",
  "snake_case",
  "a*b",
  "Čeština",
  "中文",
  "عربى",
  "x1",
);
const words = fc
  .array(word, { minLength: AT_LEAST_ONE, maxLength: MAX_WORDS_PER_INLINE })
  .map((parts) => parts.join(" "));

const UNSAFE_DESTINATIONS: readonly string[] = [
  // oxlint-disable-next-line no-script-url -- adversarial answer text: the renderer must never make it a live link
  "javascript:alert(1)",
  // oxlint-disable-next-line no-script-url -- adversarial answer text: scheme matching must ignore case
  "JaVaScRiPt:alert(1)",
  "data:text/html,<b>x</b>",
  "vbscript:msgbox(1)",
];

// Names a prompt-injected answer could give elements to collide with page ids
// or shadow `window` globals.
const MODEL_NAMES: readonly string[] = ["root", "top", "getElementById"];

/** A link to a name an answer may declare, written as Markdown or raw HTML. */
const inPageLink = fc
  .tuple(fc.constantFrom(...MODEL_NAMES), words)
  .chain(([name, text]) =>
    fc.constantFrom(`[${text}](#${name})`, `<a href="#${name}">${text}</a>`),
  );

const inline = fc.oneof(
  words,
  words.map((text) => `**${text}**`),
  words.map((text) => `*${text}*`),
  words.map((text) => `\`${text}\``),
  words.map((text) => `[${text}](https://example.test/page)`),
  words.map((text) => `[${text}][ref]`),
  fc.constant("https://example.test/auto"),
  fc
    .tuple(words, fc.constantFrom(...UNSAFE_DESTINATIONS))
    .map(([text, destination]) => `[${text}](${destination})`),
  words.map((text) => `<b>${text}</b>`),
  fc.constant('<a href="javascript:alert(1)">raw</a>'),
  fc.constant('<img src="x" onerror="alert(1)">'),
  fc.constant("<script>alert(1)</script>"),
  fc.constant("&lt;b&gt;escaped&lt;/b&gt;"),
  fc.constant("note[^1]"),
  fc
    .constantFrom(...MODEL_NAMES)
    .map((name) => `<span id="${name}">named</span>`),
  fc.constant('<a name="top">anchor</a>'),
  fc.constant('`<i id="top">`'),
  // Weighted so a link and its target often land in different blocks.
  { arbitrary: inPageLink, weight: IN_PAGE_LINK_WEIGHT },
);

const paragraph = fc
  .array(inline, {
    minLength: AT_LEAST_ONE,
    maxLength: MAX_INLINES_PER_PARAGRAPH,
  })
  .map((parts) => parts.join(" "));

const fence = fc.constantFrom("```", "````", "~~~");
const codeLine = fc.oneof(
  words,
  fc.constant("```"),
  fc.constant("~~~"),
  // Code that shows an id declares none, so a link to it has no target.
  fc.constant('<h2 id="top">shown</h2>'),
);
const codeBlock = fc
  .record({
    fence,
    language: fc.constantFrom("", "js", "py"),
    lines: fc.array(codeLine, {
      minLength: AT_LEAST_ONE,
      maxLength: MAX_CODE_LINES,
    }),
    close: fc.constantFrom("matching", "missing", "other"),
  })
  .map(({ fence: opener, language, lines, close }) => {
    const otherFence = opener.startsWith("~") ? "```" : "~~~";
    const closers = {
      matching: `\n${opener}`,
      missing: "",
      other: `\n${otherFence}`,
    };
    const closer = closers[close];
    return `${opener}${language}\n${lines.join("\n")}${closer}`;
  });

const namedHeading = fc
  .record({
    level: fc.constantFrom(1, 2, 3),
    name: fc.constantFrom(...MODEL_NAMES),
    text: words,
  })
  .chain(({ level, name, text }) =>
    fc.constantFrom(
      `<h${level} id="${name}">${text}</h${level}>`,
      `${"#".repeat(level)} <span id="${name}">${text}</span>`,
    ),
  );

/**
 * Raw HTML that opens a block takes the rest of its lines with it, so what
 * follows the tag on them is HTML text, not Markdown.
 */
const rawBlockWithTail = fc
  .record({
    opening: fc.oneof(
      fc.constant("<script>alert(1)</script>"),
      words.map((text) => `<div>${text}</div>`),
      namedHeading,
    ),
    separator: fc.constantFrom(" ", "\n"),
    tail: paragraph,
  })
  .map(({ opening, separator, tail }) => `${opening}${separator}${tail}`);

const block = fc.oneof(
  paragraph,
  { arbitrary: rawBlockWithTail, weight: IN_PAGE_LINK_WEIGHT },
  fc
    .tuple(fc.constantFrom("#", "##", "###"), words)
    .map(([marks, text]) => `${marks} ${text}`),
  fc
    .array(paragraph, { minLength: AT_LEAST_ONE, maxLength: MAX_LIST_ITEMS })
    .map((items) => items.map((item) => `- ${item}`).join("\n")),
  fc
    .array(words, { minLength: AT_LEAST_ONE, maxLength: MAX_LIST_ITEMS })
    .map((items) =>
      items.map((item, index) => `${index + 1}. ${item}`).join("\n"),
    ),
  codeBlock,
  fc.constant("[ref]: https://example.test/ref"),
  fc.constant("[^1]: footnote text"),
  fc.constant("| a | b |\n| - | - |\n| 1 | 2 |"),
  words.map((text) => `<div>${text}</div>`),
  { arbitrary: namedHeading, weight: IN_PAGE_LINK_WEIGHT },
  fc.constant("---"),
);

const chatAnswerArbitrary = fc
  .array(block, { minLength: AT_LEAST_ONE, maxLength: MAX_BLOCKS })
  .map((blocks) => blocks.join("\n\n"));

/** An answer plus the offsets its stream was cut at, ascending and distinct. */
const withStreamCuts = (answers: fc.Arbitrary<string>) =>
  answers.chain((answer) =>
    fc
      .uniqueArray(
        fc.integer({ min: 1, max: Math.max(1, answer.length - 1) }),
        { maxLength: MAX_STREAM_CUTS },
      )
      .map((cuts) => ({
        answer,
        prefixes: [
          ...cuts
            .toSorted((left, right) => left - right)
            .map((cut) => answer.slice(0, cut)),
          answer,
        ],
      })),
  );

const streamedChatAnswerArbitrary = withStreamCuts(chatAnswerArbitrary);

const MAX_LINKS_PER_PARAGRAPH = 2;
const MAX_LINKED_LIST_ITEMS = 2;
const MAX_LINK_BLOCK_KINDS = 3;
const MAX_LINKED_BLOCKS = 4;
const MAX_PAGE = 3;
const MIN_LINKED_BLOCKS = 2;

/** Every kind of link an answer renders with a hint. */
const hintedLink = fc.oneof(
  fc
    .tuple(words, fc.nat({ max: MAX_PAGE }))
    .map(([text, page]) => `[${text}](https://example.test/p${page})`),
  fc.constant("https://example.test/auto"),
  words.map((text) => `[${text}][ref]`),
  words.map((text) => `<a href="https://example.test/raw">${text}</a>`),
);
const linkedParagraph = fc
  .array(fc.tuple(words, hintedLink), {
    minLength: AT_LEAST_ONE,
    maxLength: MAX_LINKS_PER_PARAGRAPH,
  })
  .map((pairs) => pairs.flat().join(" "));
const linkedBlock = fc.oneof(
  linkedParagraph,
  fc
    .array(linkedParagraph, {
      minLength: AT_LEAST_ONE,
      maxLength: MAX_LINKED_LIST_ITEMS,
    })
    .map((items) => items.map((item) => `- ${item}`).join("\n")),
  hintedLink.map((link) => `## ${link}`),
);

/**
 * Answers with links in several blocks. Blocks are drawn from a small set, so
 * an answer often repeats a block word for word. The reference definition
 * streams last, so reference links turn into links at the end.
 */
const linkedAnswerArbitrary = fc
  .record({
    kinds: fc.array(linkedBlock, {
      minLength: AT_LEAST_ONE,
      maxLength: MAX_LINK_BLOCK_KINDS,
    }),
    order: fc.array(fc.nat(), {
      minLength: MIN_LINKED_BLOCKS,
      maxLength: MAX_LINKED_BLOCKS,
    }),
  })
  .map(({ kinds, order }) =>
    [
      ...order.map((pick) => kinds.at(pick % kinds.length) ?? ""),
      "[ref]: https://example.test/ref",
    ].join("\n\n"),
  );

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { MessageResponseImpl } = await import("./message-response");
const { rehypeAnonSpans } = await import("@/components/chat/rehype-anon-spans");
const { ANSWER_ID_PREFIX } =
  await import("@/components/chat/rehype-scope-answer-ids");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type RenderOptions = {
  isAnimating?: boolean;
  rehypePlugins?: PluggableList;
  sourceOffsets?: boolean;
};

// Anonymized threads add this plugin to every answer and user message. Its
// original never occurs in generated text, so it must leave output unchanged.
const ANON_PLUGINS: PluggableList = [
  [rehypeAnonSpans, [{ placeholder: "[PERSON_1]", original: ABSENT_ORIGINAL }]],
];
const LATE_RESTORATION: PluggableList = [
  [rehypeAnonSpans, [{ placeholder: "[PERSON_2]", original: "alpha" }]],
];
const RENDERER_CONFIGS = [
  { name: "default", options: {} },
  { name: "anonymized", options: { rehypePlugins: ANON_PLUGINS } },
] as const satisfies readonly { name: string; options: RenderOptions }[];

const element = (
  source: string,
  options: RenderOptions,
  client: InstanceType<typeof QueryClient>,
): ReactElement => (
  <QueryClientProvider client={client}>
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <MessageResponseImpl {...options}>{source}</MessageResponseImpl>
    </IntlProvider>
  </QueryClientProvider>
);

/** One mounted answer, re-rendered the way the chat feeds it stream deltas. */
const mountAnswer = async (source: string, options: RenderOptions = {}) => {
  const client = new QueryClient();
  clients.push(client);
  let view: ReturnType<typeof render> | undefined;
  await act(async () => {
    view = render(element(source, options, client));
  });
  if (view === undefined) {
    throw new Error("render did not mount");
  }
  const mounted = view;
  return {
    root: mounted.container,
    update: async (next: string, nextOptions: RenderOptions = options) => {
      await act(async () => {
        mounted.rerender(element(next, nextOptions, client));
      });
    },
    unmount: async () => {
      await act(async () => {
        mounted.unmount();
      });
    },
  };
};

const renderedHtml = async (source: string, options: RenderOptions = {}) => {
  const view = await mountAnswer(source, options);
  const html = view.root.innerHTML;
  await view.unmount();
  return html;
};

const renderedTree = async (source: string, options: RenderOptions = {}) => {
  const view = await mountAnswer(source, options);
  const tree = document.importNode(view.root, true);
  await view.unmount();
  return tree;
};

/**
 * The lines a rendered code block shows, one element each, without their line
 * endings: an empty line holds a line feed, which gives it its height, and a
 * settled CRLF answer keeps its carriage returns.
 */
const codeLines = (root: Element): string[] =>
  [...(root.querySelector("pre code")?.children ?? [])].map((line) =>
    line.textContent.replace(/[\r\n]+$/u, ""),
  );

const SAFE_HREF = /^(?:https?:|mailto:|tel:|#|\/(?![\\/]))/iu;
const URL_ATTRIBUTES = new Set([
  "action",
  "formaction",
  "href",
  "poster",
  "src",
  "srcset",
  "xlink:href",
]);
const ACTIVE_TAGS = new Set([
  "BASE",
  "EMBED",
  "FORM",
  "FRAME",
  "IFRAME",
  "LINK",
  "META",
  "OBJECT",
  "SCRIPT",
  "STYLE",
]);

/** Everything a hostile answer could turn into executable or navigable DOM. */
const activeContent = (root: Element): string[] =>
  [...root.querySelectorAll("*")].flatMap((node) => {
    const found: string[] = [];
    if (ACTIVE_TAGS.has(node.tagName)) {
      found.push(`<${node.tagName.toLowerCase()}>`);
    }
    // GFM task lists keep inputs, but only as disabled checkboxes.
    if (
      node.tagName === "INPUT" &&
      !(node.getAttribute("type") === "checkbox" && node.matches(":disabled"))
    ) {
      found.push(`<input ${node.getAttribute("type") ?? ""}>`);
    }
    for (const { name, value } of node.attributes) {
      if (name.toLowerCase().startsWith("on")) {
        found.push(`${name}=${value}`);
      }
      if (
        URL_ATTRIBUTES.has(name.toLowerCase()) &&
        !SAFE_HREF.test(value.trim())
      ) {
        found.push(`${name}=${value}`);
      }
    }
    return found;
  });

/** Ids and names the answer's own raw HTML declares. */
const modelNames = (source: string): Set<string> =>
  new Set(
    Array.from(
      source.matchAll(/\b(?:id|name)="([^"]+)"/gu),
      (match) => match[1] ?? "",
    ),
  );

/** Repeats among ids the renderer generates; a model may repeat its own. */
const duplicateIds = (root: Element, source: string): string[] => {
  const declared = modelNames(source);
  const ids = [...root.querySelectorAll("[id]")].map((node) => node.id);
  return ids.filter(
    (id, index) =>
      ids.indexOf(id) !== index &&
      !declared.has(id.slice(ANSWER_ID_PREFIX.length)),
  );
};

/** Element names in the answer outside its namespace: page collisions. */
const unscopedNames = (root: Element): string[] =>
  [...root.querySelectorAll("[id], [name]")].flatMap((node) =>
    ["id", "name"].flatMap((attribute) => {
      const value = node.getAttribute(attribute);
      return value === null || value.startsWith(ANSWER_ID_PREFIX)
        ? []
        : [`${attribute}=${value}`];
    }),
  );

/**
 * In-page links that miss: a scoped fragment must name an element of the
 * answer, and an unscoped one must not name an element that was scoped.
 */
const brokenFragments = (root: Element): string[] => {
  const named = (fragment: string) =>
    root.querySelector(
      `[id="${CSS.escape(fragment)}"], [name="${CSS.escape(fragment)}"]`,
    );
  return [...root.querySelectorAll('a[href^="#"]')].flatMap((link) => {
    const fragment = decodeURIComponent(
      link.getAttribute("href")?.slice(1) ?? "",
    );
    const broken = fragment.startsWith(ANSWER_ID_PREFIX)
      ? named(fragment) === null
      : named(`${ANSWER_ID_PREFIX}${fragment}`) !== null;
    return broken ? [`#${fragment}`] : [];
  });
};

/** Mounts the first frame of a stream and checks every frame it renders. */
const mountStream = async (
  prefixes: readonly string[],
  options: RenderOptions,
  checkFrame: (root: Element, prefix: string) => void,
) => {
  const [first = "", ...later] = prefixes;
  const view = await mountAnswer(first, options);
  checkFrame(view.root, first);
  for (const prefix of later) {
    await view.update(prefix);
    checkFrame(view.root, prefix);
  }
  return view;
};

const settlesToWholeAnswer = (options: RenderOptions) =>
  fc.asyncProperty(
    streamedChatAnswerArbitrary,
    async ({ answer, prefixes }) => {
      // While the turn runs the chat marks the answer as animating.
      const streaming = { ...options, isAnimating: true };
      const view = await mountStream(prefixes, streaming, (root, prefix) => {
        expect({ prefix, active: activeContent(root) }).toEqual({
          prefix,
          active: [],
        });
        expect(duplicateIds(root, prefix)).toEqual([]);
        expect({ prefix, names: unscopedNames(root) }).toEqual({
          prefix,
          names: [],
        });
      });
      // DOM equality ignores the order React added attributes in earlier frames.
      expect(view.root.isEqualNode(await renderedTree(answer, streaming))).toBe(
        true,
      );
      // The chat settles a finished turn by switching to source offsets;
      // the settled frame is the one a reload of the thread shows.
      const settled = { ...options, sourceOffsets: true };
      await view.update(answer, settled);
      expect(view.root.isEqualNode(await renderedTree(answer, settled))).toBe(
        true,
      );
      expect(activeContent(view.root)).toEqual([]);
      expect(unscopedNames(view.root)).toEqual([]);
      expect(brokenFragments(view.root)).toEqual([]);
      await view.unmount();
    },
  );

/**
 * Restorations can arrive after the text (server metadata): the mounted answer
 * must pick up the new plugin set, not keep the old.
 */
const picksUpLateRestoration = (options: RenderOptions) =>
  fc.asyncProperty(chatAnswerArbitrary, async (answer) => {
    const view = await mountAnswer(answer, { ...options, isAnimating: true });
    const settled = { ...options, sourceOffsets: true };
    await view.update(answer, settled);
    const restored = { ...settled, rehypePlugins: LATE_RESTORATION };
    await view.update(answer, restored);
    expect(view.root.isEqualNode(await renderedTree(answer, restored))).toBe(
      true,
    );
    await view.unmount();
  });

describe("streamed chat answers", () => {
  test("streamed answers settle to the render of the whole answer", async () => {
    await assertProperty(
      "streamed answers settle to the render of the whole answer",
      settlesToWholeAnswer({}),
      { numRuns: 30 },
    );
  });

  test("anonymized answers settle to the render of the whole answer", async () => {
    await assertProperty(
      "anonymized answers settle to the render of the whole answer",
      settlesToWholeAnswer({ rehypePlugins: ANON_PLUGINS }),
      { numRuns: 30 },
    );
  });

  test("a settled answer picks up a late restoration", async () => {
    await assertProperty(
      "a settled answer picks up a late restoration",
      picksUpLateRestoration({}),
      { numRuns: 30 },
    );
  });

  test("a settled anonymized answer picks up a late restoration", async () => {
    await assertProperty(
      "a settled anonymized answer picks up a late restoration",
      picksUpLateRestoration({ rehypePlugins: ANON_PLUGINS }),
      { numRuns: 30 },
    );
  });

  test("an unmatched restoration leaves the whole answer unchanged", async () => {
    await assertProperty(
      "an unmatched restoration leaves the whole answer unchanged",
      fc.asyncProperty(chatAnswerArbitrary, async (answer) => {
        const anonymized = await renderedTree(answer, {
          rehypePlugins: ANON_PLUGINS,
        });
        expect(anonymized.isEqualNode(await renderedTree(answer))).toBe(true);
      }),
      { numRuns: 30 },
    );
  });

  test("a code fence closed late, by a longer fence or never keeps the following text out of the code", async () => {
    const cases = [
      { source: "```js\nconst a = 1;\n```\n\nafter", outside: "after" },
      { source: "````\n```\ninner\n```\n````\n\nafter", outside: "after" },
      { source: "```\ncode\n````\n\nafter", outside: "after" },
      { source: "```\ncode\n~~~\nstill code", outside: null },
      { source: "```py\nopen block", outside: null },
    ] as const;
    for (const { source, outside } of cases) {
      const reading = readFencedBlockAt(markdownLines(source), 0);
      // The oracle reads the fixture as one fenced block opening on line 0.
      expect(reading).toBeDefined();
      const view = await mountAnswer("");
      for (let end = 1; end <= source.length; end += 1) {
        await view.update(source.slice(0, end));
      }
      await view.update(source, { sourceOffsets: true });
      expect({ source, code: codeLines(view.root).join("\n") }).toEqual({
        source,
        code: reading?.content ?? "",
      });
      const prose = [...view.root.querySelectorAll("p")].map(
        (node) => node.textContent,
      );
      expect({ source, prose }).toEqual({
        source,
        prose: outside === null ? [] : [outside],
      });
      await view.unmount();
    }
  });

  test("a code block keeps every line it was written with", async () => {
    await assertProperty(
      "a code block keeps every line it was written with",
      fc.asyncProperty(
        fc.constantFrom("```", "````", "~~~"),
        fc.constantFrom("", "js", "py"),
        // The last line has text: how a block ends is not the subject here.
        fc
          .tuple(
            fc.array(fc.constantFrom("", "", "alpha", "  beta"), {
              maxLength: MAX_CODE_LINES,
            }),
            word,
          )
          .map(([lines, last]) => [...lines, last]),
        fc.constantFrom("", "- item\n\n"),
        async (opener, language, lines, list) => {
          const indent = list === "" ? "" : "  ";
          const written = [`${opener}${language}`, ...lines, opener]
            .map((line) => (line === "" ? "" : `${indent}${line}`))
            .join("\n");
          const answer = `${list}${written}`;
          const view = await mountAnswer(answer, { isAnimating: true });
          expect({ answer, code: codeLines(view.root) }).toEqual({
            answer,
            code: lines,
          });
          await view.update(answer, { sourceOffsets: true });
          expect({ answer, code: codeLines(view.root) }).toEqual({
            answer,
            code: lines,
          });
          await view.unmount();
        },
      ),
      { numRuns: 30 },
    );
  });

  test("a code block keeps an empty first line in every form it is written in", async () => {
    const cases = [
      {
        name: "CRLF",
        source: "```\r\n\r\nalpha\r\n```",
        lines: ["", "alpha"],
      },
      {
        name: "block quote",
        source: "> ```\n>\n> alpha\n> ```",
        lines: ["", "alpha"],
      },
      {
        // Empty lines at the end of a block are trimmed, down to one line.
        name: "only empty lines",
        source: "```\n\n\n\n```",
        lines: [""],
      },
    ] as const;
    for (const { name, source, lines } of cases) {
      for (const options of [{ isAnimating: true }, { sourceOffsets: true }]) {
        const tree = await renderedTree(source, options);
        expect({ name, options, code: codeLines(tree) }).toEqual({
          name,
          options,
          code: [...lines],
        });
      }
    }
  });

  test("a pre element written as HTML keeps its HTML line feeds", async () => {
    for (const options of [{ isAnimating: true }, { sourceOffsets: true }]) {
      // HTML drops the line feed after `<pre>` and keeps the one in the code.
      const tree = await renderedTree(
        "<pre>\n<code>\nalpha</code></pre>",
        options,
      );
      expect(codeLines(tree)).toEqual(["", "alpha"]);
    }
  });

  test("a reference definition streamed last resolves the earlier reference once the answer settles", async () => {
    const source =
      "See [the act][act] first.\n\nMore context.\n\n[act]: https://example.test/act";
    const view = await mountAnswer("");
    for (let end = 1; end <= source.length; end += 1) {
      await view.update(source.slice(0, end));
    }
    await view.update(source, { sourceOffsets: true });
    const links = [...view.root.querySelectorAll("a")].map((link) => ({
      href: link.getAttribute("href"),
      text: link.textContent,
    }));
    expect(links).toEqual([
      { href: "https://example.test/act", text: "the act" },
    ]);
    expect(view.root.textContent).not.toContain("[act]");
  });

  test("repeated headings and footnote references keep element ids unique", async () => {
    const source =
      "# Terms\n\nFirst[^1] and again[^1].\n\n# Terms\n\n## Terms\n\n[^1]: Source.";
    for (const sourceOffsets of [false, true]) {
      const view = await mountAnswer(source, { sourceOffsets });
      expect(view.root.querySelectorAll("h1")).toHaveLength(2);
      // The fixture reaches the id-producing path: footnotes carry ids.
      expect(view.root.querySelectorAll("[id]").length).toBeGreaterThan(0);
      expect(duplicateIds(view.root, source)).toEqual([]);
      await view.unmount();
    }
  });

  test("an in-page link reaches an element a streamed answer named in an earlier block", async () => {
    // No footnotes, so each paragraph streams as its own block.
    const source = [
      '<h2 id="root">Heading</h2>',
      "Between.",
      "Jump to [the heading](#root).",
    ].join("\n\n");
    for (const config of RENDERER_CONFIGS) {
      const view = await mountAnswer(source, {
        ...config.options,
        isAnimating: true,
      });
      const fragments = [...view.root.querySelectorAll('a[href^="#"]')].map(
        (link) => link.getAttribute("href"),
      );
      expect({ config: config.name, fragments }).toEqual({
        config: config.name,
        fragments: [`#${ANSWER_ID_PREFIX}root`],
      });
      expect(brokenFragments(view.root)).toEqual([]);
      await view.unmount();
    }
  });

  test("text after raw HTML stays in the answer", async () => {
    await assertProperty(
      "text after raw HTML stays in the answer",
      fc.asyncProperty(
        fc.constantFrom("<script>alert(1)</script>", "<div>first</div>"),
        fc.constantFrom(" ", "\n"),
        // Read the same as HTML text and as Markdown.
        fc.constantFrom("alpha beta", "Čeština", "中文", "عربى").chain((tail) =>
          fc.record({
            tail: fc.constant(tail),
            heading: fc.option(
              fc.oneof(namedHeading, fc.constant(`<h2 id="top">${tail}</h2>`)),
              { nil: undefined },
            ),
          }),
        ),
        async (opening, separator, { tail, heading }) => {
          const passage = `${opening}${separator}${tail}`;
          // A heading may repeat the tail's words, so only the passage on its
          // own shows that the tail itself is there.
          const answers =
            heading === undefined
              ? [passage]
              : [`${passage}\n\n${heading}`, passage];
          for (const options of [
            { isAnimating: true },
            { sourceOffsets: true },
          ]) {
            for (const answer of answers) {
              const tree = await renderedTree(answer, options);
              expect({ answer, options, text: tree.textContent }).toEqual({
                answer,
                options,
                text: expect.stringContaining(tail),
              });
              expect(activeContent(tree)).toEqual([]);
            }
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  test("a link to an id the answer only shows keeps the fragment it was written with", async () => {
    const shown = {
      "code block": '```html\n<h2 id="top">Heading</h2>\n```',
      "unclosed code block": '```\n<h2 id="top">Heading</h2>',
      "inline code": 'Write `<h2 id="top">` first.',
      comment: '<!-- <h2 id="top"> -->',
      "link title": '[page](https://example.test/page "an id=top here")',
    };
    for (const [place, example] of Object.entries(shown)) {
      const source = `Go to [the top](#top).\n\n${example}`;
      for (const config of RENDERER_CONFIGS) {
        const view = await mountAnswer(source, {
          ...config.options,
          isAnimating: true,
        });
        await view.update(source, { ...config.options, sourceOffsets: true });
        const links = [...view.root.querySelectorAll('a[href^="#"]')].map(
          (link) => link.getAttribute("href"),
        );
        expect({ place, config: config.name, links }).toEqual({
          place,
          config: config.name,
          links: ["#top"],
        });
        await view.unmount();
      }
    }
  });

  test("names from raw HTML stay inside the answer and in-page links still resolve", async () => {
    const source = [
      '<h2 id="root">Heading</h2>',
      'Jump to [the heading](#root). <img name="getElementById" alt="picture"> <a name="x">anchor</a>',
      "Claim[^1] and again[^1].",
      "[^1]: Source.",
    ].join("\n\n");
    for (const config of RENDERER_CONFIGS) {
      for (const sourceOffsets of [false, true]) {
        const view = await mountAnswer(source, {
          ...config.options,
          sourceOffsets,
        });
        const label = { config: config.name, sourceOffsets };
        expect({ ...label, names: unscopedNames(view.root) }).toEqual({
          ...label,
          names: [],
        });
        // The page's own lookups and globals cannot reach answer elements.
        expect(document.querySelector("#root")).toBeNull();
        expect(document.querySelectorAll("[name='x']")).toHaveLength(0);
        expect(
          document.querySelectorAll("[name='getElementById']"),
        ).toHaveLength(0);
        expect(typeof document.getElementById).toBe("function");
        // The fixture reaches the naming path: the heading keeps a scoped id.
        expect(
          view.root.querySelector(`h2[id="${ANSWER_ID_PREFIX}root"]`)
            ?.textContent,
        ).toBe("Heading");
        if (sourceOffsets) {
          // Settled answers parse as one document, so links cross blocks.
          const fragments = [...view.root.querySelectorAll('a[href^="#"]')].map(
            (link) => link.getAttribute("href"),
          );
          expect(fragments).toEqual([
            `#${ANSWER_ID_PREFIX}root`,
            `#${ANSWER_ID_PREFIX}fn-1`,
            `#${ANSWER_ID_PREFIX}fn-1`,
            `#${ANSWER_ID_PREFIX}fnref-1`,
            `#${ANSWER_ID_PREFIX}fnref-1-2`,
          ]);
          expect({
            ...label,
            broken: brokenFragments(view.root),
          }).toEqual({
            ...label,
            broken: [],
          });
        }
        await view.unmount();
      }
    }
  });
});

/**
 * What a screen reader hears as each link's description: the element the
 * document resolves the link's `aria-describedby` to, and whether that element
 * belongs to the same answer.
 */
const linkDescriptions = (root: Element) =>
  [...root.querySelectorAll("a")].map((link) => {
    const hintId = link.getAttribute("aria-describedby");
    const hint =
      hintId === null
        ? null
        : document.querySelector(`[id="${CSS.escape(hintId)}"]`);
    return {
      linkScoped: link.id.startsWith(ANSWER_ID_PREFIX),
      hintScoped: hintId?.startsWith(ANSWER_ID_PREFIX) ?? false,
      hint: hint?.textContent ?? null,
      inAnswer: hint !== null && root.contains(hint),
    };
  });

const idsOf = (root: Element): string[] =>
  [...root.querySelectorAll("[id]")].map((node) => node.id);

/** Every link names itself and its hint in the answer namespace, once. */
const expectScopedLinkIds = (root: Element, label: object) => {
  const ids = idsOf(root);
  expect({ ...label, ids: new Set(ids).size }).toEqual({
    ...label,
    ids: ids.length,
  });
  expect({ ...label, names: unscopedNames(root) }).toEqual({
    ...label,
    names: [],
  });
  for (const description of linkDescriptions(root)) {
    expect({ ...label, ...description }).toEqual({
      ...label,
      linkScoped: true,
      hintScoped: true,
      hint: messages.common.openInNewTab,
      inAnswer: true,
    });
  }
};

describe("answer link ids", () => {
  test("a streamed answer and its reload give every link the same ids", async () => {
    await assertProperty(
      "a streamed answer and its reload give every link the same ids",
      fc.asyncProperty(
        withStreamCuts(linkedAnswerArbitrary),
        async ({ answer, prefixes }) => {
          const streaming = { isAnimating: true };
          const view = await mountStream(
            prefixes,
            streaming,
            (root, prefix) => {
              expectScopedLinkIds(root, { prefix });
            },
          );
          // The fixture reaches the hint path: the answer has hinted links.
          expect(linkDescriptions(view.root).length).toBeGreaterThan(0);
          // A fresh render of the whole answer: markup and ids alike.
          expect(
            view.root.isEqualNode(await renderedTree(answer, streaming)),
          ).toBe(true);
          // The settled frame is the one a reload of the thread shows.
          const settled = { sourceOffsets: true };
          await view.update(answer, settled);
          expectScopedLinkIds(view.root, { settled: true });
          expect(
            view.root.isEqualNode(await renderedTree(answer, settled)),
          ).toBe(true);
          await view.unmount();
        },
      ),
      { numRuns: 30 },
    );
  });

  test("two settled answers on one page keep their own link ids", async () => {
    await assertProperty(
      "two settled answers on one page keep their own link ids",
      fc.asyncProperty(
        fc
          .tuple(linkedAnswerArbitrary, linkedAnswerArbitrary)
          .filter(([answer, other]) => answer !== other),
        async ([answer, other]) => {
          const settled = { sourceOffsets: true };
          const view = await mountAnswer(answer, settled);
          const neighbour = await mountAnswer(other, settled);
          // The fixture reaches the hint path in both answers.
          expect(linkDescriptions(view.root).length).toBeGreaterThan(0);
          expect(linkDescriptions(neighbour.root).length).toBeGreaterThan(0);
          const ids = new Set(idsOf(view.root));
          expect(idsOf(neighbour.root).filter((id) => ids.has(id))).toEqual([]);
          // Each link's description resolves inside its own answer.
          expectScopedLinkIds(view.root, { neighbour: true });
          expectScopedLinkIds(neighbour.root, { neighbour: true });
          await neighbour.unmount();
          await view.unmount();
        },
      ),
      { numRuns: 30 },
    );
  });
});

/**
 * The answer's blocks: the children of Streamdown's root, which carries the
 * gap between blocks (`space-y-*` margins on each child).
 */
const answerBlocks = (root: Element): HTMLElement[] =>
  [...(root.firstElementChild?.children ?? [])].filter(
    (node) => node instanceof HTMLElement,
  );

/** Margins do nothing on a `display: contents` box, so the gap would vanish. */
const blocksWithoutMargins = (root: Element): string[] =>
  answerBlocks(root)
    .filter((answerBlock) => answerBlock.style.display === "contents")
    .map((answerBlock) => answerBlock.outerHTML);

describe("block spacing while an answer streams", () => {
  test("every streamed block takes the gap a settled block takes", async () => {
    await assertProperty(
      "every streamed block takes the gap a settled block takes",
      fc.asyncProperty(streamedChatAnswerArbitrary, async ({ prefixes }) => {
        const view = await mountStream(
          prefixes,
          { isAnimating: true },
          (root, prefix) => {
            expect({ prefix, blocks: blocksWithoutMargins(root) }).toEqual({
              prefix,
              blocks: [],
            });
          },
        );
        await view.unmount();
      }),
      { numRuns: 15 },
    );
  });

  test("two streamed paragraphs render as two spaced blocks", async () => {
    const view = await mountAnswer("First paragraph.\n\nSecond paragraph.", {
      isAnimating: true,
    });
    const blocks = answerBlocks(view.root);
    expect(blocks.map((answerBlock) => answerBlock.textContent)).toEqual([
      "First paragraph.",
      "Second paragraph.",
    ]);
    expect(blocksWithoutMargins(view.root)).toEqual([]);
    await view.unmount();
  });
});

describe("code block actions while an answer streams", () => {
  test("an incomplete block holds its actions until the stream settles", async () => {
    const open = "Example:\n\n```js\nconst total = 1;";
    const view = await mountAnswer(open, { isAnimating: true });
    const renderedBlock = () =>
      view.root.querySelector<HTMLElement>('[data-streamdown="code-block"]');
    const actions = () => [
      ...view.root.querySelectorAll(
        '[data-streamdown="code-block-actions"] button',
      ),
    ];
    expect(renderedBlock()?.dataset["incomplete"]).toBe("true");
    expect(actions().length).toBeGreaterThan(0);
    expect(actions().every((button) => isDisabledControl(button))).toBe(true);
    // The stream ends with the same text: only the streaming flag changes.
    await view.update(open, { isAnimating: false });
    expect(renderedBlock()?.dataset["incomplete"]).toBeUndefined();
    expect(actions().length).toBeGreaterThan(0);
    expect(actions().some((button) => isDisabledControl(button))).toBe(false);
  });
});

describe("hostile answer content", () => {
  const linkCases = [
    ...UNSAFE_DESTINATIONS.map((destination) => ({
      name: `inline link to ${destination.slice(0, destination.indexOf(":"))}`,
      source: `Open [the label](${destination}) now.`,
    })),
    {
      name: "entity-obfuscated scheme",
      source: "Open [the label](java&#x09;script:alert(1)) now.",
    },
    {
      name: "reference definition",
      source: "Open [the label][x] now.\n\n[x]: javascript:alert(1)",
    },
    {
      name: "autolink",
      source: "Open <javascript:alert(1)> now, the label.",
    },
    {
      name: "raw anchor",
      source: 'Open <a href="javascript:alert(1)">the label</a> now.',
    },
  ] as const;

  for (const { name, source } of linkCases) {
    test(`an unsafe ${name} never renders as a live link`, async () => {
      for (const config of RENDERER_CONFIGS) {
        for (const sourceOffsets of [false, true]) {
          const root = document.createElement("div");
          // safe-html: the renderer's own output, re-parsed into a detached node for inspection.
          root.innerHTML = await renderedHtml(source, {
            ...config.options,
            sourceOffsets,
          });
          expect({ config: config.name, active: activeContent(root) }).toEqual({
            config: config.name,
            active: [],
          });
          expect(root.querySelectorAll("a")).toHaveLength(0);
          // The label stays readable: the link is neutralized, not swallowed.
          expect(root.textContent).toContain("the label");
        }
      }
    });
  }

  test("raw HTML from the model is sanitized under every plugin set", async () => {
    const source = [
      "<b>kept</b> <img src=x onerror=alert(1)> <script>alert(1)</script>",
      '<iframe src="https://example.test"></iframe> <svg onload=alert(1)></svg>',
      '<form action="javascript:alert(1)"><input name=q></form> <style>*{}</style>',
    ].join("\n\n");
    for (const config of RENDERER_CONFIGS) {
      const view = await mountAnswer(source, config.options);
      expect({ config: config.name, active: activeContent(view.root) }).toEqual(
        {
          config: config.name,
          active: [],
        },
      );
      // Safe formatting HTML is parsed, never shown as source text.
      expect(view.root.querySelector("b")?.textContent).toBe("kept");
      expect(view.root.textContent).not.toContain("<");
      await view.unmount();
    }
  });

  test("HTML a user typed renders as inert text", async () => {
    // The composer stores typed text as escaped HTML inside its own paragraphs.
    const source =
      "<p>&lt;script&gt;alert(1)&lt;/script&gt; and &lt;b&gt;bold&lt;/b&gt;</p>";
    for (const config of RENDERER_CONFIGS) {
      const view = await mountAnswer(source, config.options);
      expect({ config: config.name, text: view.root.textContent }).toEqual({
        config: config.name,
        text: "<script>alert(1)</script> and <b>bold</b>",
      });
      expect(view.root.querySelector("script, b")).toBeNull();
      await view.unmount();
    }
  });
});

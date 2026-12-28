import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  CHAT_RESOURCE_HREF_PREFIX,
  SKILL_REF_HREF_PREFIX,
} from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

/**
 * The stand-in a message shows while the Markdown renderer's chunk loads must
 * read as the renderer will: the same text, reference links as the same chip,
 * and never Markdown source or an internal href.
 */

const MAX_INLINES_PER_PARAGRAPH = 5;
const MAX_PARAGRAPHS = 3;
const AT_LEAST_ONE = 1;
const MAX_LABEL_PIECES = 4;

const word = fc.constantFrom(
  "alpha",
  "snake_case",
  "a*b",
  "Smlouva",
  "Čeština",
  "中文",
  "عربى",
  "(ID 2 035)",
);

// Writers escape every ASCII punctuation mark a label carries, as the
// composer and the API do for file names such as `podklad_ZK (v2).docx`.
const escapeLabel = (label: string) =>
  label.replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/gu, "\\$&");

const labelArbitrary = fc
  .array(
    fc.constantFrom(
      "podklad",
      "_",
      "ZK",
      " ",
      "(ID 2 035)",
      "[v2]",
      "*draft*",
      "Smlouva o úvěru",
      ".docx",
    ),
    { minLength: AT_LEAST_ONE, maxLength: MAX_LABEL_PIECES },
  )
  .map((pieces) => pieces.join(""))
  .filter((label) => label.trim() !== "");

const uuid = fc.uuid({ version: 7 });

const referenceLink = fc.oneof(
  fc
    .tuple(labelArbitrary, uuid, uuid)
    .map(
      ([label, matterId, entityId]) =>
        `[${escapeLabel(label)}](${CHAT_RESOURCE_HREF_PREFIX.entity}${matterId}:${entityId})`,
    ),
  labelArbitrary.map(
    (label) =>
      `[${escapeLabel(label)}](${SKILL_REF_HREF_PREFIX}contract-review)`,
  ),
);

const inline = fc.oneof(
  word,
  word.map((text) => `**${text}**`),
  word.map((text) => `_${text}_`),
  word.map((text) => `\`${text}\``),
  word.map((text) => `[${text}](https://example.test/page)`),
  word.map((text) => `\\_${text}\\_`),
  referenceLink,
  referenceLink.map((link) => `**${link}**`),
);

const messageArbitrary = fc
  .array(
    fc
      .array(inline, {
        minLength: AT_LEAST_ONE,
        maxLength: MAX_INLINES_PER_PARAGRAPH,
      })
      .map((parts) => parts.join(" ")),
    { minLength: AT_LEAST_ONE, maxLength: MAX_PARAGRAPHS },
  )
  .map((paragraphs) => paragraphs.join("\n\n"));

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const originalFetch = globalThis.fetch;
// Chips read their entity; a read that never settles keeps both renders on
// the same loading chip, so only what they draw from the text is compared.
const unsettledRead = Promise.withResolvers<Response>().promise;
globalThis.fetch = Object.assign(async () => unsettledRead, {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { MessageResponseFallback } = await import("./message");
const { MessageResponseImpl } = await import("./message-response");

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

const renderedText = async (content: ReactElement) => {
  const client = new QueryClient();
  clients.push(client);
  let container: HTMLElement | undefined;
  await act(async () => {
    container = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {content}
        </IntlProvider>
      </QueryClientProvider>,
    ).container;
  });
  // Hidden link descriptions ("Open in new tab") are not text the reader
  // sees, so only painted text is compared.
  for (const note of container?.querySelectorAll("[hidden], .sr-only") ?? []) {
    note.remove();
  }
  // Rendered blocks carry no whitespace between them in `textContent`,
  // while the fallback keeps the source's line breaks: compare the glyphs.
  const text = (container?.textContent ?? "").replace(/\s+/gu, "");
  const chips = [
    ...(container?.querySelectorAll("[data-chip-kind='reference']") ?? []),
  ].map((chip) => chip.textContent);
  await act(async () => {
    cleanup();
  });
  return { chips, text };
};

describe("MessageResponseFallback", () => {
  test("shows matter files sent in a message as chips, not their links", async () => {
    // Not `String.raw`: Bun rewrites its non-ASCII letters to `\u` escapes.
    const source =
      "Připrav novou smlouvu, vyjdi z [podklad\\_ZK\\_Smlouva o úvěru (ID 2 035)\\_v2.docx](#stella-entity=f5972355-6fa5-4053-a018-087f887503d5:01a0a9b8-f8a8-76d5-998e-e9bd63b94d09) a nového TS: [TS ZK\\_cl.docx](#stella-entity=f5972355-6fa5-4053-a018-087f887503d5:01a0a9b8-f8b1-719a-81fe-e27eddcb3a6c)";

    const fallback = await renderedText(
      <MessageResponseFallback className={undefined} source={source} />,
    );

    expect(fallback.chips).toHaveLength(2);
    expect(fallback.text).not.toContain("stella-entity");
    expect(fallback.text).not.toContain("\\_");
    expect(fallback).toEqual(
      await renderedText(<MessageResponseImpl>{source}</MessageResponseImpl>),
    );
  });

  test("message fallback reads as the rendered message", async () => {
    await assertProperty(
      "message fallback reads as the rendered message",
      fc.asyncProperty(messageArbitrary, async (source) => {
        const fallback = await renderedText(
          <MessageResponseFallback className={undefined} source={source} />,
        );
        expect(fallback.text).not.toContain("#stella-");
        expect(fallback).toEqual(
          await renderedText(
            <MessageResponseImpl>{source}</MessageResponseImpl>,
          ),
        );
      }),
      { numRuns: 40 },
    );
  });
});

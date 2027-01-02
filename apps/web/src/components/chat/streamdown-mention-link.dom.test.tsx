import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { ChatSourceCitationTarget } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { isFolioBlockId } = await import("@stll/folio-react");
const { CHAT_DOCUMENT_PASSAGE_MAX_CHARS, toChatSourceCitationHref } =
  await import("@stll/api-contract");
const { toSafeId } = await import("@/lib/safe-id");
const { DocumentIcon } = await import("@/components/document-icon");
const { CHIP_ICON_CLASS } = await import("@/components/chip-scale");
const { DOCX_MIME_TYPE, PDF_MIME_TYPE, PPTX_MIME_TYPE, XLSX_MIME_TYPE } =
  await import("@stll/api-contract/mime-types");
const { sourceCitationMimeType } = await import("./citation-file-type.logic");
const { StreamdownMentionLink } = await import("./streamdown-mention-link");
const { memoryAttributionOptions } =
  await import("@/components/chat/chat-memory-attribution");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const messages = (await import("@/i18n/langs/en.json")).default;

const USER = {
  activeOrganizationId: "org_1",
  email: "member@example.com",
  id: "user_1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const identity = {
  workspaceId: toSafeId<"workspace">("11111111-1111-4111-8111-111111111111"),
  entityId: toSafeId<"entity">("22222222-2222-4222-8222-222222222222"),
  entityVersionId: toSafeId<"entityVersion">(
    "33333333-3333-4333-8333-333333333333",
  ),
  fieldId: toSafeId<"field">("44444444-4444-4444-8444-444444444444"),
};

const docxTarget = {
  ...identity,
  type: "docx-folio",
  blockId: "seq-0007",
  text: "Termination clause",
} satisfies ChatSourceCitationTarget;
const pdfTarget = {
  ...identity,
  type: "pdf-bates",
  bates: "ABC000123",
  pageNumber: 4,
} satisfies ChatSourceCitationTarget;
const pdfPassageTarget = {
  ...identity,
  type: "pdf-passage",
  text: "Nájemné činí 15 000 Kč měsíčně",
} satisfies ChatSourceCitationTarget;

// One fixture per target kind: a kind added to the contract fails to
// typecheck here until it gets a fixture (and a mapping in the logic file).
const TARGETS = {
  "docx-folio": docxTarget,
  "pdf-bates": pdfTarget,
  "pdf-passage": pdfPassageTarget,
  "document-version": {
    ...identity,
    type: "document-version",
    mimeType: XLSX_MIME_TYPE,
  },
} satisfies {
  [K in ChatSourceCitationTarget["type"]]: Extract<
    ChatSourceCitationTarget,
    { type: K }
  >;
};

const CHIP_LABEL = "Cited passage";

const renderChip = (href: string, workspaceId?: string) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <p>
          <StreamdownMentionLink
            href={href}
            interactive
            workspaceId={workspaceId}
          >
            {CHIP_LABEL}
          </StreamdownMentionLink>
        </p>
      </IntlProvider>
    </QueryClientProvider>,
  );

const sharedGlyph = (mimeType: string): string => {
  const view = render(
    <DocumentIcon className={CHIP_ICON_CLASS.text} mimeType={mimeType} />,
  );
  const html = view.container.innerHTML;
  view.unmount();
  return html;
};

const chipGlyph = (container: HTMLElement): string => {
  const svg = container.querySelector("svg");
  if (svg === null) {
    throw new Error("chip rendered no icon");
  }
  return svg.outerHTML;
};

describe("inline citation chips draw the cited file's type", () => {
  test("every source citation kind maps to the file format it addresses", () => {
    expect(
      Object.fromEntries(
        Object.values(TARGETS).map((target) => [
          target.type,
          sourceCitationMimeType(target),
        ]),
      ),
    ).toEqual({
      "docx-folio": DOCX_MIME_TYPE,
      "pdf-bates": PDF_MIME_TYPE,
      "pdf-passage": PDF_MIME_TYPE,
      "document-version": XLSX_MIME_TYPE,
    });
  });

  test("a docx citation draws the shared Word glyph", () => {
    const view = renderChip(toChatSourceCitationHref(TARGETS["docx-folio"]));
    const glyph = chipGlyph(view.container);
    expect(glyph).toBe(sharedGlyph(DOCX_MIME_TYPE));
    expect(glyph).not.toBe(sharedGlyph("text/plain"));
  });

  test("a Bates citation draws the shared PDF glyph", () => {
    const view = renderChip(toChatSourceCitationHref(TARGETS["pdf-bates"]));
    expect(chipGlyph(view.container)).toBe(sharedGlyph(PDF_MIME_TYPE));
  });

  test("a cited version draws the glyph of its own file type", () => {
    const view = renderChip(
      toChatSourceCitationHref(TARGETS["document-version"]),
    );
    expect(chipGlyph(view.container)).toBe(sharedGlyph(XLSX_MIME_TYPE));
    expect(view.container.querySelector("button")?.textContent).toBe(
      CHIP_LABEL,
    );
  });

  test("a #folio block citation draws the shared Word glyph", () => {
    expect(isFolioBlockId("seq-0064")).toBe(true);
    const view = renderChip("#folio:seq-0064");
    expect(chipGlyph(view.container)).toBe(sharedGlyph(DOCX_MIME_TYPE));
  });

  test.each([
    ["xlsx-0123456789abcdef", XLSX_MIME_TYPE],
    ["pptx-0123456789abcdef", PPTX_MIME_TYPE],
  ])(
    "an office citation %s draws its format's shared glyph",
    (blockId, mime) => {
      const view = renderChip(
        `#office:${identity.entityId}:${identity.fieldId}:${blockId}`,
        identity.workspaceId,
      );
      expect(chipGlyph(view.container)).toBe(sharedGlyph(mime));
    },
  );

  test.each([
    ...Object.values(TARGETS).map((target) => [
      target.type,
      toChatSourceCitationHref(target),
    ]),
    ["folio", "#folio:seq-0064"],
  ])("the %s citation's file glyph stays decorative", (_kind, href) => {
    const view = renderChip(href);
    expect(
      view.container.querySelector("svg")?.getAttribute("aria-hidden"),
    ).toBe("true");
  });
});

describe("a document passage citation", () => {
  test.each(["matching", "stale"])(
    "focus previews only the cited PDF version (%s)",
    async (version) => {
      const requests: string[] = [];
      const previousFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL) => {
          const url = new Request(input).url;
          requests.push(url);
          if (url === "https://example.test/lease.pdf") {
            return new Response(
              await Bun.file(
                new URL(
                  "../../routes/dev/-components/fit-width.pdf",
                  import.meta.url,
                ),
              ).arrayBuffer(),
            );
          }
          if (url.includes("/files/")) {
            return Response.json({
              kind: "file",
              fileName: "Lease.pdf",
              mimeType: PDF_MIME_TYPE,
              presignedUrl: "https://example.test/lease.pdf",
            });
          }
          return Response.json({
            entityVersionId:
              version === "matching"
                ? identity.entityVersionId
                : "another-version",
            file: { mimeType: PDF_MIME_TYPE },
          });
        },
        { preconnect: () => undefined },
      );
      try {
        const view = renderChip(toChatSourceCitationHref(pdfPassageTarget));
        expect(requests).toEqual([]);
        const chip = view.container.querySelector("button");

        expect(chip?.textContent).toBe(CHIP_LABEL);
        expect(chip?.dataset["chipWrap"]).toBe("true");
        expect(chipGlyph(view.container)).toBe(sharedGlyph(PDF_MIME_TYPE));
        // One hint trigger: a second one on the label inside would take the
        // hover over the label, and the chip's own tooltip would never open.
        expect(chip?.dataset["slot"]).toBe("preview-card-trigger");
        expect(
          chip?.querySelector("[data-base-ui-tooltip-trigger]"),
        ).toBeNull();
        await act(async () => {
          chip?.focus();
          await Promise.resolve();
        });
        expect(
          await view.findByText(messages.chat.documentPassageCitation),
        ).toBeTruthy();
        if (version === "matching") {
          expect(await view.findByText("Lease.pdf")).toBeTruthy();
          expect(requests.at(-1)).toBe("https://example.test/lease.pdf");
        } else {
          await waitFor(() => expect(requests).toHaveLength(1));
          expect(view.getByText(pdfPassageTarget.text)).toBeTruthy();
        }
        expect(requests.at(0)).toContain(
          `/entity/${identity.entityId}/field/${identity.fieldId}/file`,
        );
      } finally {
        globalThis.fetch = previousFetch;
      }
    },
  );

  test("a quote the server could not verify renders as plain text", () => {
    const view = renderChip("#stella-unresolved-ref");

    expect(view.container.innerHTML).toBe(`<p><span>${CHIP_LABEL}</span></p>`);
  });

  test("a passage href past the quote bound is no citation", () => {
    const quote = "a".repeat(CHAT_DOCUMENT_PASSAGE_MAX_CHARS + 1);
    const view = renderChip(
      `#stella-source=pdf-passage:${identity.workspaceId}:${identity.entityId}:${identity.entityVersionId}:${identity.fieldId}:${quote}`,
    );

    expect(view.container.querySelector("button")).toBeNull();
    expect(view.container.textContent).toBe(CHIP_LABEL);
  });
});

// Reports every observed element visible as soon as it is observed.
class ImmediatelyVisibleObserver implements IntersectionObserver {
  readonly root: Element | Document | null = null;
  readonly rootMargin = "0px";
  readonly scrollMargin = "0px";
  readonly thresholds: readonly number[] = [0];
  private readonly callback: IntersectionObserverCallback;

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
  }

  observe(target: Element): void {
    const rect = new DOMRect(0, 0, 100, 24);
    this.callback(
      [
        {
          boundingClientRect: rect,
          intersectionRect: rect,
          intersectionRatio: 1,
          isIntersecting: true,
          rootBounds: null,
          target,
          time: performance.now(),
        },
      ],
      this,
    );
  }

  unobserve(): void {}

  disconnect(): void {}

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

test("an assistant link absent from the source store requests no site icon", async () => {
  const requests: string[] = [];
  const previousFetch = globalThis.fetch;
  const previousObserver = globalThis.IntersectionObserver;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      requests.push(new Request(input).url);
      return Response.json({ type: "no-icon" });
    },
    { preconnect: () => undefined },
  );
  globalThis.IntersectionObserver = ImmediatelyVisibleObserver;
  try {
    renderChip("https://encoded-data.attacker.example/page");
    await act(async () => {
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
    });
    expect(requests.filter((url) => url.includes("link-icons"))).toEqual([]);
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.IntersectionObserver = previousObserver;
  }
});

test("dot-relative markdown destinations stay clickable with their original href", () => {
  for (const href of ["./document.pdf", "../sources/decision"]) {
    const view = renderChip(href);
    expect(
      view.getByRole("link", { name: CHIP_LABEL }).getAttribute("href"),
    ).toBe(href);
    cleanup();
  }
});

describe("a bare URL as its own link text", () => {
  const url = "https://example.com/a/b?x=1";
  const renderBareUrl = (externalLinks: "citation" | "written") =>
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <p>
            <StreamdownMentionLink
              externalLinks={externalLinks}
              href={url}
              interactive={false}
            >
              {url}
            </StreamdownMentionLink>
          </p>
        </IntlProvider>
      </QueryClientProvider>,
    );

  test("shows the URL as written, path and query included, in a person's own message", () => {
    const link = renderBareUrl("written").getByRole("link");
    expect(link.textContent).toBe(url);
    expect(link.getAttribute("href")).toBe(url);
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("still shows the bare host as a citation chip in an assistant answer", () => {
    const view = renderBareUrl("citation");
    expect(view.container.textContent).toContain("example.com");
    expect(view.container.textContent).not.toContain("/a/b?x=1");
  });
});

test("a cell citation renders as a chip carrying its label", async () => {
  const { toChatCellCitationHref } = await import("@stll/api-contract");
  const view = renderChip(
    toChatCellCitationHref({
      workspaceId: identity.workspaceId,
      entityId: identity.entityId,
      propertyId: toSafeId<"property">("55555555-5555-4555-8555-555555555555"),
    }),
  );
  expect(view.container.textContent).toBe(CHIP_LABEL);
  expect(view.container.querySelector("a")).toBeNull();
  expect(view.container.querySelector("svg")).not.toBeNull();
});

describe("a memory citation", () => {
  const MEMORY_ID = "55555555-5555-4555-8555-555555555555";
  const memory = {
    id: MEMORY_ID,
    content: "Northstar is being sold in Q4.",
    kind: "fact",
    pinned: false,
    scope: "user",
    status: "active",
    workspaceId: null,
  };
  const renderCitation = (href: string, answer: () => Response) => {
    globalThis.fetch = Object.assign(async () => answer(), {
      preconnect: () => undefined,
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <AuthenticatedUserProvider user={USER}>
            <StreamdownMentionLink href={href} interactive>
              {CHIP_LABEL}
            </StreamdownMentionLink>
          </AuthenticatedUserProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    /** How the read of a memory went; undefined when none was made. */
    const read = () =>
      client
        .getQueryCache()
        .findAll({
          queryKey: memoryAttributionOptions(USER.id, MEMORY_ID).queryKey.slice(
            0,
            2,
          ),
        })
        .at(0)?.state.status;
    return { read, view };
  };
  const chip = (view: ReturnType<typeof render>) =>
    view.container.querySelector('[data-chip-kind="reference"]');

  test("a memory the viewer can read is a chip that opens it", async () => {
    const { view } = renderCitation(`#stella-memory=${MEMORY_ID}`, () =>
      Response.json(memory),
    );
    await waitFor(() => expect(chip(view)).not.toBeNull());
    const trigger = view.getByRole("button", { name: CHIP_LABEL });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(await view.findByText(memory.content)).toBeDefined();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(trigger);
    await waitFor(() =>
      expect(trigger.getAttribute("aria-expanded")).toBe("false"),
    );
  });

  test("an archived memory is its plain words", async () => {
    const { read, view } = renderCitation(`#stella-memory=${MEMORY_ID}`, () =>
      Response.json({ ...memory, status: "archived" }),
    );
    await waitFor(() => expect(read()).toBe("success"));
    expect(chip(view)).toBeNull();
    expect(view.container.textContent).toBe(CHIP_LABEL);
  });

  test("an invented, forgotten or walled memory is its plain words", async () => {
    const { read, view } = renderCitation(`#stella-memory=${MEMORY_ID}`, () =>
      Response.json({ message: "Memory not found" }, { status: 404 }),
    );
    await waitFor(() => expect(read()).toBe("error"));
    expect(chip(view)).toBeNull();
    expect(view.container.textContent).toBe(CHIP_LABEL);
    expect(view.container.querySelector("a")).toBeNull();
  });

  test("a link that names no memory is its plain words", () => {
    const { read, view } = renderCitation("#stella-memory=mem_1", () =>
      Response.json(memory),
    );
    expect(read()).toBeUndefined();
    expect(chip(view)).toBeNull();
    expect(view.container.querySelector("a")).toBeNull();
    expect(view.container.textContent).toBe(CHIP_LABEL);
  });
});

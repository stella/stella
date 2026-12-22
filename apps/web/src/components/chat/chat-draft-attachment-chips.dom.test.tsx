import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type {
  PreviewRequest,
  PreviewResponse,
} from "@/lib/pdf/pdf-preview-protocol";

GlobalRegistrator.register({ url: "http://localhost:3000/law" });

const PAGE_PNG = "data:image/png;base64,cGFnZQ==";
type PdfScenario =
  "draws" | "draws_until_cancelled" | "PASSWORD_REQUIRED" | "LOAD_FAILED";
let scenario: PdfScenario = "draws";
const previewCalls = { widths: new Array<number>(), terminated: 0 };

class PreviewWorker extends EventTarget {
  postMessage({ widthPx }: PreviewRequest) {
    previewCalls.widths.push(widthPx);
    if (scenario === "draws_until_cancelled") {
      return;
    }
    const data: PreviewResponse =
      scenario === "draws"
        ? {
            status: "drawn",
            width: widthPx,
            height: 1,
            pixels: new Uint8Array(widthPx * 4),
          }
        : { status: "error", code: scenario };
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  terminate() {
    previewCalls.terminated += 1;
  }
}

const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { ChatAttachmentChip, ChatDraftAttachmentChips } =
  await import("./chat-draft-attachment-chips");
const { THUMBNAIL_CARD_SIZE_PX } = await import("./chat-image-attachment");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { DOCX_MIME_TYPE, PDF_MIME_TYPE } =
  await import("@stll/api-contract/mime-types");
const en = (await import("@/i18n/langs/en.json")).default;
const cs = (await import("@/i18n/langs/cs.json")).default;
const ar = (await import("@/i18n/langs/ar.json")).default;

const locales = { en, cs, ar };

const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
const originalWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
const originalContext = HTMLCanvasElement.prototype.getContext;
beforeEach(() => {
  scenario = "draws";
  previewCalls.widths = [];
  previewCalls.terminated = 0;
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: PreviewWorker,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => ({
      createImageData: (width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData: () => undefined,
    }),
  });
  HTMLCanvasElement.prototype.toDataURL = () => PAGE_PNG;
});
afterEach(() => {
  cleanup();
  if (originalWorker) {
    Object.defineProperty(globalThis, "Worker", originalWorker);
  } else {
    Reflect.deleteProperty(globalThis, "Worker");
  }
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    writable: true,
    value: originalContext,
  });
  HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

for (const [locale, messages] of Object.entries(locales)) {
  test(`sent pasted text disclosure preserves exact text in ${locale}`, () => {
    const text =
      "\r\n  \t\r\n  První neprázdný řádek  \r\n\t<text> & العربية\n\n";
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale={locale} messages={messages}>
          <TooltipProvider>
            <div dir={locale === "ar" ? "rtl" : "ltr"}>
              <ChatAttachmentChip
                behavior={{ type: "sent" }}
                item={{ type: "pasted_text", id: "pasted", text }}
              />
            </div>
          </TooltipProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const expand = view.getByRole("button", {
      name: messages.chat.pastedText.expand,
    });
    const content = view.container.querySelector("pre");
    expect(content).not.toBeNull();
    expect(content?.hidden).toBe(true);
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(expand.getAttribute("aria-controls")).toBe(content?.id ?? null);
    expect(view.getByText("První neprázdný řádek").textContent).toBe(
      "  První neprázdný řádek  ",
    );
    expect(
      view.queryByRole("button", { name: messages.common.remove }),
    ).toBeNull();

    expand.focus();
    expect(document.activeElement).toBe(expand);
    expect(expand.tagName).toBe("BUTTON");
    fireEvent.click(expand);
    expect(content?.hidden).toBe(false);
    expect(content?.textContent).toBe(text);
    expect(content?.getAttribute("contenteditable")).toBeNull();
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(expand);

    fireEvent.click(
      view.getByRole("button", { name: messages.common.showLess }),
    );
    expect(content?.hidden).toBe(true);
    expect(content?.textContent).toBe(text);
  });
}

test("draft pasted text exposes separate expansion and removal actions", () => {
  const removed: string[] = [];
  const expanded: string[] = [];
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="cs" messages={cs}>
        <TooltipProvider>
          <ChatDraftAttachmentChips
            files={[
              { type: "pasted_text", id: "pasted", text: "\nText k vložení\n" },
              {
                type: "file",
                id: "file",
                filename: "podání.txt",
                mimeType: "text/plain",
                file: new File(["podání"], "podání.txt", {
                  type: "text/plain",
                }),
              },
            ]}
            onExpand={(id) => {
              expanded.push(id);
            }}
            onRemove={(id) => {
              removed.push(id);
            }}
          />
        </TooltipProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const expand = view.getByRole("button", { name: "Zobrazit v textovém poli" });
  expand.focus();
  expect(document.activeElement).toBe(expand);
  expect(expand.tagName).toBe("BUTTON");
  fireEvent.click(expand);
  expect(expanded).toEqual(["pasted"]);
  expect(removed).toEqual([]);
  const remove = view.getAllByRole("button", { name: cs.common.remove });
  expect(remove).toHaveLength(2);
  for (const button of remove) {
    fireEvent.click(button);
  }
  expect(removed).toEqual(["pasted", "file"]);
  expect(expanded).toEqual(["pasted"]);
});

test("whitespace-only pasted text has a translated title", () => {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={en}>
        <TooltipProvider>
          <ChatAttachmentChip
            behavior={{ type: "sent" }}
            item={{ type: "pasted_text", id: "blank", text: " \r\n\t\n" }}
          />
        </TooltipProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  expect(view.getByText(en.chat.pastedText.title)).toBeDefined();
});

test("draft image attachments render a thumbnail preview, start no PDF worker and revoke their object URL on unmount", async () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const revoked: string[] = [];
  const removed: string[] = [];

  URL.createObjectURL = () => "blob:draft-image-preview";
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };

  try {
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={en}>
          <TooltipProvider>
            <ChatDraftAttachmentChips
              files={[
                {
                  type: "file",
                  id: "img-1",
                  filename: "CleanShot 2026-11-23.png",
                  mimeType: "image/png",
                  file: new File(["png"], "CleanShot 2026-11-23.png", {
                    type: "image/png",
                  }),
                },
                {
                  type: "file",
                  id: "doc-1",
                  filename: "brief.docx",
                  mimeType: DOCX_MIME_TYPE,
                  file: new File(["docx"], "brief.docx", {
                    type: DOCX_MIME_TYPE,
                  }),
                },
              ]}
              onExpand={() => undefined}
              onRemove={(id) => {
                removed.push(id);
              }}
            />
          </TooltipProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    const previewImg = view.getByAltText("CleanShot 2026-11-23.png");
    expect(previewImg.getAttribute("src")).toBe("blob:draft-image-preview");
    expect(
      view.container.querySelector('[data-attachment-thumbnail-card="image"]'),
    ).not.toBeNull();
    expect(view.getByText("brief.docx")).toBeDefined();
    expect(previewCalls.widths).toHaveLength(0);

    const removeButtons = view.getAllByRole("button", {
      name: en.common.remove,
    });
    expect(removeButtons).toHaveLength(2);
    const imageRemove = removeButtons.at(0);
    if (imageRemove === undefined) {
      throw new Error("Expected remove button for draft image");
    }
    fireEvent.click(imageRemove);
    expect(removed).toEqual(["img-1"]);

    view.unmount();
    // The shared URL is revoked a microtask after its last holder lets go.
    expect(revoked).toEqual([]);
    await Promise.resolve();
    expect(revoked).toEqual(["blob:draft-image-preview"]);
  } finally {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

const LEASE_PDF_NAME = "Nájemní smlouva Vinohradská 1842.pdf";
const leasePdf = {
  type: "file",
  id: "pdf-1",
  filename: LEASE_PDF_NAME,
  mimeType: PDF_MIME_TYPE,
  file: new File(["%PDF-1.7"], LEASE_PDF_NAME, { type: PDF_MIME_TYPE }),
} as const;

const renderDraftPdf = () => {
  const removed: string[] = [];
  const captured: unknown[] = [];
  const analytics = {
    ...noopAnalytics,
    captureError: (error: unknown) => {
      captured.push(error);
    },
  };
  const queryClient = new QueryClient();
  const Providers = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <AnalyticsContext value={analytics}>
        <IntlProvider locale="en" messages={en}>
          <TooltipProvider>{children}</TooltipProvider>
        </IntlProvider>
      </AnalyticsContext>
    </QueryClientProvider>
  );
  const view = render(
    <Providers>
      <ChatDraftAttachmentChips
        files={[leasePdf]}
        onExpand={() => undefined}
        onRemove={(id) => {
          removed.push(id);
        }}
      />
    </Providers>,
  );
  return { captured, removed, view };
};

test("a draft PDF shows its first page on a card with the format's tag", async () => {
  const { captured, removed, view } = renderDraftPdf();

  const page = await view.findByAltText(LEASE_PDF_NAME);
  expect(page.getAttribute("src")).toBe(PAGE_PNG);
  // Drawn as wide as the card in device pixels, once.
  expect(previewCalls.widths).toEqual([
    THUMBNAIL_CARD_SIZE_PX * window.devicePixelRatio,
  ]);
  expect(previewCalls.terminated).toBe(1);
  expect(
    view.container.querySelector('[data-attachment-thumbnail-card="pdf"]'),
  ).not.toBeNull();
  expect(view.getByText("PDF")).toBeDefined();
  expect(view.getByRole("button", { name: LEASE_PDF_NAME })).toBeDefined();
  expect(view.container.querySelector('[data-chip-kind="file"]')).toBeNull();
  expect(captured).toEqual([]);

  fireEvent.click(view.getByRole("button", { name: en.common.remove }));
  expect(removed).toEqual(["pdf-1"]);
});

test("a draft PDF whose first page cannot be drawn keeps its chip and reports why", async () => {
  scenario = "LOAD_FAILED";
  const { captured, removed, view } = renderDraftPdf();

  await waitFor(() => {
    expect(
      view.container.querySelector('[data-chip-kind="file"]') !== null,
    ).toBe(true);
  });
  expect(view.getByText(LEASE_PDF_NAME)).toBeDefined();
  expect(view.queryByAltText(LEASE_PDF_NAME)).toBeNull();
  expect(previewCalls.terminated).toBe(1);
  expect(captured).toHaveLength(1);
  expect(captured.at(0)).toMatchObject({ code: "LOAD_FAILED" });

  fireEvent.click(view.getByRole("button", { name: en.common.remove }));
  expect(removed).toEqual(["pdf-1"]);
});

test("a password-protected draft PDF keeps its chip without reporting a failure", async () => {
  scenario = "PASSWORD_REQUIRED";
  const { captured, view } = renderDraftPdf();

  await waitFor(() => {
    expect(
      view.container.querySelector('[data-chip-kind="file"]') !== null,
    ).toBe(true);
  });
  expect(previewCalls.terminated).toBe(1);
  expect(captured).toEqual([]);
});

test("a draft PDF removed while its page is drawn terminates its preview worker", async () => {
  scenario = "draws_until_cancelled";
  const { captured, view } = renderDraftPdf();

  await waitFor(() => {
    expect(previewCalls.widths).toHaveLength(1);
  });
  expect(previewCalls.terminated).toBe(0);
  view.unmount();

  await waitFor(() => {
    expect(previewCalls.terminated).toBe(1);
  });
  expect(captured).toEqual([]);
});

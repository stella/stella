import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { REVIEW_EXPORT_FORMATS } from "@stll/api-contract/document-review";
import { ZipArchive } from "@stll/docx-core/zip";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { fileLinkAnswer } from "@/__fixtures__/file-link-answer";
import type { CounterpartyExportTarget } from "@/components/inspector/review-export-menu";
import type { DownloadQuestion } from "@/lib/files/word-download";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });
const { downloadDocxFixture, downloadedDocumentXml, observeDocumentDownloads } =
  await import("@/testing/download-docx.test-fixtures");
const { observeDownloads } =
  await import("@/testing/browser-download.test-fixtures");
const { registerDownloadVisit } = await import("@/lib/files/word-download");
const { readWordDownload } = await import("@/lib/files/read-word-download");
const { useActiveDocxStore } =
  await import("@/components/ai-suggestions/active-docx-store");
const originalFetch = globalThis.fetch;
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ToastProvider } = await import("@stll/ui/toast");
const messages = (await import("@/i18n/langs/en.json")).default;
const { ReviewExportMenu } =
  await import("@/components/inspector/review-export-menu");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const MATTER = "00000000-0000-4000-8000-000000000081";
const RUN = "00000000-0000-4000-8000-000000000082";
const FIELD = "00000000-0000-4000-8000-000000000083";
const STORED_FILE = "https://storage.stella.test/file";
const EXPORT = `/v1/workspaces/${MATTER}/document-reviews/runs/${RUN}/export`;
// `Required` makes a new field, optional ones included, fail typecheck here:
// it may describe the document, never what the review found.
const CONTRACT = {
  fileFieldId: FIELD,
  fileName: "Lease agreement.pdf",
} as const satisfies Required<CounterpartyExportTarget>;

/** Opens the menu against a fake API that serves a contract and a memo. */
const openMenu = (
  counterparty: CounterpartyExportTarget | null,
  refusal?: Response | Promise<Response>,
) => {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { url } = new Request(input, init);
      const { pathname, search } = new URL(url);
      requests.push(url === STORED_FILE ? url : `${pathname}${search}`);
      if (refusal !== undefined) {
        return (await refusal).clone();
      }
      if (url === STORED_FILE) {
        return new Response("the contract");
      }
      if (pathname === EXPORT) {
        return new Response("the internal memo", {
          headers: {
            "Content-Disposition": 'attachment; filename="Lease issues.out"',
          },
        });
      }
      return Response.json(
        fileLinkAnswer({
          fileName: CONTRACT.fileName,
          mimeType: "application/pdf",
          presignedUrl: STORED_FILE,
        }),
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ToastProvider closeLabel="Close">
        <ReviewExportMenu
          counterparty={counterparty}
          runId={RUN}
          trigger="labelled"
          workspaceId={MATTER}
        />
      </ToastProvider>
    </IntlProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: "Export" }));
  return { requests, view };
};

test("the counterparty gets the reviewed document's own bytes, and nothing is read from the review", async () => {
  using downloads = observeDocumentDownloads();
  const { requests, view } = openMenu(CONTRACT);

  fireEvent.click(
    await view.findByRole("menuitem", { name: "Download for counterparty" }),
  );
  await waitFor(() => expect(downloads.clicks).toHaveLength(1));

  expect(await downloads.singleBlob("Lease agreement.pdf").text()).toBe(
    "the contract",
  );
  expect(requests).toEqual([
    `/v1/files/${MATTER}/url/${FIELD}?purpose=download`,
    STORED_FILE,
  ]);
});

test("a contract being edited goes to the counterparty as on the screen, after the question about its changes", async () => {
  const shown = await downloadDocxFixture("Agreed wording");
  const zip = await ZipArchive.read(shown);
  const body = await zip.entry("word/document.xml")?.text();
  const change = `<w:p><w:ins w:id="7" w:author="Reviewer" w:date="2026-01-05T10:00:00Z"><w:r><w:t>Still open</w:t></w:r></w:ins></w:p>`;
  zip.set(
    "word/document.xml",
    (body ?? panic("The fixture has no body")).replace(
      "</w:body>",
      () => `${change}</w:body>`,
    ),
  );
  const { buffer } = await zip.generate();
  const { registerEditor, unregisterEditor } = useActiveDocxStore.getState();
  const token = registerEditor("document", FIELD, {
    editorRef: { current: null },
    readDownload: async () => Result.ok({ type: "screen", buffer }),
    requestEditMode: async () => panic("Unexpected edit request"),
    editable: true,
  });
  using downloads = observeDownloads();
  const questions: DownloadQuestion[] = [];
  const close = registerDownloadVisit(
    (question) => {
      if (question) {
        questions.push(question);
      }
    },
    () => panic("The file could not be checked"),
    readWordDownload,
  );
  try {
    const { requests, view } = openMenu({
      ...CONTRACT,
      fileName: "Lease agreement.docx",
    });
    fireEvent.click(
      await view.findByRole("menuitem", { name: "Download for counterparty" }),
    );
    await waitFor(() => expect(questions).toHaveLength(1));
    expect(downloads.clicks).toHaveLength(0);
    questions.at(0)?.answer(true);
    await waitFor(() => expect(downloads.clicks).toHaveLength(1));

    const xml = await downloadedDocumentXml(
      downloads.singleBlob("Lease agreement.docx"),
    );
    expect(xml).toContain("Agreed wording");
    expect(xml).toContain("Still open");
    // The server allows and records it; its stored file is not read.
    expect(requests).toEqual([
      `/v1/files/${MATTER}/url/${FIELD}?purpose=download`,
    ]);
  } finally {
    close();
    unregisterEditor("document", FIELD, token);
  }
});

const FORMAT_ITEMS = {
  xlsx: { format: "xlsx", item: "Excel (.xlsx)" },
  docx: { format: "docx", item: "Word (.docx)" },
  csv: { format: "csv", item: "CSV" },
} as const satisfies {
  [Format in (typeof REVIEW_EXPORT_FORMATS)[number]]: {
    format: Format;
    item: string;
  };
};

test.each(Object.values(FORMAT_ITEMS))(
  "$item downloads the internal memo of this review under the server's name",
  async ({ format, item }) => {
    using downloads = observeDocumentDownloads();
    const { requests, view } = openMenu(CONTRACT);

    fireEvent.click(await view.findByRole("menuitem", { name: item }));
    await waitFor(() => expect(downloads.clicks).toHaveLength(1));

    expect(await downloads.singleBlob("Lease issues.out").text()).toBe(
      "the internal memo",
    );
    expect(requests).toEqual([`${EXPORT}?format=${format}`]);
  },
);

test.each(["Excel (.xlsx)", "Download for counterparty"])(
  "while %s is being prepared no other export can start",
  async (chosen) => {
    const answer = Promise.withResolvers<Response>();
    const { requests, view } = openMenu(CONTRACT, answer.promise);
    const other = await view.findByRole("menuitem", { name: "CSV" });

    fireEvent.click(view.getByRole("menuitem", { name: chosen }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(other.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(other);
    expect(requests).toHaveLength(1);

    answer.resolve(Response.json({ message: "Refused" }, { status: 500 }));
    await waitFor(() => expect(isDisabledControl(other)).toBe(false));
  },
);

test("without a loaded document the counterparty item is off and says what to do", async () => {
  const { requests, view } = openMenu(null);

  const item = await view.findByRole("menuitem", {
    name: "Download for counterparty",
  });
  expect(item.getAttribute("aria-disabled")).toBe("true");
  view.getByText("Open the document to export it");
  fireEvent.click(item);
  expect(requests).toEqual([]);
});

test.each([
  { item: "Excel (.xlsx)", notice: /^Export failed/u },
  {
    item: "Download for counterparty",
    notice: /^Could not export the document/u,
  },
])(
  "a refused $item says so, saves nothing and can be tried again",
  async ({ item, notice }) => {
    using downloads = observeDocumentDownloads();
    const { view } = openMenu(
      CONTRACT,
      Response.json({ message: "Refused" }, { status: 500 }),
    );

    const choice = await view.findByRole("menuitem", { name: item });
    fireEvent.click(choice);

    await view.findByText(notice);
    expect(downloads.clicks).toEqual([]);
    await waitFor(() => expect(isDisabledControl(choice)).toBe(false));
  },
);

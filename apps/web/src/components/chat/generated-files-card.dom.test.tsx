import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { serveStoredFile } from "@/__fixtures__/storage-link-fixture";
import type { ChatAttachmentPart } from "@/components/chat/chat-ui-tools-types";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

// A DOM for this file only; everything that touches it loads afterwards.
GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const { downloadDocxFixture, downloadedDocumentXml, observeDocumentDownloads } =
  await import("@/testing/download-docx.test-fixtures");

const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "http://localhost:3001");

const originalFetch = globalThis.fetch;

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { chatFileDocumentsOptions } =
  await import("@/features/chat/chat-file-documents-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { toSafeId } = await import("@/lib/safe-id");
const { GeneratedFilesCard } =
  await import("@/components/chat/generated-files-card");
const {
  chatMessageFilesZipUrl,
  parseDownloadFileName,
  savedFileName,
  splitFileNameForTruncation,
} = await import("@/components/chat/generated-files-card.logic");
const { apiFileUrl, USER_FILE_RENDITION } =
  await import("@/lib/files/api-file-source");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  mock.restore();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

type RenderCardOptions = {
  parts: readonly ChatAttachmentPart[];
  messageId?: string;
  threadId?: string;
};

const USER = {
  activeOrganizationId: "org-fixture",
  id: "user-fixture",
  email: "member@example.test",
  image: null,
  name: "Fixture member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

/** The card in a chat that saved none of its files; it reads nothing more. */
const renderCard = ({ messageId, parts, threadId }: RenderCardOptions) => {
  const client = new QueryClient();
  const chat =
    threadId === undefined
      ? undefined
      : {
          activeOrganizationId: "org-fixture",
          threadRef: {
            scope: "global" as const,
            threadId: toSafeId<"chatThread">(threadId),
          },
        };
  client.setQueryDefaults(roleOptions.queryKey, { staleTime: Infinity });
  client.setQueryData(roleOptions.queryKey, "owner");
  if (chat !== undefined) {
    client.setQueryData(
      chatFileDocumentsOptions({ ...chat, userId: USER.id }).queryKey,
      {
        type: "complete",
        documents: [],
      },
    );
  }
  return render(
    <IntlProvider locale="en" messages={messages}>
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <AuthenticatedUserProvider user={USER}>
            <TooltipProvider>
              <GeneratedFilesCard
                chat={chat}
                messageId={messageId}
                parts={parts}
              />
            </TooltipProvider>
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};

const docxPart = (
  id: string,
  filename: string,
  sizeBytes?: number,
): ChatAttachmentPart => ({
  type: "document",
  source: {
    type: "url",
    value: `stella://file::${id}`,
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  },
  metadata: {
    filename,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
  },
});

const pdfPart = (
  id: string,
  filename: string,
  sizeBytes?: number,
): ChatAttachmentPart => ({
  type: "document",
  source: {
    type: "url",
    value: `stella://file::${id}`,
    mimeType: "application/pdf",
  },
  metadata: {
    filename,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
  },
});

describe("generated-files-card pure helpers", () => {
  test("splitFileNameForTruncation preserves extensions and keeps leading-dot names intact", () => {
    expect(splitFileNameForTruncation("lease-agreement-v2.docx")).toEqual({
      stem: "lease-agreement-v2",
      extension: ".docx",
    });
    expect(splitFileNameForTruncation(".gitignore")).toEqual({
      stem: ".gitignore",
      extension: "",
    });
    expect(splitFileNameForTruncation("memorandum")).toEqual({
      stem: "memorandum",
      extension: "",
    });
  });

  test("savedFileName ends every file with its format", () => {
    expect(savedFileName("Příloha č. 1", PDF_MIME_TYPE)).toBe(
      "Příloha č. 1.pdf",
    );
    expect(savedFileName("Lease v1.2", DOCX_MIME_TYPE)).toBe("Lease v1.2.docx");
    expect(savedFileName("Übersicht.PDF", PDF_MIME_TYPE)).toBe("Übersicht.PDF");
    expect(savedFileName("notes.md", "text/plain")).toBe("notes.md");
    expect(savedFileName("data", "application/x-unknown")).toBe("data");
  });

  test("parseDownloadFileName reads UTF-8 filename* and plain filename headers", () => {
    expect(
      parseDownloadFileName(
        "attachment; filename=\"fallback.zip\"; filename*=UTF-8''Lease%20Review-2026-04-15.zip",
        "stella-files.zip",
      ),
    ).toBe("Lease Review-2026-04-15.zip");
    expect(
      parseDownloadFileName(
        'attachment; filename="court-filing-2026-04-15.zip"',
        "stella-files.zip",
      ),
    ).toBe("court-filing-2026-04-15.zip");
    expect(parseDownloadFileName(null, "stella-files.zip")).toBe(
      "stella-files.zip",
    );
  });
});

describe("GeneratedFilesCard", () => {
  test.each(["name", "download"])(
    "a single Word file keeps its metadata and downloads once from its %s",
    async (control) => {
      using downloads = observeDocumentDownloads();
      const lease = await downloadDocxFixture("The lease expires in June.");
      await using stored = serveStoredFile({
        body: lease,
        contentType: DOCX_MIME_TYPE,
      });
      globalThis.fetch = Object.assign(stored.answer, {
        preconnect: originalFetch.preconnect,
      });

      const view = renderCard({
        parts: [docxPart("file_lease_1", "lease-agreement.docx", 525_000)],
        threadId: "thread_lease",
        messageId: "msg_lease",
      });

      expect(view.getByText("1 file created")).toBeTruthy();
      expect(view.getByText(/Word document · 525 kB/u)).toBeTruthy();

      const expectedContentUrl = apiFileUrl({
        type: "user_file",
        fileId: "file_lease_1",
        rendition: USER_FILE_RENDITION.content,
      });
      const openLink = view.getByRole("button", {
        name: "lease-agreement.docx",
      });
      expect(openLink.hasAttribute("href")).toBe(false);
      expect(openLink.querySelector("bdi")?.textContent).toBe(
        "lease-agreement.docx",
      );

      fireEvent.click(
        control === "name"
          ? openLink
          : view.getByRole("button", { name: "Download all" }),
      );
      const file = await waitFor(() =>
        downloads.singleBlob("lease-agreement.docx"),
      );
      expect(file.type).toBe(DOCX_MIME_TYPE);
      expect(await downloadedDocumentXml(file)).toContain(
        "The lease expires in June.",
      );
      expect(stored.requests).toHaveLength(2);
      expect(stored.requests.at(0)).toMatchObject({
        url: `${expectedContentUrl}?delivery=link`,
        credentials: "include",
      });
      expect(stored.requests.at(1)).toEqual(stored.storageRequest);
    },
  );

  test("saves a file whose title has no ending under its format's", async () => {
    using downloads = observeDocumentDownloads();
    await using stored = serveStoredFile({
      body: "%PDF-1.7",
      contentType: PDF_MIME_TYPE,
    });
    globalThis.fetch = Object.assign(stored.answer, {
      preconnect: originalFetch.preconnect,
    });
    const view = renderCard({ parts: [pdfPart("file_1", "Übersicht")] });

    fireEvent.click(view.getByRole("button", { name: "Download all" }));

    await waitFor(() => downloads.singleBlob("Übersicht.pdf"));
  });

  test("triggers bulk files.zip download when multiple files are present", async () => {
    const requestedUrls: string[] = [];
    using downloads = observeDocumentDownloads();
    const zip = new ZipArchive();
    zip.set(
      "lease-agreement.docx",
      new Uint8Array(await downloadDocxFixture("Lease agreement")),
    );
    zip.set(
      "court-filing.docx",
      new Uint8Array(await downloadDocxFixture("Court record")),
    );
    const archive = await zip.generate({ compression: "store" });
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        requestedUrls.push(
          input instanceof Request ? input.url : String(input),
        );
        return new Response(archive, {
          status: 200,
          headers: {
            "content-type": "application/zip",
            "content-disposition":
              'attachment; filename="Lease Review-2026-04-15.zip"',
          },
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = renderCard({
      parts: [
        docxPart("file_1", "lease-agreement.docx", 120_000),
        docxPart("file_2", "court-filing.docx", 84_000),
      ],
      threadId: "thread_99",
      messageId: "msg_42",
    });

    expect(view.getByText("2 files created")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Download all" }));
    const file = await waitFor(() =>
      downloads.singleBlob("Lease Review-2026-04-15.zip"),
    );
    expect(file.type).toBe("application/zip");
    const saved = await ZipArchive.read(await file.arrayBuffer());
    expect(saved.paths().toSorted()).toEqual([
      "court-filing.docx",
      "lease-agreement.docx",
    ]);
    expect(await file.arrayBuffer()).toEqual(archive.buffer);
    expect(requestedUrls).toEqual([
      chatMessageFilesZipUrl("thread_99", "msg_42"),
    ]);
  });

  test("collapses more than 5 files behind a Show more toggle", () => {
    const parts = [
      docxPart("file_1", "lease-agreement.docx"),
      pdfPart("file_2", "court-filing.pdf"),
      docxPart("file_3", "affidavit.docx"),
      pdfPart("file_4", "exhibit-a.pdf"),
      docxPart("file_5", "cover-letter.docx"),
      pdfPart("file_6", "annex-1.pdf"),
      pdfPart("file_7", "annex-2.pdf"),
    ];

    const view = renderCard({
      parts,
      threadId: "thread_many",
      messageId: "msg_many",
    });

    expect(view.getByText("7 files created")).toBeTruthy();
    expect(view.queryByText("annex-1")).toBeNull();

    const toggle = view.getByRole("button", { name: "Show 2 more" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    // The row that folds the list back is a list item too, but not a file.
    const fold = view.getByRole("button", { name: "Show less" });
    const rows = view.getAllByRole("listitem");
    expect(rows.filter((row) => !row.contains(fold))).toHaveLength(7);
    expect(rows.at(-1)?.contains(fold)).toBe(true);
    expect(view.getByText("annex-2")).toBeTruthy();
  });

  test("renders unavailable files muted and disabled without download actions", () => {
    const expiredPart: ChatAttachmentPart = {
      type: "document",
      source: {
        type: "url",
        value: "https://expired.invalid/deleted.pdf",
        mimeType: "application/pdf",
      },
      metadata: {
        filename: "expired-filing.pdf",
      },
    };

    const view = renderCard({
      parts: [expiredPart],
      threadId: "thread_expired",
      messageId: "msg_expired",
    });

    expect(view.getByText("Unavailable")).toBeTruthy();
    expect(
      view.container.querySelector('[aria-disabled="true"]'),
    ).not.toBeNull();
    expect(view.queryByRole("link")).toBeNull();
    expect(view.queryByRole("button", { name: "Download all" })).toBeNull();
    expect(view.queryByRole("button", { name: "Download" })).toBeNull();
  });
});

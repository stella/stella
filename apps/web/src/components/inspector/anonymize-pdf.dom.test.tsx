import type { PropsWithChildren } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
// Happy DOM has no module worker. Feed the same PDF bytes through Darkline in-process.
const geometry = await import("@/lib/anonymize/pdf-anonymization-geometry");
const { extractFixtureBytes } =
  await import("@/lib/anonymize/pdf-anonymization.fixture");
const { useFileAnonymizationPipeline } = await import("./anonymize-pdf");
const { useInspectorAnonymizationStore } =
  await import("./inspector-anonymization-store");
const { downloadAnonymizedFile } = await import("./anonymized-file-download");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { ClientOperationError } = await import("@/lib/errors/client");
const { AnonymizedExportNoTextError } =
  await import("@/lib/pdf/anonymized-export-errors");
const { documentMaskOptions } =
  await import("@/lib/workspaces/queries/document-mask");
const { anonymizationTermsOptions } =
  await import("@/lib/workspaces/queries/anonymization-terms");
const { anonymizationAllowlistOptions } =
  await import("@/lib/workspaces/queries/anonymization-allowlist");

beforeEach(() => {
  spyOn(geometry, "extractPdfAnonymizationText").mockImplementation(
    extractFixtureBytes,
  );
  useInspectorAnonymizationStore.setState({
    anonymizationPipelineStatusByFieldId: {},
    anonymizationRetryByFieldId: {},
  });
});
afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

for (const failedRead of ["terms", "allowlist", "both"]) {
  test(`the PDF pipeline resumes after ${failedRead} policy recovery`, async () => {
    const workspaceId = "019e7000-0000-7000-8000-000000000002";
    const fieldId = `policy-recovery-${failedRead}`;
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, retryOnMount: false, refetchOnMount: false },
      },
    });
    client.setQueryData(
      documentMaskOptions({ workspaceId, fieldId }).queryKey,
      { matches: [], textSha256: null },
    );
    const terms = anonymizationTermsOptions(workspaceId);
    const allowlist = anonymizationAllowlistOptions({
      workspaceId,
      entityId: null,
    });
    client.setQueryData(terms.queryKey, { entries: [] });
    client.setQueryData(allowlist.queryKey, { entries: [] });
    for (const options of failedRead === "both"
      ? [terms, allowlist]
      : [failedRead === "terms" ? terms : allowlist]) {
      const query = client.getQueryCache().find({ queryKey: options.queryKey });
      if (!query) {
        panic("Policy fixture has no cached query");
      }
      query.setState({
        status: "error",
        data: undefined,
        error: new ClientOperationError({
          action: "policy-read",
          message: "Policy unavailable",
        }),
      });
    }
    const runPipeline = mock(async () => {
      await Promise.resolve();
      return Result.ok("complete" as const);
    });
    const Wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const hook = renderHook(
      () =>
        useFileAnonymizationPipeline({
          enabled: true,
          fieldId,
          workspaceId,
          entityId: null,
          runPipeline,
        }),
      { wrapper: Wrapper },
    );
    expect(runPipeline).toHaveBeenCalledTimes(0);
    await act(async () => {
      client.setQueryData(terms.queryKey, { entries: [] });
      await Promise.resolve();
    });
    if (failedRead !== "terms") {
      expect(runPipeline).toHaveBeenCalledTimes(0);
    }
    await act(async () => {
      client.setQueryData(allowlist.queryKey, { entries: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(runPipeline).toHaveBeenCalledTimes(1));
    expect(
      useInspectorAnonymizationStore.getState()
        .anonymizationPipelineStatusByFieldId[fieldId],
    ).not.toBe("error");
    hook.unmount();
    client.clear();
  });
}

const WORKSPACE_ID = "019e7000-0000-7000-8000-000000000002";

const servePrintPdf = (respond: () => Promise<Response>) =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const path = new URL(new Request(input).url).pathname;
        if (path.includes("/document-mask/")) {
          return Response.json({ matches: [], textSha256: null });
        }
        if (path.includes("/print-pdf/")) {
          return await respond();
        }
        if (
          path.endsWith("/anonymization-terms") ||
          path.endsWith("/anonymization-allowlist")
        ) {
          return Response.json({ entries: [] });
        }
        return panic("Unexpected preview request");
      },
      { preconnect: () => undefined },
    ),
  );

const serveScan = async () => {
  const { PDF } = await import("@libpdf/core");
  const pdf = PDF.create();
  pdf.addPage({ size: "letter" });
  const bytes = await pdf.save();
  return servePrintPdf(async () => new Response(Uint8Array.from(bytes)));
};

const renderPipeline = (fieldId: string) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const hook = renderHook(
    () =>
      useFileAnonymizationPipeline({
        enabled: true,
        fieldId,
        workspaceId: WORKSPACE_ID,
        entityId: null,
      }),
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  return {
    refreshExceptions: async () => {
      await act(async () => {
        await client.invalidateQueries({
          queryKey: anonymizationAllowlistOptions({
            workspaceId: WORKSPACE_ID,
            entityId: null,
          }).queryKey,
        });
      });
    },
    status: () =>
      useInspectorAnonymizationStore.getState()
        .anonymizationPipelineStatusByFieldId[fieldId],
    close: () => {
      hook.unmount();
      client.clear();
    },
  };
};

test("a PDF without text is a status of its own and is not reported", async () => {
  const fetched = await serveScan();
  const captureError = spyOn(getAnalytics(), "captureError");
  useInspectorAnonymizationStore
    .getState()
    .publishAnonymizationMatches("scan", {
      totalMatches: 1,
      countByCanonical: new Map([["Earlier match", 1]]),
      labelByCanonical: new Map(),
    });
  const pipeline = renderPipeline("scan");
  try {
    await waitFor(() => expect(pipeline.status()).toBe("no-text"));
    expect(
      useInspectorAnonymizationStore.getState().anonymizationMatchesByFieldId,
    ).not.toHaveProperty("scan");
    expect(captureError).not.toHaveBeenCalled();
  } finally {
    pipeline.close();
    captureError.mockRestore();
    fetched.mockRestore();
  }
});

test("a PDF that cannot be read stays a reported failure", async () => {
  const fetched = servePrintPdf(
    async () => new Response("not a PDF", { status: 200 }),
  );
  const captureError = spyOn(getAnalytics(), "captureError");
  const pipeline = renderPipeline("unreadable");
  try {
    await waitFor(() => expect(pipeline.status()).toBe("error"));
    await waitFor(() => expect(captureError).toHaveBeenCalled());
  } finally {
    pipeline.close();
    captureError.mockRestore();
    fetched.mockRestore();
  }
});

test("the anonymized copy of a PDF without text is refused as that", async () => {
  const fetched = await serveScan();
  try {
    const download = await downloadAnonymizedFile({
      workspaceId: WORKSPACE_ID,
      fieldId: "scan",
      entityId: null,
      manualRedaction: null,
    });
    expect(
      download.isErr() && AnonymizedExportNoTextError.is(download.error),
    ).toBe(true);
  } finally {
    fetched.mockRestore();
  }
});

test.each(["completed", "pending"])(
  "the PDF preview restores a policy after its first scan was %s",
  async (phase) => {
    const fieldId = `snapshot-${phase}`;
    const { getCachedAnonymization } =
      await import("@/lib/pdf/anonymization-cache");
    const { clearAnonymization } = await import("./anonymize-pdf");
    const release = Promise.withResolvers<undefined>();
    const { PDF } = await import("@libpdf/core");
    const scanner =
      await import("@/lib/anonymize/anonymize-chat-worker-client");
    const pdf = PDF.create();
    pdf
      .addPage({ size: "letter" })
      .drawText("Meridian and Harbor", { x: 50, y: 680, size: 18 });
    const bytes = await pdf.save();
    const reads: string[] = [];
    let ignoreAlias = true;
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const path = new URL(new Request(input).url).pathname;
          if (path.includes("/document-mask/")) {
            return Response.json({ matches: [], textSha256: null });
          }
          if (path.includes("/print-pdf/")) {
            return new Response(Uint8Array.from(bytes));
          }
          if (path.endsWith("/anonymization-terms")) {
            reads.push("terms");
            return Response.json({
              entries: [
                {
                  canonical: "Meridian",
                  variants: ["Harbor"],
                  label: "organization",
                  enabled: true,
                },
              ],
            });
          }
          if (path.endsWith("/anonymization-allowlist")) {
            reads.push("exceptions");
            return Response.json({
              entries: ignoreAlias ? [{ canonical: "Harbor" }] : [],
            });
          }
          return panic("Unexpected preview request");
        },
        { preconnect: () => undefined },
      ),
    );
    const empty = {
      pairs: [],
      redactedText: "",
      entityCount: 0,
      redactionMap: new Map<string, string>(),
    };
    const scan = spyOn(scanner, "anonymizeChatTextInWorker").mockResolvedValue(
      empty,
    );
    if (phase === "pending") {
      scan.mockImplementationOnce(async () => {
        await release.promise;
        return empty;
      });
    }
    const pipeline = renderPipeline(fieldId);
    const counts = () =>
      useInspectorAnonymizationStore.getState().anonymizationMatchesByFieldId[
        fieldId
      ]?.countByCanonical;
    const original = new Map([["Meridian", 1]]);
    try {
      if (phase === "pending") {
        await waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
      } else {
        await waitFor(() => expect(counts()).toEqual(original));
      }
      expect(reads.toSorted()).toEqual(["exceptions", "terms"]);
      ignoreAlias = false;
      await pipeline.refreshExceptions();
      await waitFor(() =>
        expect(counts()).toEqual(
          new Map([
            ["Meridian", 1],
            ["Harbor", 1],
          ]),
        ),
      );
      ignoreAlias = true;
      await pipeline.refreshExceptions();
      await waitFor(() => expect(counts()).toEqual(original));
      await act(async () => {
        release.resolve(undefined);
        await release.promise;
      });
      expect(counts()).toEqual(original);
      expect(
        getCachedAnonymization(fieldId)?.entities.map(({ text }) => text),
      ).toEqual(["Meridian"]);
      expect(scan).toHaveBeenCalledTimes(3);
    } finally {
      release.resolve(undefined);
      pipeline.close();
      clearAnonymization(fieldId);
    }
  },
);

test("export rechecks the masking policy after preview and refuses a failed refresh", async () => {
  const { PDF } = await import("@libpdf/core");
  const scanner = await import("@/lib/anonymize/anonymize-chat-worker-client");
  const renderer = await import("@/lib/pdf/anonymized-export");
  const { UnsupportedAnonymizedExportError } =
    await import("@/lib/pdf/anonymized-export-errors");
  const pdf = PDF.create();
  for (const text of ["Meridian", "Harbor", "Northwind"]) {
    pdf.addPage({ size: "letter" }).drawText(text, { x: 50, y: 680, size: 18 });
  }
  const bytes = await pdf.save();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const workspaceId = WORKSPACE_ID;
  const entityId = null;
  client.setQueryData(anonymizationTermsOptions(workspaceId).queryKey, {
    entries: [],
  });
  client.setQueryData(
    anonymizationAllowlistOptions({ workspaceId, entityId }).queryKey,
    { entries: [] },
  );
  const preview = Promise.withResolvers<Response>();
  const previewStarted = Promise.withResolvers<undefined>();
  let vocabularyRead = 0;
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const path = new URL(new Request(input).url).pathname;
        if (path.includes("/document-mask/")) {
          return Response.json({ matches: [], textSha256: null });
        }
        if (path.includes("/print-pdf/")) {
          return new Response(Uint8Array.from(bytes));
        }
        if (path.endsWith("/anonymization-allowlist")) {
          if (vocabularyRead >= 2) {
            preview.resolve(Response.json({ entries: [] }));
          }
          return Response.json({ entries: [{ canonical: "Harbor" }] });
        }
        if (path.endsWith("/anonymization-terms")) {
          vocabularyRead += 1;
          if (vocabularyRead === 2) {
            previewStarted.resolve(undefined);
            return await preview.promise;
          }
          return vocabularyRead === 1
            ? Response.json({
                entries: [
                  {
                    canonical: "Meridian",
                    variants: ["Harbor", "Northwind"],
                    label: "organization",
                    enabled: true,
                  },
                ],
              })
            : Response.json({ message: "Unavailable" }, { status: 503 });
        }
        return panic("Unexpected policy request");
      },
      { preconnect: () => undefined },
    ),
  );
  spyOn(scanner, "anonymizeChatTextInWorker").mockResolvedValue({
    pairs: [],
    redactedText: "",
    entityCount: 0,
    redactionMap: new Map(),
  });
  const blocked = new UnsupportedAnonymizedExportError({
    message: "Illustration",
    pageCount: 3,
    pageNumbers: [2],
  });
  const raster = spyOn(renderer, "rasterizeAnonymizedPdf").mockResolvedValue(
    Result.err(blocked),
  );
  const options = {
    workspaceId,
    entityId,
    fieldId: "policy",
    manualRedaction: null,
  };
  try {
    expect(await downloadAnonymizedFile(options)).toEqual(Result.err(blocked));
    const masks = raster.mock.calls.at(0)?.[0].masks;
    expect(masks?.get(0)?.length ?? 0).toBeGreaterThan(0);
    expect(masks?.has(1)).toBe(false);
    expect(masks?.get(2)?.length ?? 0).toBeGreaterThan(0);
    // A background preview started before confirmation has an older policy.
    // Release it only once the export requests the other half of the policy.
    const pending = client.query({
      ...anonymizationTermsOptions(workspaceId),
      staleTime: 0,
    });
    await previewStarted.promise;
    const retry = await downloadAnonymizedFile({
      ...options,
      confirmedBlackout: blocked,
    });
    await pending;
    expect(vocabularyRead).toBe(3);
    expect(retry.isErr() && retry.error).toBeInstanceOf(ClientOperationError);
    expect(raster).toHaveBeenCalledTimes(1);
  } finally {
    client.clear();
  }
});

test("organization matches override local ignores and a changed rendition blocks confirmation", async () => {
  const { PDF } = await import("@libpdf/core");
  const { sha256Hex } = await import("@stll/sha256/browser");
  const scanner = await import("@/lib/anonymize/anonymize-chat-worker-client");
  const renderer = await import("@/lib/pdf/anonymized-export");
  const { UnsupportedAnonymizedExportError } =
    await import("@/lib/pdf/anonymized-export-errors");
  const pdf = PDF.create();
  pdf
    .addPage({ size: "letter" })
    .drawText("Harbor", { x: 50, y: 680, size: 18 });
  pdf
    .addPage({ size: "letter" })
    .drawText("Unrelated", { x: 50, y: 680, size: 18 });
  const bytes = await pdf.save();
  const extraction = await extractFixtureBytes(bytes);
  const original = await sha256Hex(extraction.text);
  const options = {
    workspaceId: WORKSPACE_ID,
    fieldId: "019e7000-0000-7000-8000-000000000005",
    entityId: null,
    manualRedaction: null,
  };
  let policy = () =>
    Response.json({
      matches: [{ surface: "Harbor", label: "organization" }],
      textSha256: original,
    });
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const path = new URL(new Request(input).url).pathname;
        if (path.endsWith(`/document-mask/${options.fieldId}`)) {
          return policy();
        }
        if (path.includes("/print-pdf/")) {
          return new Response(Uint8Array.from(bytes));
        }
        if (path.endsWith("/anonymization-allowlist")) {
          return Response.json({ entries: [{ canonical: "Harbor" }] });
        }
        if (path.endsWith("/anonymization-terms")) {
          return Response.json({ entries: [] });
        }
        return panic("Unexpected organization policy request");
      },
      { preconnect: () => undefined },
    ),
  );
  spyOn(scanner, "anonymizeChatTextInWorker").mockResolvedValue({
    pairs: [],
    redactedText: "",
    entityCount: 0,
    redactionMap: new Map(),
  });
  const blocked = new UnsupportedAnonymizedExportError({
    message: "Illustration",
    pageCount: 2,
    pageNumbers: [2],
  });
  const raster = spyOn(renderer, "rasterizeAnonymizedPdf").mockResolvedValue(
    Result.err(blocked),
  );
  expect(await downloadAnonymizedFile(options)).toEqual(Result.err(blocked));
  const masks = raster.mock.calls.at(0)?.[0].masks;
  expect(masks?.get(0)?.length ?? 0).toBeGreaterThan(0);
  expect(masks?.has(1)).toBe(false);
  for (const response of [
    () => Response.json({ matches: [], textSha256: "different" }),
    () => Response.json({ message: "Unavailable" }, { status: 503 }),
  ]) {
    policy = response;
    const retry = await downloadAnonymizedFile({
      ...options,
      confirmedBlackout: blocked,
    });
    expect(retry.isErr() && retry.error).toBeInstanceOf(ClientOperationError);
    expect(raster).toHaveBeenCalledTimes(1);
  }
});

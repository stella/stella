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
    Object.assign(respond, { preconnect: () => undefined }),
  );

const serveScan = async () => {
  const { PDF } = await import("@libpdf/core");
  const pdf = PDF.create();
  pdf.addPage({ size: "letter" });
  const bytes = await pdf.save();
  return servePrintPdf(async () => new Response(Uint8Array.from(bytes)));
};

const renderPipeline = (fieldId: string) => {
  const client = new QueryClient();
  client.setQueryData(anonymizationTermsOptions(WORKSPACE_ID).queryKey, {
    entries: [],
  });
  client.setQueryData(
    anonymizationAllowlistOptions({ workspaceId: WORKSPACE_ID, entityId: null })
      .queryKey,
    { entries: [] },
  );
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
      queryClient: new QueryClient(),
      manualRedaction: null,
    });
    expect(
      download.isErr() && AnonymizedExportNoTextError.is(download.error),
    ).toBe(true);
  } finally {
    fetched.mockRestore();
  }
});

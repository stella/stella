import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { renderHook, waitFor } = await import("@testing-library/react");
const { useInspectorAnonymizationStore } =
  await import("@/components/inspector/inspector-anonymization-store");
const { useDocxAnonymizationHighlights } =
  await import("./use-docx-anonymization");

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("switching documents clears catalog highlights until the new exceptions arrive", async () => {
  const workspaceId = "019e7000-0000-7000-8000-000000000002";
  const first = "019e7000-0000-7000-8000-000000000003";
  const second = "019e7000-0000-7000-8000-000000000004";
  const term = {
    canonical: "Meridian",
    variants: ["Harbor"],
    label: "organization",
  };
  const pending = Promise.withResolvers<Response>();
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(new Request(input).url);
        if (url.pathname.includes("/document-mask/")) {
          return Response.json(
            url.pathname.endsWith(first)
              ? {
                  matches: [{ surface: "Atlas", label: "organization" }],
                  textSha256: "first",
                }
              : { matches: [], textSha256: null },
          );
        }
        if (url.pathname.endsWith("/anonymization-terms")) {
          return Response.json({ entries: [{ ...term, enabled: true }] });
        }
        if (url.pathname.endsWith("/anonymization-allowlist")) {
          return url.searchParams.get("entityId") === second
            ? await pending.promise
            : Response.json({ entries: [] });
        }
        return panic("Unexpected document policy request");
      },
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const store = useInspectorAnonymizationStore.getState();
  store.acquireAnonymizationActive();
  const hook = renderHook(
    (entityId: string) =>
      useDocxAnonymizationHighlights({
        workspaceId,
        entityId,
        fieldId: entityId,
        editorView: null,
      }),
    {
      initialProps: first,
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  try {
    await waitFor(() =>
      expect(hook.result.current.anonymizationTerms).toEqual([
        { canonical: "Atlas", label: "organization", variants: [] },
        term,
      ]),
    );
    hook.rerender(second);
    expect(hook.result.current.anonymizationTerms).toEqual([]);
    pending.resolve(Response.json({ entries: [{ canonical: "Harbor" }] }));
    await waitFor(() =>
      expect(hook.result.current.anonymizationTerms).toEqual([
        { ...term, variants: [] },
      ]),
    );
  } finally {
    hook.unmount();
    store.releaseAnonymizationActive();
    client.clear();
    fetchSpy.mockRestore();
  }
});

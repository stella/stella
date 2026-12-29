import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { cleanup, render, waitFor } = await import("@testing-library/react");
const { RouterProvider, useRouter } = await import("@tanstack/react-router");
const { QueryClient } = await import("@tanstack/react-query");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const {
  createMatterViewTestRouter,
  seedTestMatterTrees,
  TEST_FILES_VIEW_ID,
  TEST_MATTER_ID,
  TEST_OTHER_TREE_DOCUMENT_PATH,
} = await import("@/lib/workspaces/matter-view-test-router");
const { navigateToWorkspaceReveal } =
  await import("@/lib/workspaces/reveal-navigation");

afterEach(cleanup);

afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("a reveal answers whether its page is the one on screen", () => {
  const files = `/workspaces/${TEST_MATTER_ID}/${TEST_FILES_VIEW_ID}`;

  /** Reveals a document while the address moves on to `next` before the
   * navigation returns. */
  const revealThen = async (next: string | null) => {
    const queryClient = new QueryClient();
    seedTestMatterTrees(queryClient);
    const reveal: { run?: () => Promise<"opened" | "superseded"> } = {};
    const Shell = () => {
      const router = useRouter();
      useExternalSyncEffect(() => {
        reveal.run = async () =>
          await navigateToWorkspaceReveal({
            entityId: "doc_1",
            fallbackFolderId: null,
            navigate: async (options) => {
              await router.navigate(options);
              if (next !== null) {
                router.history.replace(next);
                await router.load();
              }
            },
            queryClient,
            router,
            targetWorkspaceId: TEST_MATTER_ID,
          });
      }, [router]);
      return null;
    };
    render(
      <RouterProvider
        router={await createMatterViewTestRouter("/chat", Shell)}
      />,
    );
    const run = await waitFor(
      () => reveal.run ?? panic("The page is not up yet"),
    );
    return await run();
  };

  test.each([
    ["the page still names the document", null],
    ["the tree has used the reveal and taken it out of the address", files],
  ])("opened: %s", async (_, next) => {
    expect(await revealThen(next)).toBe("opened");
  });

  test.each([
    ["another view", TEST_OTHER_TREE_DOCUMENT_PATH],
    ["another matter", `/workspaces/ws_2/${TEST_FILES_VIEW_ID}`],
    ["another document revealed", `${files}?reveal=doc_2`],
    ["a page outside the matter", "/chat"],
  ])("superseded: %s", async (_, next) => {
    expect(await revealThen(next)).toBe("superseded");
  });
});

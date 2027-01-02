import { TaggedError } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  drainReactScheduler,
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { DOCX_TIMING_SURFACE } from "@/components/docx/use-docx-editor-viewport";
import type { DocxEditorSurface } from "@/components/docx/use-docx-editor-viewport";
import { keysOf } from "@/lib/arrays";

registerDomEnvironment({ url: "http://localhost:3000/matters" });

const { act, cleanup, render } = await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  RouterProvider,
} = await import("@tanstack/react-router");
const { APP_FRAME_SCOPE } = await import("@/routes/-app-frame-scope");
const { useIsDocumentBeingLeft } = await import("./document-leave");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

class UnreadablePageError extends TaggedError("UnreadablePageError")<{
  message: string;
}> {}

const DOCUMENT = "/matters/document?entity=lease&field=first";

/** A document on screen, and pages whose data arrives when the test says. */
const openDocument = async (surface: DocxEditorSurface, fieldId = "first") => {
  let page = Promise.withResolvers<undefined>();
  const readPage = async () => await page.promise;
  const answers: boolean[] = [];
  const Editor = () => {
    const isBeingLeft = useIsDocumentBeingLeft({ fieldId, surface });
    answers.push(isBeingLeft);
    return <output>{isBeingLeft ? "being left" : "staying"}</output>;
  };
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <Editor />
        <Outlet />
      </>
    ),
  });
  const member = createRoute({
    getParentRoute: () => rootRoute,
    path: "/matters",
    staticData: { appFrame: APP_FRAME_SCOPE.member },
  });
  const law = createRoute({
    getParentRoute: () => rootRoute,
    path: "/law",
    staticData: { appFrame: APP_FRAME_SCOPE.shell },
  });
  const router = createRouter({
    defaultErrorComponent: () => <hr />,
    // The old page stays for as long as the next one is read.
    defaultPendingMs: Number.POSITIVE_INFINITY,
    history: createMemoryHistory({ initialEntries: [DOCUMENT] }),
    routeTree: rootRoute.addChildren([
      member.addChildren([
        createRoute({
          getParentRoute: () => member,
          path: "/document",
          validateSearch: v.looseObject({ field: v.string() }),
          loaderDeps: ({ search }) => ({ field: search.field }),
          // Only a version saved since is read anew.
          loader: async ({ deps }) =>
            deps.field === "first" ? undefined : await readPage(),
        }),
        createRoute({
          getParentRoute: () => member,
          path: "/contacts",
          loader: readPage,
        }),
      ]),
      law.addChildren([
        createRoute({
          getParentRoute: () => law,
          path: "/",
          loader: readPage,
        }),
        createRoute({
          getParentRoute: () => law,
          path: "/closed",
          loader: async () => {
            await readPage();
            throw redirect({ href: DOCUMENT });
          },
        }),
      ]),
    ]),
  });
  const settle = async (step: () => void) => {
    await act(async () => {
      step();
      await drainReactScheduler();
    });
  };
  const view = render(<RouterProvider router={router} />);
  await settle(() => undefined);
  const said = () => view.getByRole("status").textContent;
  expect(said()).toBe("staying");
  return {
    answers,
    said,
    /** Begins a step and leaves it waiting for its page. */
    go: async (href: string) =>
      await settle(() => {
        page = Promise.withResolvers<undefined>();
        router.history.push(href);
      }),
    arrive: async () => await settle(() => page.resolve(undefined)),
    fail: async () =>
      await settle(() =>
        page.reject(new UnreadablePageError({ message: "No page." })),
      ),
    back: async () => await settle(() => router.history.back()),
  };
};

describe.each(keysOf(DOCX_TIMING_SURFACE))("in %s", (surface) => {
  test("a document is being left until the next page stands", async () => {
    const document = await openDocument(surface);
    await document.go("/law");
    expect(document.said()).toBe("being left");
    await document.arrive();
    expect(document.said()).toBe("staying");
  });

  test("a step that turns back ends it", async () => {
    const document = await openDocument(surface);
    await document.go("/law");
    await document.back();
    expect(document.said()).toBe("staying");
  });

  test("a step back onto the document ends it while its page never comes", async () => {
    const document = await openDocument(surface);
    await document.go("/law");
    await document.go(DOCUMENT);
    expect(document.said()).toBe("staying");
  });

  test("a page that cannot be read ends it", async () => {
    const document = await openDocument(surface);
    await document.go("/law");
    await document.fail();
    expect(document.said()).toBe("staying");
  });

  test("a step sent back to the document ends it", async () => {
    const document = await openDocument(surface);
    await document.go("/law/closed");
    expect(document.said()).toBe("being left");
    await document.arrive();
    expect(document.said()).toBe("staying");
  });
});

test("a document in the panel stays open across pages of one frame", async () => {
  const document = await openDocument("inspector");
  await document.go("/matters/contacts");
  await document.arrive();
  expect(document.answers).not.toContain(true);
});

test("a step within one frame ends the wait of one out of it", async () => {
  const document = await openDocument("inspector");
  await document.go("/law");
  await document.go("/matters/contacts");
  expect(document.said()).toBe("staying");
});

const NEXT_VERSION = DOCUMENT.replace("field=first", "field=second");

test("a saved version on screen is not left while the address moves to it", async () => {
  const document = await openDocument("fullView", "second");
  await document.go(NEXT_VERSION);
  expect(document.answers).not.toContain(true);
  await document.go("/law");
  expect(document.said()).toBe("being left");
});

test("a version is left for another one", async () => {
  const document = await openDocument("fullView");
  await document.go(NEXT_VERSION);
  expect(document.said()).toBe("being left");
});

test("a document on its page is left for another one, not for its own panes", async () => {
  const document = await openDocument("fullView");
  await document.go(`${DOCUMENT}&comments=open`);
  expect(document.answers).not.toContain(true);
  await document.go("/matters/contacts");
  expect(document.said()).toBe("being left");
});

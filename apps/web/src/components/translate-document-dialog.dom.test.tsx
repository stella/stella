import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { containedHandler } from "@stll/ui/use-contained-handler";

import type { WebRoutes } from "@/generated/api-routes.gen";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { useRef, useState } = await import("react");
const { notifyManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { TranslateDocumentDialog } = await import("./translate-document-dialog");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { deepLAvailabilityOptions } = await import("@/lib/deepl/queries");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

for (const controlled of [true, false]) {
  const mode = controlled ? "controlled" : "trigger";
  for (const isDocx of [true, false]) {
    test(`${mode} translation dialog reads on open and caches across remount (DOCX=${isDocx})`, async () => {
      const response = Promise.withResolvers<Response>();
      let calls = 0;
      let aborts = 0;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          const pathname = new URL(request.url).pathname;
          if (pathname.endsWith("/organization-settings/deepl")) {
            expect(request.method).toBe("GET");
            calls += 1;
            request.signal.addEventListener("abort", () => {
              aborts += 1;
            });
            return response.promise;
          }
          if (pathname.endsWith("/document-translations/prepare")) {
            return Response.json({
              entityVersionId: "version",
              hasComments: false,
            });
          }
          if (pathname.startsWith("/api/auth/")) {
            return Response.json(null);
          }
          throw new TypeError(`Unexpected transport: ${pathname}`);
        },
        { preconnect: () => undefined },
      );
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      clients.push(client);
      const Page = () => {
        const [open, setOpen] = useState(false);
        const [mount, setMount] = useState(0);
        return (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              {messages.common.open}
            </button>
            <button type="button" onClick={() => setOpen(false)}>
              {messages.common.close}
            </button>
            <button
              type="button"
              onClick={() => setMount((value) => value + 1)}
            >
              {messages.common.refresh}
            </button>
            {mode === "controlled" ? (
              <TranslateDocumentDialog
                key={mount}
                workspaceId="matter"
                viewId="view"
                entityId="entity"
                fieldId="field"
                entityVersionKey="version"
                isDocx={isDocx}
                mode="controlled"
                open={open}
                onOpenChange={setOpen}
              />
            ) : (
              <TranslateDocumentDialog
                key={mount}
                workspaceId="matter"
                viewId="view"
                entityId="entity"
                fieldId="field"
                entityVersionKey="version"
                isDocx={isDocx}
              />
            )}
          </>
        );
      };
      const root = router.createRootRoute({ component: router.Outlet });
      const protectedRoute = router.createRoute({
        getParentRoute: () => root,
        id: "_protected",
        beforeLoad: () => ({
          user: { activeOrganizationId: "organization-a" },
        }),
        component: router.Outlet,
      });
      const route = router.createRoute({
        getParentRoute: () => protectedRoute,
        path: "/document",
        component: Page,
      });
      const appRouter = router.createRouter({
        history: router.createMemoryHistory({ initialEntries: ["/document"] }),
        routeTree: root.addChildren([protectedRoute.addChildren([route])]),
        isServer: false,
      });
      await appRouter.load();
      const view = render(
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <ActionCapabilitiesProvider
              value={resolveActionCapabilities({
                role: "member",
                ai: true,
                deepl: true,
                ocr: DOCUMENT_OCR_AVAILABILITY.live,
                desktop: "current",
                settings: undefined,
              })}
            >
              <FormattingProvider locale="en" timeZone="UTC">
                <router.RouterProvider router={appRouter} />
              </FormattingProvider>
            </ActionCapabilitiesProvider>
          </IntlProvider>
        </QueryClientProvider>,
      );
      await act(async () => {
        await Promise.resolve();
      });
      // The dialog's own close button, found by its name: its label sits in
      // the button's label span, so text queries see the span, not the button.
      const dialogClose = () => {
        const closes = view
          .getAllByRole("button", { name: messages.common.close })
          .filter((button) => button.dataset["slot"] === "dialog-close");
        expect(closes).toHaveLength(1);
        const [close] = closes;
        if (close === undefined) {
          throw new TypeError("The dialog has no close button");
        }
        return close;
      };
      expect(calls).toBe(0);
      fireEvent.click(
        mode === "controlled"
          ? view.getByText(messages.common.open)
          : view.getByLabelText(messages.common.translate),
      );
      await waitFor(() => {
        expect(calls).toBe(1);
      });
      fireEvent.click(
        mode === "controlled"
          ? view.getByText(messages.common.close, {
              selector: "button:not([data-slot])",
            })
          : dialogClose(),
      );
      fireEvent.click(view.getByText(messages.common.refresh));
      fireEvent.click(
        mode === "controlled"
          ? view.getByText(messages.common.open)
          : view.getByLabelText(messages.common.translate),
      );
      await act(async () => {
        response.resolve(Response.json({ configured: true }));
      });
      await waitFor(() => {
        const availability = client.getQueryData(
          deepLAvailabilityOptions({
            organizationId: "organization-a",
            open: true,
          }).queryKey,
        );
        expect(availability).toEqual({ configured: true });
      });
      expect(aborts).toBe(0);
      expect(calls).toBe(1);
      fireEvent.click(
        mode === "controlled"
          ? view.getByText(messages.common.close, {
              selector: "button:not([data-slot])",
            })
          : dialogClose(),
      );
      fireEvent.click(view.getByText(messages.common.refresh));
      fireEvent.click(
        mode === "controlled"
          ? view.getByText(messages.common.open)
          : view.getByLabelText(messages.common.translate),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(calls).toBe(1);
    });
  }
}

type TranslationStart =
  WebRoutes["v1"]["workspaces"][":workspaceId"]["document-translations"]["runs"]["post"]["body"];

const testTranslationOutput = (
  output: TranslationStart["output"],
  transition:
    | "stay"
    | "dismiss"
    | "return"
    | "version"
    | "complete"
    | "replace"
    | "running-version"
    | "lost-reply"
    | "reopen"
    | "opener-completed"
    | "opener-completed-closed",
  engine: TranslationStart["engine"] = "ai",
) =>
  test(`${engine} ${output} translation settles on its source after ${transition}`, async () => {
    const response = Promise.withResolvers<Response>();
    const runRequests: Request[] = [];
    const runReads: string[] = [];
    const receipts = new Map<string | null, string>();
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const pathname = new URL(request.url).pathname;
        if (pathname.endsWith("/document-translations/prepare")) {
          return Response.json({
            entityVersionId: "version",
            hasComments: false,
          });
        }
        if (
          pathname.endsWith("/document-translations/runs") &&
          request.method === "POST"
        ) {
          runRequests.push(request);
          if (transition === "lost-reply") {
            const key = request.headers.get("Idempotency-Key");
            const runId = receipts.get(key) ?? `run-${receipts.size + 1}`;
            receipts.set(key, runId);
            if (runRequests.length === 1) {
              throw new TypeError("Connection lost after starting translation");
            }
            response.resolve(Response.json({ type: "started", runId }));
          }
          return response.promise;
        }
        if (pathname.endsWith("/document-translations/runs/run-1")) {
          runReads.push(pathname);
          return Response.json({
            run: {
              id: "run-1",
              status:
                transition === "opener-completed-closed" &&
                runReads.length === 1
                  ? "translating"
                  : "completed",
              errorCode: null,
              output,
              engine,
              completed: 1,
              total: 1,
              warnings: [],
              outputEntityId: "output",
              outputFieldId: "file",
              outputFileName: "Output.docx",
              createdAt: new Date(0),
              startedAt: new Date(1),
              finishedAt: new Date(2),
            },
          });
        }
        if (pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        return Response.json({ configured: engine === "deepl" });
      },
      { preconnect: () => undefined },
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchInterval: false } },
    });
    clients.push(client);
    const hasOpener =
      transition === "opener-completed" ||
      transition === "opener-completed-closed";
    const Page = () => {
      const [open, setOpen] = useState(true);
      const opener = useRef<HTMLButtonElement>(null);
      const [entityId, setEntityId] = useState("entity");
      const [version, setVersion] = useState("version");
      return (
        <>
          <button type="button" onClick={() => setOpen(false)}>
            {messages.common.dismiss}
          </button>
          <button type="button" onClick={() => setOpen(true)}>
            {messages.common.open}
          </button>
          <button type="button" onClick={() => setEntityId("other")}>
            {messages.common.next}
          </button>
          <button type="button" onClick={() => setEntityId("entity")}>
            {messages.common.previous}
          </button>
          <button type="button" onClick={() => setVersion("next")}>
            {messages.common.refresh}
          </button>
          {hasOpener ? (
            <TranslateDocumentDialog
              workspaceId="matter"
              viewId="view"
              entityId={entityId}
              fieldId="field"
              entityVersionKey={version}
              isDocx
              mode="opener"
              renderOpener={(openDialog) => (
                <button
                  onClick={containedHandler(opener, openDialog)}
                  ref={opener}
                  type="button"
                >
                  {messages.common.actions}
                </button>
              )}
              returnFocus={opener}
            />
          ) : (
            <TranslateDocumentDialog
              workspaceId="matter"
              viewId="view"
              entityId={entityId}
              fieldId="field"
              entityVersionKey={version}
              isDocx
              mode="controlled"
              open={open}
              onOpenChange={setOpen}
            />
          )}
        </>
      );
    };
    const root = router.createRootRoute({ component: router.Outlet });
    const protectedRoute = router.createRoute({
      getParentRoute: () => root,
      id: "_protected",
      beforeLoad: () => ({ user: { activeOrganizationId: "organization-a" } }),
      component: router.Outlet,
    });
    const route = router.createRoute({
      getParentRoute: () => protectedRoute,
      path: "/document",
      component: Page,
    });
    const appRouter = router.createRouter({
      history: router.createMemoryHistory({ initialEntries: ["/document"] }),
      routeTree: root.addChildren([protectedRoute.addChildren([route])]),
      isServer: false,
    });
    await appRouter.load();
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ActionCapabilitiesProvider
            value={resolveActionCapabilities({
              role: "member",
              ai: engine === "ai",
              deepl: engine === "deepl",
              ocr: DOCUMENT_OCR_AVAILABILITY.live,
              desktop: "current",
              settings: undefined,
            })}
          >
            <FormattingProvider locale="en" timeZone="UTC">
              <router.RouterProvider router={appRouter} />
            </FormattingProvider>
          </ActionCapabilitiesProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    if (hasOpener) {
      fireEvent.click(screen.getByText(messages.common.actions));
    }
    if (output === "bilingual") {
      fireEvent.click(
        screen.getByLabelText(messages.translate.dialog.bilingualDocument),
      );
    }
    const translateButtons = screen.getAllByRole("button", {
      name: messages.common.translate,
    });
    const startButton = translateButtons.at(-1);
    if (startButton === undefined) {
      throw new Error("Translation start button was not rendered");
    }
    await waitFor(() =>
      expect(startButton.getAttribute("aria-disabled")).not.toBe("true"),
    );
    fireEvent.click(startButton);

    await waitFor(() => expect(runRequests).toHaveLength(1));
    const request = runRequests[0];
    const key = request?.headers.get("Idempotency-Key");
    expect(key).toBeTruthy();
    const submitted = await request?.json();
    expect(submitted).toMatchObject({
      output,
      engine,
      entityId: "entity",
      fieldId: "field",
      ...(engine === "ai" ? { entityVersionId: "version" } : {}),
    });
    switch (transition) {
      case "lost-reply": {
        await waitFor(() => expect(client.isMutating()).toBe(0));
        expect(runReads).toHaveLength(0);
        await waitFor(() =>
          expect(startButton.getAttribute("aria-disabled")).not.toBe("true"),
        );
        await act(async () => {
          fireEvent.click(startButton);
          await response.promise;
        });
        expect(runRequests).toHaveLength(2);
        const retry = runRequests.at(1);
        expect(retry?.headers.get("Idempotency-Key")).toBe(key);
        expect(await retry?.json()).toEqual(submitted);
        expect([...receipts.values()]).toEqual(["run-1"]);
        break;
      }
      case "complete":
      case "opener-completed":
      case "opener-completed-closed":
      case "stay":
        break;
      case "replace":
        fireEvent.click(screen.getByText(messages.common.next));
        break;
      case "dismiss":
        fireEvent.click(screen.getByText(messages.common.dismiss));
        break;
      case "return":
        fireEvent.click(screen.getByText(messages.common.next));
        fireEvent.click(screen.getByText(messages.common.previous));
        break;
      case "reopen":
        fireEvent.click(screen.getByText(messages.common.dismiss));
        fireEvent.click(screen.getByText(messages.common.open));
        break;
      case "running-version":
      case "version":
        fireEvent.click(screen.getByText(messages.common.refresh));
        break;
    }
    const complete =
      transition === "complete" ||
      transition === "running-version" ||
      transition === "lost-reply";
    if (transition !== "lost-reply") {
      const started = complete || hasOpener || transition === "replace";
      await act(async () => {
        response.resolve(
          Response.json(
            started
              ? { type: "started", runId: "run-1" }
              : { type: "commentPolicyRequired" },
          ),
        );
        await response.promise;
      });
    }
    await waitFor(() => expect(client.isMutating()).toBe(0));
    if (hasOpener) {
      const completed = () =>
        screen.queryByText(messages.translate.dialog.completed) !== null;
      await waitFor(() => expect(runReads).toHaveLength(1));
      await waitFor(() =>
        expect(completed()).toBe(transition === "opener-completed"),
      );
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByRole("dialog") === null).toBeTrue(),
      );
      expect(document.activeElement?.textContent).toBe(messages.common.actions);
      if (transition === "opener-completed-closed") {
        await act(async () => {
          await client.invalidateQueries();
          // The dialog hears of the ended run before it is opened again.
          const told = Promise.withResolvers<undefined>();
          notifyManager.schedule(() => told.resolve(undefined));
          await told.promise;
        });
        expect(runReads).toHaveLength(2);
      }
      fireEvent.click(screen.getByText(messages.common.actions));
      expect(
        screen.getByLabelText(messages.translate.dialog.bilingualDocument),
      ).toBeTruthy();
      expect(completed()).toBeFalse();
      return;
    }
    if (complete) {
      await waitFor(() =>
        expect(
          screen.getByText(messages.translate.dialog.completed),
        ).toBeTruthy(),
      );
      expect(runReads).toHaveLength(1);
      return;
    }
    expect(runReads).toHaveLength(0);
    const policy = screen.queryByText(messages.folio.comments.visibility);
    if (transition === "stay") {
      expect(policy).toBeTruthy();
    } else {
      expect(policy === null).toBeTrue();
      expect(screen.queryByRole("dialog") !== null).toBe(
        transition !== "dismiss",
      );
    }
  });

testTranslationOutput("translated", "stay");
testTranslationOutput("bilingual", "stay");
testTranslationOutput("translated", "dismiss");
testTranslationOutput("translated", "return");
testTranslationOutput("translated", "version");
testTranslationOutput("translated", "complete");
testTranslationOutput("translated", "replace");
testTranslationOutput("translated", "running-version");
testTranslationOutput("translated", "reopen");
testTranslationOutput("translated", "opener-completed");
testTranslationOutput("translated", "opener-completed-closed");
testTranslationOutput("translated", "lost-reply");
testTranslationOutput("bilingual", "lost-reply");
testTranslationOutput("translated", "lost-reply", "deepl");

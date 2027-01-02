import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

import type { InlinePdfReceipt } from "./use-inline-pdf-save";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { useInlinePdfSave } = await import("./use-inline-pdf-save");
afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const source = {
  workspaceId: id(1),
  entityId: id(2),
  propertyId: id(3),
  fieldId: id(4),
  versionId: id(5),
  fileName: "report.pdf",
};

const renderSave = () => {
  const client = new QueryClient();
  const onSaved = mock((_receipt: InlinePdfReceipt) => {});
  const props = { currentVersionId: source.versionId, canUpdateEntity: true };
  const hook = renderHook(
    (live: typeof props) => useInlinePdfSave({ source, ...live, onSaved }),
    {
      initialProps: props,
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <ToastProvider closeLabel="Close">{children}</ToastProvider>
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );
  return { hook, onSaved, props };
};

test("autosaves the latest edit, retries a receipt without writing twice and pins subsequent undo to its saved version", async () => {
  const bases: unknown[] = [];
  const uploaded: number[][] = [];
  let expire = false;
  let readbackAvailable = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : input)
        .pathname;
      if (path.endsWith("/open")) {
        const body: unknown = await new Response(init?.body).json();
        if (
          typeof body !== "object" ||
          body === null ||
          !("shownFieldId" in body)
        ) {
          return panic("Missing pinned field");
        }
        bases.push(body.shownFieldId);
        return Response.json({
          sessionId: id(10),
          sessionToken: "first",
          fileType: "pdf",
          fileName: source.fileName,
          resumedFromCheckpoint: false,
        });
      }
      if (path.endsWith("/events")) {
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/checkpoint")) {
        if (expire) {
          expire = false;
          return Response.json(
            {
              code: "desktop_edit_session_token_expired",
              message: "Session expired",
            },
            { status: 401 },
          );
        }
        const form = init?.body;
        if (!(form instanceof FormData)) {
          return panic("Missing checkpoint");
        }
        const file = form.get("file");
        if (!file || typeof file === "string") {
          return panic("Missing PDF");
        }
        uploaded.push([...new Uint8Array(await file.arrayBuffer())]);
        return Response.json({ rotatedSessionToken: "next" });
      }
      if (path.endsWith("/finalize")) {
        expect(await new Response(init?.body).json()).toEqual({
          sessionToken: "next",
        });
        return Response.json({
          outcome: "finalized",
          versionId: id(10 + bases.length),
          fieldId: id(30 + bases.length),
        });
      }
      if (path.endsWith(`/${id(10 + bases.length)}`)) {
        return Response.json({
          fields: readbackAvailable
            ? [
                {
                  id: id(30 + bases.length),
                  propertyId: source.propertyId,
                  content: {
                    type: "file",
                    id: id(20 + bases.length),
                    mimeType: "application/pdf",
                  },
                },
              ]
            : [],
        });
      }
      return panic("Unexpected PDF save request", path);
    },
    { preconnect: () => undefined },
  );
  const { hook, onSaved, props } = renderSave();
  const first = Uint8Array.of(1);
  act(() => {
    hook.result.current.commit(first);
    hook.result.current.commit(Uint8Array.of(2));
  });
  await act(async () => expect(await hook.result.current.flush()).toBe(false));
  expect(hook.result.current.status).toBe("failed");
  expect(hook.result.current.savedFieldId.current).toBe(source.fieldId);
  expect(bases).toEqual([source.fieldId]);
  readbackAvailable = true;
  await act(async () => expect(await hook.result.current.flush()).toBe(true));
  expect(bases).toHaveLength(1);
  expect(onSaved).toHaveBeenLastCalledWith({
    fieldId: id(31),
    versionId: id(11),
  });
  act(() => hook.result.current.commit(first));
  hook.rerender({ ...props, canUpdateEntity: false });
  await act(async () => expect(await hook.result.current.flush()).toBe(false));
  hook.rerender({ ...props, currentVersionId: id(99) });
  await act(async () => expect(await hook.result.current.flush()).toBe(false));
  expect(bases).toHaveLength(1);
  hook.rerender({ ...props, currentVersionId: id(11) });
  await act(async () => expect(await hook.result.current.flush()).toBe(true));
  expect(bases).toEqual([source.fieldId, id(31)]);
  expect(hook.result.current.savedFieldId.current).toBe(id(32));
  expect(uploaded).toEqual([[2], [1]]);
  expect(onSaved).toHaveBeenLastCalledWith({
    fieldId: id(32),
    versionId: id(12),
  });
  expect(hook.result.current.dirty).toBe(false);
  expire = true;
  hook.rerender({ ...props, currentVersionId: id(12) });
  act(() => hook.result.current.commit(Uint8Array.of(3)));
  await act(async () => expect(await hook.result.current.flush()).toBe(false));
  expect(hook.result.current.dirty).toBe(true);
  await act(async () => expect(await hook.result.current.flush()).toBe(true));
  expect(bases).toEqual([source.fieldId, id(31), id(32), id(32)]);
  expect(uploaded).toEqual([[2], [1], [3]]);
  expect(hook.result.current.dirty).toBe(false);
});

test("an edit made without a connection is stored once there is one", async () => {
  const uploaded: number[][] = [];
  let connected = false;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!connected) {
        throw new TypeError("Failed to fetch");
      }
      const path = new URL(input instanceof Request ? input.url : input)
        .pathname;
      if (path.endsWith("/open")) {
        return Response.json({
          sessionId: id(10),
          sessionToken: "first",
          fileType: "pdf",
          fileName: source.fileName,
          resumedFromCheckpoint: false,
        });
      }
      if (path.endsWith("/events")) {
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/checkpoint")) {
        const file = init?.body instanceof FormData && init.body.get("file");
        if (!(file instanceof Blob)) {
          return panic("Missing PDF");
        }
        uploaded.push([...new Uint8Array(await file.arrayBuffer())]);
        return Response.json({ rotatedSessionToken: "next" });
      }
      return panic("Unexpected PDF save request", path);
    },
    { preconnect: () => undefined },
  );
  const { hook, props } = renderSave();
  act(() => hook.result.current.commit(Uint8Array.of(1)));
  await act(async () => expect(await hook.result.current.flush()).toBe(false));
  expect(hook.result.current.status).toBe("failed");

  connected = true;
  hook.rerender({ ...props, canUpdateEntity: false });
  act(() => {
    globalThis.dispatchEvent(new Event("online"));
  });
  expect(hook.result.current.status).toBe("failed");

  hook.rerender(props);
  act(() => {
    globalThis.dispatchEvent(new Event("online"));
  });
  await waitFor(() => expect(hook.result.current.status).toBe("checkpointed"));
  expect(uploaded).toEqual([[1]]);
});

test.each([{ expire: false }, { expire: true }])(
  "recovery %j keeps the local edit and bases its next save on the recovered field",
  async ({ expire }) => {
    const bases: unknown[] = [];
    let expired = expire;
    const reading = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let reads = 0;
    let finishes = 0;
    const uploads: number[][] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(input instanceof Request ? input.url : input)
          .pathname;
        if (path.endsWith("/open")) {
          const body: unknown = await new Response(init?.body).json();
          if (!body || typeof body !== "object" || !("shownFieldId" in body)) {
            return panic("Missing pinned field");
          }
          bases.push(body.shownFieldId);
          return Response.json({
            sessionId: id(10),
            sessionToken: "recovery",
            fileType: "pdf",
            fileName: source.fileName,
            resumedFromCheckpoint: body.shownFieldId === source.fieldId,
            newerVersionNumber: null,
            downloadUrl: "http://localhost:3000/retained",
          });
        }
        if (path.endsWith("/retained")) {
          return new Response(Uint8Array.of(1));
        }
        if (path.endsWith("/checkpoint")) {
          const file = init?.body instanceof FormData && init.body.get("file");
          if (!file || typeof file === "string") {
            return panic("Missing PDF");
          }
          uploads.push([...new Uint8Array(await file.arrayBuffer())]);
          return Response.json({ rotatedSessionToken: "next" });
        }
        if (path.endsWith("/finalize")) {
          finishes++;
          if (expired) {
            expired = false;
            return Response.json(
              {
                code: "desktop_edit_session_token_expired",
                message: "Expired",
              },
              { status: 401 },
            );
          }
          return Response.json({
            outcome: "finalized",
            versionId: id(11 + uploads.length),
            fieldId: id(31 + uploads.length),
          });
        }
        if (path.endsWith(`/${id(11 + uploads.length)}`)) {
          reads++;
          if (reads === 1) {
            reading.resolve(undefined);
            await release.promise;
          }
          return Response.json({
            fields: [
              {
                id: id(31 + uploads.length),
                propertyId: source.propertyId,
                content: {
                  type: "file",
                  id: id(21 + uploads.length),
                  mimeType: "application/pdf",
                },
              },
            ],
          });
        }
        return panic("Unexpected recovery request", path);
      },
      { preconnect: () => undefined },
    );
    const { hook, onSaved, props } = renderSave();
    act(() => hook.result.current.commit(Uint8Array.of(2)));
    await act(async () =>
      expect(await hook.result.current.flush()).toBe(false),
    );
    expect(hook.result.current.recovery?.kind).toBe("interrupted");
    if (expire) {
      expect(hook.result.current.live?.sessionToken).toBe("recovery");
      await act(async () => await hook.result.current.resolveRecovery());
      expect(hook.result.current.dirty).toBe(true);
      expect(hook.result.current.live).toBeNull();
      expect(onSaved).not.toHaveBeenCalled();
      await act(async () =>
        expect(await hook.result.current.flush()).toBe(false),
      );
      expect(bases).toEqual([source.fieldId, source.fieldId]);
    }
    await act(async () => {
      const resolving = hook.result.current.resolveRecovery();
      await reading.promise;
      try {
        expect(await hook.result.current.flush()).toBe(false);
        expect(reads).toBe(1);
        await hook.result.current.resolveRecovery();
        expect(finishes).toBe(expire ? 2 : 1);
      } finally {
        release.resolve(undefined);
        await resolving;
      }
    });
    expect(hook.result.current.recovery).toBeNull();
    expect(hook.result.current.dirty).toBe(true);
    expect(onSaved).toHaveBeenLastCalledWith({
      fieldId: id(31),
      versionId: id(11),
    });
    hook.rerender({ ...props, currentVersionId: id(11) });
    await act(async () => expect(await hook.result.current.flush()).toBe(true));
    expect(bases.at(-1)).toBe(id(31));
    expect(uploads).toEqual([[2]]);
    expect(hook.result.current.dirty).toBe(false);
  },
);

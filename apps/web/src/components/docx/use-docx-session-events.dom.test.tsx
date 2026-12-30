import type { PropsWithChildren } from "react";

import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import { REALTIME_EVENT_TYPE } from "@stll/api-contract";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

import type { EditSessionState } from "./use-edit-session.logic";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { openTestDraft } =
  await import("./docx-draft-suggestions.test-fixtures");
const { useDocxSessionEvents } = await import("./use-docx-session-events");

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  jest.restoreAllMocks();
});
afterAll(unregisterDomEnvironment);

const { draft: DRAFT } = openTestDraft({ entityId: "letter" });

const editing = (sessionToken: string): EditSessionState => ({
  status: "editing",
  draft: DRAFT,
  sessionToken,
  buffer: new ArrayBuffer(0),
  fileName: "Engagement letter.docx",
});

const wrapper = ({ children }: PropsWithChildren) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    {children}
  </IntlProvider>
);

test("a stream refused for a token the next save has replaced opens again and is never shown", async () => {
  const asked: (string | null)[] = [];
  let send: (event: object) => void = () => undefined;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const token = new Request(input, init).headers.get("authorization");
      asked.push(token);
      if (token !== "Bearer newest") {
        return Response.json(
          { code: "desktop_edit_session_taken_over", message: "Moved." },
          { status: 409 },
        );
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            send = (event) =>
              controller.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
              );
          },
        }),
      );
    },
    { preconnect: () => undefined },
  );
  const toast = jest.spyOn(stellaToast, "add").mockReturnValue("toast");
  const finish = mock(async () => true);
  const releaseEnded = mock(async () => true);

  const { rerender } = renderHook(
    ({ state }: { state: EditSessionState }) =>
      useDocxSessionEvents({ releaseEnded, state }, finish),
    { initialProps: { state: editing("used up") }, wrapper },
  );
  await waitFor(() => expect(asked).toEqual(["Bearer used up"]));
  await act(async () => await Promise.resolve());
  expect(toast).not.toHaveBeenCalled();

  rerender({ state: editing("newest") });
  await waitFor(() =>
    expect(asked).toEqual(["Bearer used up", "Bearer newest"]),
  );
  // The new stream carries what a colleague asks for.
  await act(async () => {
    send({
      type: REALTIME_EVENT_TYPE.TAKEOVER_REQUESTED,
      data: {
        requestedBy: "Jana Dvořáková",
        requestedAt: "2026-12-30T10:00:00.000Z",
      },
    });
    await Promise.resolve();
  });
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(toast.mock.calls.at(0)?.[0]?.title).toContain("Jana Dvořáková");
  expect(finish).not.toHaveBeenCalled();
  expect(releaseEnded).not.toHaveBeenCalled();
});

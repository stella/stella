import { afterAll, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

registerDomEnvironment({ url: "http://localhost:3000/knowledge" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, renderHook } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { releaseClientKeyedState } =
  await import("@/lib/account/query-client-state");
const { pageWorkSettled } = await import("@/lib/account/page-work");
const { registerOpenWorkQuestion } = await import("@/hooks/open-work");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { settleBeforeSessionChange } = await import("@/hooks/settle-open-work");
const { INLINE_FIELD_SAVE } = await import("./use-last-field-save");
const { useTimedTextFieldSave } = await import("./use-text-field-save");
afterAll(async () => await unregisterDomEnvironment());

const {
  installSessionCacheGuard,
  showMemberPage,
  signOutOfTab,
  settleAuthTransition,
} = await import("@/lib/session-cache-guard");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { MEMBER_SESSION, memberSessionFor } =
  await import("@/lib/account/auth-session.test-fixtures");

const openNote = (client: InstanceType<typeof QueryClient>) =>
  renderHook(
    () =>
      useTimedTextFieldSave({
        permissions: { clause: ["update"] },
        field: "note",
        scopeId: "clause-fields:history",
        value: "Original",
        updatedAt: "1",
        failureTitle: "Save",
        refresh: async () => undefined,
        persist: async () => ({ updatedAt: "2" }),
      }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            {children}
          </IntlProvider>
        </QueryClientProvider>
      ),
    },
  );

test.each([
  "sign-out",
  "organization",
  "expiry then different person",
  "expiry then different organization",
])(
  "the same clause opens from storage after %s in this tab",
  async (change) => {
    const client = new QueryClient();
    client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const stop = installSessionCacheGuard(client, {
      isAuthFlowPage: () => false,
      reloadDocument: () => undefined,
      reloadDocumentAt: () => undefined,
    });
    const leave = showMemberPage(client, {
      userId: MEMBER_SESSION.user.id,
      organizationId: MEMBER_SESSION.session.activeOrganizationId,
    });
    try {
      const first = openNote(client);
      act(() => first.result.current.change("Private draft"));
      first.unmount();
      expect(isTypedTextHeld()).toBe(true);
      if (change.startsWith("expiry")) {
        client.setQueryData(sessionOptions.queryKey, null);
        await settleAuthTransition(client);
        expect(isTypedTextHeld()).toBe(true);
      }
      if (change === "sign-out") {
        await signOutOfTab(client);
        expect(isTypedTextHeld()).toBe(false);
      }
      if (change === "sign-out" || change === "expiry then different person") {
        client.setQueryData(
          sessionOptions.queryKey,
          memberSessionFor({
            userId: "user_2",
            locale: "en",
            sessionId: "session_2",
          }),
        );
      } else {
        client.setQueryData(sessionOptions.queryKey, {
          ...MEMBER_SESSION,
          session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_2" },
        });
      }
      await settleAuthTransition(client);
      expect(isTypedTextHeld()).toBe(false);
      const next = openNote(client);
      expect(next.result.current.text).toBe("Original");
      next.unmount();
    } finally {
      leave();
      stop();
      releaseClientKeyedState(client);
    }
  },
);

test("the end of a visitor releases only that visitor's unmounted draft", () => {
  const first = new QueryClient();
  const second = new QueryClient();
  try {
    expect(isTypedTextHeld()).toBe(false);
    const field = openNote(first);
    act(() => field.result.current.change("Private draft"));
    field.unmount();
    expect(isTypedTextHeld()).toBe(true);
    const other = openNote(second);
    expect(other.result.current.text).toBe("Original");
    other.unmount();
    releaseClientKeyedState(second);
    expect(isTypedTextHeld()).toBe(true);
    releaseClientKeyedState(first);
    expect(isTypedTextHeld()).toBe(false);
    const fresh = openNote(first);
    expect(fresh.result.current.text).toBe("Original");
    fresh.unmount();
  } finally {
    releaseClientKeyedState(first);
    releaseClientKeyedState(second);
  }
});

const edit = fc.constantFrom(
  "type",
  "type",
  "accept",
  "refuse",
  "lose answer",
  "remote",
  "restore",
  "unmount",
  "reopen",
  "mine",
  "stored",
);
const variations = fc.array(edit, { maxLength: 5 });
const leave = fc.constantFrom("sign-out", "organization");

const exercise = async (steps: string[]) => {
  const client = new QueryClient();
  const toast = spyOn(stellaToast, "add").mockReturnValue("field-test-toast");
  let stored = { value: "Initial", updatedAt: "0" };
  let shown = stored;
  let previous = "Initial";
  let pending: string | null = null;
  let otherRevision: string | null = null;
  let seenRevision: string | null = null;
  let action = "";
  let revision = 0;
  let questions = 0;
  const overwrites: string[] = [];
  const close = registerOpenWorkQuestion({
    ask: async () => {
      questions += 1;
      return "stay";
    },
    showWait: () => () => undefined,
  });
  const target = { field: "note", scopeId: "clause-fields:history" };
  const persist = async (next: string | null, expected = shown.updatedAt) =>
    await client
      .getMutationCache()
      .build(client, {
        scope: { id: target.scopeId },
        networkMode: "always",
        meta: { ...INLINE_FIELD_SAVE, draftRevision: expected },
        mutationFn: async ({ note }: { note: string | null }) => {
          if (action === "refuse" || expected !== stored.updatedAt) {
            throw new TypeError("Refused");
          }
          if (otherRevision !== null && otherRevision !== seenRevision) {
            overwrites.push(otherRevision);
          }
          previous = stored.value;
          stored = { value: note ?? "", updatedAt: String(++revision) };
          otherRevision = null;
          if (action === "lose answer") {
            throw new TypeError("Lost response");
          }
          return { updatedAt: stored.updatedAt };
        },
      })
      .execute({ note: next });
  const open = () =>
    renderHook(
      (source: typeof stored) =>
        useTimedTextFieldSave({
          permissions: { clause: ["update"] },
          ...source,
          ...target,
          persist,
          refresh: async () => undefined,
          failureTitle: "Save",
        }),
      {
        initialProps: shown,
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              {children}
            </IntlProvider>
          </QueryClientProvider>
        ),
      },
    );
  let view: ReturnType<typeof open> | null = open();
  let typed = 0;
  try {
    for (const step of steps) {
      action = step;
      if (step === "unmount") {
        view?.unmount();
        view = null;
      } else if (step === "reopen") {
        if (!view) {
          shown = stored;
          view = open();
        }
      } else if (step === "remote" || step === "restore") {
        const value = step === "restore" ? previous : `Other ${revision}`;
        previous = stored.value;
        stored = { value, updatedAt: String(++revision) };
        otherRevision = stored.updatedAt;
        shown = stored;
        view?.rerender(shown);
      } else if (step === "organization" || step === "sign-out") {
        if (!view && pending !== null) {
          const before = questions;
          const result = await settleBeforeSessionChange(
            async () => "left",
            step,
          );
          expect(result.type).toBe("stayed");
          expect(questions).toBe(before + 1);
        }
      } else if (view) {
        const field = view.result.current;
        if (step === "type") {
          if (
            field.text === stored.value &&
            shown.updatedAt === stored.updatedAt
          ) {
            seenRevision = shown.updatedAt;
          }
          const text = `Mine ${++typed}`;
          pending = text;
          act(() => field.change(text));
        } else if (step === "stored") {
          if (field.choice) {
            act(() => field.choice?.take());
            pending = null;
          }
        } else {
          if (step === "mine" && field.choice?.value === stored.value) {
            seenRevision = field.choice.updatedAt;
          }
          await act(async () => {
            if (step === "mine") {
              field.choice?.keep();
            } else {
              field.save();
            }
            await pageWorkSettled(AbortSignal.timeout(1000));
          });
          shown = stored;
          view.rerender(shown);
        }
      }
      expect(overwrites).toEqual([]);
      if (pending === stored.value) {
        pending = null;
      }
      if (pending !== null && view) {
        expect(view.result.current.text).toBe(pending);
      }
    }
    if (!view && pending !== null) {
      shown = stored;
      view = open();
      expect(view.result.current.text).toBe(pending);
    }
  } finally {
    view?.unmount();
    releaseClientKeyedState(client);
    client.clear();
    close();
    toast.mockRestore();
  }
};

test("a closed field still asks before replacing the session", async () => {
  await assertProperty(
    "a closed field still asks before replacing the session",
    fc.asyncProperty(
      fc.array(edit, { maxLength: 5 }),
      leave,
      async (events, change) =>
        await exercise([
          "type",
          ...events,
          "reopen",
          "type",
          "unmount",
          change,
        ]),
    ),
    { numRuns: 25 },
  );
});
test("restoring an earlier value does not reuse an earlier revision", async () => {
  await assertProperty(
    "restoring an earlier value does not reuse an earlier revision",
    fc.asyncProperty(
      variations,
      async (events) =>
        await exercise([
          "type",
          "accept",
          "remote",
          "type",
          "unmount",
          "restore",
          "reopen",
          ...events,
          "accept",
        ]),
    ),
    { numRuns: 25 },
  );
});
test("drafts survive field choices across visits", async () => {
  await assertProperty(
    "drafts survive field choices across visits",
    fc.asyncProperty(
      variations,
      fc.boolean(),
      async (events, revise) =>
        await exercise([
          "type",
          "refuse",
          "unmount",
          "remote",
          "reopen",
          ...(revise ? ["type", "unmount", "reopen"] : []),
          ...events,
          "accept",
        ]),
    ),
    { numRuns: 25 },
  );
});

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import type { TimePolicySettings } from "./time-policy.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/settings" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const USER = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const SETTINGS = {
  timeMinimumUnitMinutes: 6,
  timeEditWindowDays: 7,
  timeLockedThroughMonth: "2020-01-31",
  timeNarrativeRequired: true,
  timeZone: parseTimeZoneId("Europe/Prague") ?? panic("Prague is unknown"),
} satisfies TimePolicySettings;

const originalFetch = globalThis.fetch;
const reads: string[] = [];
const writes: string[] = [];
let status = 500;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/get-session")) {
      return Response.json({
        session: {
          userId: USER.id,
          activeOrganizationId: USER.activeOrganizationId,
        },
        user: USER,
      });
    }
    if (path.endsWith("/get-active-member-role")) {
      return Response.json({ role: "owner" });
    }
    if (path.startsWith("/v1/organization-settings")) {
      const letterhead = path.endsWith("/letterhead");
      if (request.method === "POST") {
        writes.push(
          letterhead
            ? String((await request.formData()).get("revision"))
            : await request.text(),
        );
        if (status !== 200) {
          return Response.json(
            { code: "refused", message: "Refused" },
            { status },
          );
        }
      } else {
        reads.push(path);
      }
      return Response.json(
        letterhead
          ? { configured: status === 200, revision: String(reads.length) }
          : {
              ...SETTINGS,
              aiInstructionsMaxLength: 500,
              aiInstructions:
                status === 200
                  ? "- [x] Keep citations"
                  : "- [ ] Keep citations",
              timeEditWindowDays: status === 200 ? 8 : 7,
            },
      );
    }
    return Response.json(null);
  },
  { preconnect: () => undefined },
);

// The editor's EditContext polyfill wraps these legacy browser commands.
// Toggling a Markdown task exercises the real model without keyboard input.
Object.assign(document, {
  execCommand: () => false,
  queryCommandEnabled: () => false,
  queryCommandState: () => false,
  queryCommandSupported: () => false,
  queryCommandValue: () => "",
});

const { QueryClientProvider } = await import("@tanstack/react-query");
const {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { createAppQueryClient } = await import("@/lib/react-query");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { stellaToast } = await import("@stll/ui/toast");
const { APIError } = await import("@/lib/errors/api");
const { setSessionMemberSeen } = await import("@/lib/errors/session-expired");
const { useSettingsMutation } =
  await import("../../-hooks/use-settings-mutation");
const { OrganizationInstructionsCard } =
  await import("./organization-instructions-card");
const { TimePolicyCard } = await import("./time-policy-card");
const { OrganizationLetterheadCard } = await import("./letterhead-card");

afterEach(() => {
  cleanup();
  setSessionMemberSeen(false);
  mock.restore();
  reads.length = 0;
  writes.length = 0;
  status = 500;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = async (card: React.ReactNode) => {
  const client = createAppQueryClient();
  await client.fetchQuery(sessionOptions);
  client.setQueryData(roleOptions.queryKey, "owner");
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
  const view = render(
    <RouterContextProvider router={router}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              {card}
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </RouterContextProvider>,
  );
  const settled = async () => {
    const count = status === 200 ? 2 : 1;
    await waitFor(() => {
      expect(writes).toHaveLength(count);
      expect(client.isMutating()).toBe(0);
      expect(client.isFetching()).toBe(0);
    });
    expect({
      captures: capture.mock.calls.length,
      toasts: toast.mock.calls.length,
      reads: reads.length - 1,
    }).toEqual({ captures: 1, toasts: count, reads: count });
  };
  return { view, settled, capture, toast };
};

test("instructions retain the refused draft and refresh once per save", async () => {
  const { view, settled } = await mount(<OrganizationInstructionsCard />);
  const input = await view.findByRole("checkbox");
  fireEvent.click(input);
  const save = () =>
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  save();
  await settled();
  await waitFor(() => {
    expect(view.getByRole("checkbox", { checked: true }) === input).toBe(false);
  });
  status = 200;
  save();
  await settled();
  for (const body of writes) {
    expect(JSON.parse(body)).toEqual({
      aiInstructions: "- [x] Keep citations",
    });
  }
});

test("time policy reports a refusal once and retries the retained edit", async () => {
  const { view, settled } = await mount(<TimePolicyCard />);
  const days = (now: number) =>
    view.findByRole("spinbutton", {
      name: messages.settings.organization.timePolicy.editWindow,
      value: { now },
    });
  fireEvent.keyDown(await days(7), { key: "ArrowUp" });
  await days(8);
  const save = () =>
    fireEvent.click(
      view.getByRole("button", { name: messages.common.saveChanges }),
    );
  save();
  await settled();
  await waitFor(async () =>
    expect((await days(8)).closest("fieldset")?.disabled).toBe(false),
  );
  status = 200;
  save();
  await settled();
  for (const body of writes) {
    expect(JSON.parse(body)).toEqual({ timeEditWindowDays: 8 });
  }
});

test("a refused letterhead upload reports once and refreshes the revision before retry", async () => {
  status = 400;
  const { view, settled } = await mount(<OrganizationLetterheadCard />);
  const upload = async () => {
    const button = await view.findByRole("button", {
      name: messages.common.chooseFile,
    });
    await waitFor(() =>
      expect(button.getAttribute("aria-disabled")).not.toBe("true"),
    );
    fireEvent.click(button);
    const picker =
      document.querySelector('input[type="file"]') ??
      panic("Missing file chooser");
    fireEvent.change(picker, {
      target: { files: [new File(["doc"], "header.docx")] },
    });
  };
  await upload();
  await settled();
  status = 200;
  await upload();
  await settled();
  expect(writes).toEqual(["1", "2"]);
  await view.findByRole("button", { name: messages.common.letterhead.replace });
});

type FailedSaveOptions = {
  cause?: unknown;
  variables?: object;
  errorToast?: { title: string };
};

const failedSave = async ({
  cause,
  variables = {},
  errorToast,
}: FailedSaveOptions) => {
  const done = mock(() => undefined);
  const send = mock(async (_variables: object) => {
    throw cause;
  });
  const Save = () => {
    const mutation = useSettingsMutation({
      exceptionScope: { type: "handler", handlerId: "SettingsSave.test" },
      invalidate: ["settings"],
      mutationFn: send,
      ...(errorToast && { errorToast }),
    });
    return (
      <button
        type="button"
        onClick={async () => {
          await mutation.submit(variables);
          done();
        }}
      >
        {messages.common.save}
      </button>
    );
  };
  const { view, capture, toast } = await mount(<Save />);
  fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  expect({
    captures: capture.mock.calls.length,
    toasts: toast.mock.calls.length,
  }).toEqual({ captures: 1, toasts: 1 });
  return { toast, send };
};

test("a settings save without a local toast still offers sign-in on session expiry", async () => {
  setSessionMemberSeen(true);
  const { toast } = await failedSave({
    cause: new APIError({
      code: "permission_denied",
      message: "Sign in to continue.",
      status: 401,
    }),
  });
  expect(toast.mock.calls.at(0)?.[0]).toMatchObject({
    id: "session-expired",
    action: { label: messages.session.signIn },
  });
});

test("a string rejection is captured once even with a local error toast", async () => {
  await failedSave({
    cause: "offline",
    errorToast: { title: messages.errors.actionFailed },
  });
});

test("a blocking save reports a request preparation failure once", async () => {
  const { send } = await failedSave({
    variables: {
      get value() {
        throw new TypeError("Cannot fingerprint request");
      },
    },
  });
  expect(send).not.toHaveBeenCalled();
});

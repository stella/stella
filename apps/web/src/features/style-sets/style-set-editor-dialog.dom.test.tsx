import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import { ok } from "node:assert";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { StyleSetEditorSettings } from "@/features/style-sets/style-set-editor-types";
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/style-sets",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { StyleSetEditorDialog } = await import("./style-set-editor-dialog");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { stellaStyleEditorOptions, styleSetEditorOptions, styleSetsOptions } =
  await import("./style-set-queries");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const organizationId = MEMBER_SESSION.session.activeOrganizationId;
const styleSetId = "019a0000-0000-7000-8000-000000000003";
const editor = styleSetEditorOptions({ organizationId, styleSetId });
// happy-dom checks numeric steps using floating-point remainder, so 6 % 0.05
// blocks native submission even though 6 pt is a whole number of twips.
const settings = (fontFamily: string) => {
  const title = {
    fontFamily,
    fontSizePt: 16,
    bold: true,
    alignment: "left",
    spaceBeforePt: 0,
    spaceAfterPt: 0,
  } as const;
  const heading = {
    ...title,
    numberingFormat: "decimal",
    indentLeftPt: 24,
    hangingPt: 12,
  } as const;
  return {
    body: {
      fontFamily,
      fontSizePt: 11,
      alignment: "left",
      lineSpacing: "single",
      spaceAfterPt: 0,
    },
    title,
    level1: heading,
    level2: heading,
    level3: heading,
    numbering: { enabled: true },
    page: {
      paperSize: "a4",
      orientation: "portrait",
      marginTopPt: 72,
      marginBottomPt: 72,
      marginLeftPt: 72,
      marginRightPt: 72,
    },
  } satisfies StyleSetEditorSettings;
};
const initial = {
  name: "Lease",
  updatedAt: "2026-03-16T08:30:00.000Z",
  settings: settings("Cambria"),
};
const remote = {
  name: "Revised lease",
  updatedAt: "2026-03-16T09:30:00.000Z",
  settings: settings("Georgia"),
};

// Wait for React to consume a background result before checking the form.
// Waiting on the cache alone can pass before the editor has rendered.
const CacheObserver = () => {
  const query = useQuery(editor);
  useQuery(styleSetsOptions(organizationId));
  useQuery(stellaStyleEditorOptions(organizationId));
  return (
    <output>{query.isError ? "Refresh refused" : query.data?.name}</output>
  );
};

const mount = async (reply: "refuse" | "accept" = "refuse") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  // Nothing here observes the session, so it must outlive the zero gcTime.
  client.setQueryDefaults(sessionOptions.queryKey, { gcTime: Infinity });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  let response = initial;
  let failed = false;
  const posts: unknown[] = [];
  const reads: string[] = [];

  const refusal = Promise.withResolvers<undefined>();
  const closes: boolean[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      if (request.method === "GET") {
        reads.push(pathname);
      }

      if (pathname.endsWith("/style-sets/editor/preview")) {
        return Response.json(
          { message: "Preview unavailable" },
          { status: 503 },
        );
      }
      if (pathname.endsWith(`/style-sets/${styleSetId}/editor`)) {
        if (request.method === "GET") {
          return failed
            ? Response.json({ message: "Refresh unavailable" }, { status: 503 })
            : Response.json(response);
        }
        if (request.method === "POST") {
          posts.push(await request.json());
          if (reply === "accept") {
            response = remote;
            return Response.json({ id: styleSetId, name: remote.name });
          }
          await refusal.promise;
          return Response.json(
            {
              code: API_VERSION_CONFLICT_ERROR_CODE,
              message: "Style set changed",
            },
            { status: 409 },
          );
        }
      }
      if (pathname.endsWith("/style-sets/editor/stella")) {
        return Response.json({ settings: initial.settings });
      }
      if (pathname.endsWith("/style-sets") && request.method === "GET") {
        return Response.json({ items: [], nextCursor: null });
      }
      return Response.json({ message: "Unexpected request" }, { status: 500 });
    },
  );
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: organizationId,
                email: "lawyer@example.test",
                id: "user",
                image: null,
                name: "Lawyer",
                preferredName: null,
                timezoneId: "Europe/Prague",
                wordEditShortcut: null,
              }}
            >
              <CacheObserver />
              <StyleSetEditorDialog
                target={{ type: "saved", styleSetId }}
                onOpenChange={(open) => {
                  closes.push(open);
                }}
              />
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await screen.findByDisplayValue(initial.name);
  await screen.findByText(messages.styleSets.editor.previewFailed);
  const refresh = async (shouldFail: boolean) => {
    response = remote;
    failed = shouldFail;
    await act(
      async () => await client.invalidateQueries({ queryKey: editor.queryKey }),
    );
    await screen.findByText(failed ? "Refresh refused" : remote.name, {
      selector: "output",
    });
  };
  return { client, refresh, posts, reads, closes, refusal };
};

test("a clean editor follows a refreshed name and typography", async () => {
  const { refresh } = await mount();
  await refresh(false);
  expect(screen.getByDisplayValue(remote.name)).toBeDefined();
  expect(
    screen.queryAllByDisplayValue(remote.settings.body.fontFamily).length,
  ).toBeGreaterThan(0);
});

test.each([
  { failed: false, label: "revision" },
  { failed: true, label: "failure" },
])(
  "a dirty name keeps its original revision through a background $label and a refused save",
  async ({ failed }) => {
    const { refresh, posts, closes, refusal } = await mount();
    const draft = "Commercial lease";
    fireEvent.change(screen.getByDisplayValue(initial.name), {
      target: { value: draft },
    });
    await refresh(failed);
    expect(screen.getByDisplayValue(draft)).toBeDefined();
    const save = () =>
      screen.getByRole("button", { name: messages.common.save });
    const button = save();
    ok(button instanceof HTMLButtonElement);
    expect(button.type).toBe("submit");
    expect(isDisabledControl(button)).toBe(false);
    expect(button.form?.checkValidity()).toBe(true);
    act(() => {
      button.click();
    });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts).toEqual([
      {
        name: draft,
        settings: initial.settings,
        expectedUpdatedAt: initial.updatedAt,
      },
    ]);
    expect(
      screen
        .getByRole("button", { name: messages.common.loading })
        .closest("fieldset")?.disabled,
    ).toBe(true);
    await act(async () => {
      refusal.resolve(undefined);
      await refusal.promise;
    });
    await waitFor(() =>
      expect(save().closest("fieldset")?.disabled).toBe(false),
    );
    expect(save().getAttribute("aria-disabled")).not.toBe("true");
    expect(screen.getByDisplayValue(draft)).toBeDefined();
    expect(closes).toEqual([]);
  },
);

test("a saved style is read again in the list and the editor, not the built-in one", async () => {
  const { client, posts, reads, closes } = await mount("accept");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  reads.length = 0;
  fireEvent.change(screen.getByDisplayValue(initial.name), {
    target: { value: remote.name },
  });
  fireEvent.click(screen.getByRole("button", { name: messages.common.save }));
  await waitFor(() => expect(closes).toEqual([false]));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(posts).toHaveLength(1);
  expect(reads.toSorted()).toEqual([
    "/v1/style-sets",
    `/v1/style-sets/${styleSetId}/editor`,
  ]);
});

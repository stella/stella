import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/templates",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { templateDetailOptions, templateRecipesOptions } =
  await import("@/lib/knowledge/queries");
const { GuidanceFields } = await import("./template-guidance-fields");

const ORG = MEMBER_SESSION.session.activeOrganizationId;
const TEMPLATE = "44444444-4444-4444-8444-444444444444";
const patchSchema = v.record(v.string(), v.nullable(v.string()));

afterEach(() => {
  cleanup();
  mock.restore();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const mountGuidance = async () => {
  const version = { current: "2026-03-16T00:00:00.000Z" };
  const stored: Record<string, string | null> = {
    whenToUse: "Leases",
    whenNotToUse: null,
  };
  const saves: v.InferOutput<typeof patchSchema>[] = [];
  const reads: string[] = [];
  let answer = async (): Promise<Response | null> =>
    await Promise.resolve(null);
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      if (request.method === "POST") {
        const patch = v.parse(patchSchema, await request.json());
        const { expectedUpdatedAt, ...fields } = patch;
        expect(expectedUpdatedAt).toBe(version.current);
        saves.push(fields);
        const refused = await answer();
        if (refused) {
          return refused;
        }
        Object.assign(stored, fields);
        return Response.json({
          id: TEMPLATE,
          updatedAt: new Date(saves.length).toISOString(),
        });
      }
      reads.push(path);
      return Response.json(
        path.endsWith("/template-recipes")
          ? { recipes: [] }
          : { id: TEMPLATE, ...stored },
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const toast = spyOn(stellaToast, "add").mockReturnValue("guidance-toast");
  const Host = ({ tab }: { tab: "guidance" | "fields" }) => {
    const { data } = useQuery(templateDetailOptions(ORG, TEMPLATE));
    useQuery(templateRecipesOptions(ORG));
    return tab === "guidance" && data && "whenToUse" in data ? (
      <GuidanceFields
        version={version}
        templateId={TEMPLATE}
        whenNotToUse={data.whenNotToUse}
        whenToUse={data.whenToUse}
      />
    ) : null;
  };
  const view = (tab: "guidance" | "fields") => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <Host tab={tab} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(view("guidance"));
  const use = await screen.findByLabelText(messages.common.whenToUse);
  const avoid = screen.getByLabelText(messages.templates.whenNotToUse);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  reads.length = 0;
  return {
    use,
    avoid,
    stored,
    saves,
    reads,
    toast,
    /** Shows another tab, then this one again; returns the new note field. */
    switchTabs: () => {
      rerender(view("fields"));
      rerender(view("guidance"));
      return screen.getByLabelText(messages.common.whenToUse);
    },
    answerWith: (next: typeof answer) => {
      answer = next;
    },
    settled: async () =>
      await waitFor(() => expect(client.isFetching()).toBe(0)),
  };
};

const type = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });

test("text typed during a save survives the refresh and is stored after it", async () => {
  const guidance = await mountGuidance();
  const held = deferred<undefined>();
  guidance.answerWith(async () => {
    await held.promise;
    return null;
  });
  type(guidance.use, "Office leases");
  fireEvent.blur(guidance.use);
  await waitFor(() => expect(guidance.saves).toHaveLength(1));
  type(guidance.use, "Office leases over five years");
  fireEvent.blur(guidance.use);
  held.resolve(undefined);

  await waitFor(() =>
    expect(guidance.stored["whenToUse"]).toBe("Office leases over five years"),
  );
  await guidance.settled();
  expect(guidance.saves).toEqual([
    { whenToUse: "Office leases" },
    { whenToUse: "Office leases over five years" },
  ]);
  expect(guidance.use).toHaveProperty("value", "Office leases over five years");
  expect(new Set(guidance.reads)).toEqual(
    new Set([`/v1/templates/${TEMPLATE}`]),
  );
});

test("saving one note leaves the other note's unsaved text and stored value alone", async () => {
  const guidance = await mountGuidance();
  type(guidance.avoid, "Consumer contracts");
  type(guidance.use, "Office leases");
  fireEvent.blur(guidance.use);
  await waitFor(() => expect(guidance.reads).toHaveLength(1));
  await guidance.settled();
  expect(guidance.saves).toEqual([{ whenToUse: "Office leases" }]);
  expect(guidance.avoid).toHaveProperty("value", "Consumer contracts");
  expect(guidance.stored["whenNotToUse"]).toBeNull();
});

test("a refused note keeps its text and says why", async () => {
  const guidance = await mountGuidance();
  guidance.answerWith(
    async () =>
      await Promise.resolve(
        Response.json(
          { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Refused" },
          { status: 409 },
        ),
      ),
  );
  type(guidance.use, "Office leases");
  fireEvent.blur(guidance.use);
  await waitFor(() => expect(guidance.toast).toHaveBeenCalledTimes(1));
  expect(guidance.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      description: messages.errors.apiCodes.versionConflict,
    }),
  );
  expect(guidance.use).toHaveProperty("value", "Office leases");
  expect(guidance.reads).toEqual([]);
});

test("a note changed back after switching tabs during its save is stored last", async () => {
  const guidance = await mountGuidance();
  const held = deferred<undefined>();
  guidance.answerWith(async () => {
    await held.promise;
    return null;
  });
  type(guidance.use, "Office leases");
  fireEvent.blur(guidance.use);
  await waitFor(() => expect(guidance.saves).toHaveLength(1));

  const reopened = guidance.switchTabs();
  expect(reopened).toHaveProperty("value", "Office leases");
  type(reopened, "Leases");
  fireEvent.blur(reopened);
  held.resolve(undefined);

  await waitFor(() => expect(guidance.saves).toHaveLength(2));
  await guidance.settled();
  expect(guidance.saves).toEqual([
    { whenToUse: "Office leases" },
    { whenToUse: "Leases" },
  ]);
  expect(guidance.stored["whenToUse"]).toBe("Leases");
});

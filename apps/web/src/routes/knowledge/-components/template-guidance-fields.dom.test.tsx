import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/templates",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { pageWorkSettled } = await import("@/lib/account/page-work");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { templateDetailOptions, templateRecipesOptions } =
  await import("@/lib/knowledge/queries");
const { GuidanceFields } = await import("./template-guidance-fields");

const ORG = MEMBER_SESSION.session.activeOrganizationId;
const TEMPLATE = "44444444-4444-4444-8444-444444444444";
const patchSchema = v.record(v.string(), v.nullable(v.string()));

const { releaseClientKeyedState } =
  await import("@/lib/account/query-client-state");
const visitors = new Set<InstanceType<typeof QueryClient>>();
const disposeGuidance = () => {
  cleanup();
  for (const visitor of visitors) {
    releaseClientKeyedState(visitor);
  }
  visitors.clear();
  mock.restore();
  globalThis.fetch = originalFetch;
};
afterEach(disposeGuidance);
afterAll(async () => await unregisterDomEnvironment());

const mountGuidance = async () => {
  const version = { current: "2026-03-16T00:00:00.000Z" };
  let stamp = version.current;
  const advance = () => {
    stamp = new Date(Date.parse(stamp) + 1).toISOString();
  };
  const stored: Record<string, string | null> = {
    whenToUse: "Leases",
    whenNotToUse: null,
  };
  const saves: v.InferOutput<typeof patchSchema>[] = [];
  const reads: string[] = [];
  let role = "owner";
  let unavailable = false;
  let readStatus = 503;
  let answer = async (): Promise<Response | null> =>
    await Promise.resolve(null);
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith("/get-active-member-role")) {
        return Response.json({ role });
      }
      if (path.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      if (request.method === "POST") {
        const patch = v.parse(patchSchema, await request.json());
        const { expectedUpdatedAt, ...fields } = patch;
        saves.push(fields);
        expect(expectedUpdatedAt).toBe(version.current);
        if (expectedUpdatedAt !== stamp) {
          return Response.json(
            { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Refused" },
            { status: 409 },
          );
        }
        const refused = await answer();
        if (refused) {
          return refused;
        }
        Object.assign(stored, fields);
        advance();
        return Response.json({
          id: TEMPLATE,
          updatedAt: stamp,
        });
      }
      reads.push(path);
      if (unavailable) {
        return Response.json(
          { message: "Read unavailable" },
          { status: readStatus },
        );
      }
      return Response.json(
        path.endsWith("/template-recipes")
          ? { recipes: [] }
          : { id: TEMPLATE, updatedAt: stamp, ...stored },
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  visitors.add(client);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  client.setQueryData(roleOptions.queryKey, "owner");
  const toast = spyOn(stellaToast, "add").mockReturnValue("guidance-toast");
  const Host = ({ tab }: { tab: "guidance" | "fields" }) => {
    const { data, refetch } = useQuery(templateDetailOptions(ORG, TEMPLATE));
    useQuery(templateRecipesOptions(ORG));
    return tab === "guidance" && data && "whenToUse" in data ? (
      <GuidanceFields
        updatedAt={data.updatedAt}
        refresh={refetch}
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
    advance,
    reload: async () => {
      version.current = stamp;
      await client.invalidateQueries();
    },
    role: (nextRole: "owner" | "intern") =>
      act(() => {
        role = nextRole;
        client.setQueryData(roleOptions.queryKey, nextRole);
      }),
    setUnavailable: (value: boolean, status = 503) => {
      readStatus = status;
      unavailable = value;
    },
    toast,
    changeElsewhere: async (field: string) => {
      stored[field] = "Their guidance";
      advance();
      version.current = stamp;
      await client.invalidateQueries();
    },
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

const withGuidance = async (
  check: (guidance: Awaited<ReturnType<typeof mountGuidance>>) => Promise<void>,
) => {
  try {
    await check(await mountGuidance());
  } finally {
    disposeGuidance();
  }
};
const finishWrites = async () =>
  await act(async () => {
    await pageWorkSettled(AbortSignal.timeout(1500));
  });

test("both guidance notes wait for edit permission to return", async () => {
  const g = await mountGuidance();
  type(g.use, "Draft one");
  type(g.avoid, "Draft two");
  g.role("intern");
  await waitFor(() => expect(g.use).toHaveProperty("readOnly", true));
  expect(g.use).toHaveProperty("value", "Leases");
  expect(g.avoid).toHaveProperty("readOnly", true);
  expect(screen.getByText("Draft one")).toBeTruthy();
  expect(screen.getByText("Draft two")).toBeTruthy();
  expect(screen.getAllByText(messages.common.notSaved)).toHaveLength(2);
  fireEvent.blur(g.use);
  fireEvent.blur(g.avoid);
  await finishWrites();
  expect(isTypedTextHeld()).toBe(true);
  g.role("owner");
  await waitFor(() => expect(g.use).toHaveProperty("readOnly", false));
  expect(
    await screen.findByLabelText(messages.common.whenToUse),
  ).toHaveProperty("value", "Draft one");
  expect(screen.getByLabelText(messages.templates.whenNotToUse)).toHaveProperty(
    "value",
    "Draft two",
  );
  expect(g.saves).toHaveLength(0);
});

test("repeated guidance text keeps the newest edit across queued answers", async () => {
  await assertProperty(
    "repeated guidance text keeps the newest edit across queued answers",
    fc.asyncProperty(
      fc.boolean(),
      fc.array(fc.nat(999), { minLength: 1, maxLength: 4 }),
      async (reverse, middle) =>
        await withGuidance(async (g) => {
          const input = reverse ? g.avoid : g.use;
          const key = reverse ? "whenNotToUse" : "whenToUse";
          const held = deferred<undefined>();
          g.answerWith(async () => {
            await held.promise;
            return null;
          });
          type(input, "Repeated");
          fireEvent.blur(input);
          for (const n of middle) {
            type(input, `Middle ${n}`);
            fireEvent.blur(input);
          }
          type(input, "Repeated");
          held.resolve(undefined);
          await finishWrites();
          expect(input).toHaveProperty("value", "Repeated");
          fireEvent.blur(input);
          await finishWrites();
          expect(g.stored[key]).toBe("Repeated");
        }),
    ),
    { numRuns: 10 },
  );
});

test("a guidance undo still submits after a lost answer", async () => {
  await assertProperty(
    "a guidance undo still submits after a lost answer",
    fc.asyncProperty(
      fc.boolean(),
      fc.nat(1000),
      async (reverse, n) =>
        await withGuidance(async (g) => {
          const input = reverse ? g.avoid : g.use;
          const key = reverse ? "whenNotToUse" : "whenToUse";
          const original = g.stored[key] ?? null;
          const text = `Changed ${n}`;
          g.answerWith(async () => {
            g.stored[key] = text;
            g.advance();
            g.setUnavailable(true);
            throw new TypeError("Lost answer");
          });
          type(input, text);
          fireEvent.blur(input);
          await finishWrites();
          expect(g.stored[key]).toBe(text);
          g.setUnavailable(false);
          g.answerWith(async () => null);
          type(input, original ?? "");
          fireEvent.blur(input);
          await finishWrites();
          expect(g.saves.at(1)).toEqual({ [key]: original });
          expect(g.stored[key]).toBe(text);
          await act(async () => await g.changeElsewhere(key));
          expect(await screen.findByText("Their guidance")).toBeTruthy();
          fireEvent.click(
            screen.getByRole("button", { name: messages.clauses.keepMyText }),
          );
          await finishWrites();
          expect(g.stored[key]).toBe(original);
        }),
    ),
    { numRuns: 10 },
  );
});

test("a cached guidance reopen retains the undo until a later read", async () => {
  await assertProperty(
    "a cached guidance reopen retains the undo until a later read",
    fc.asyncProperty(
      fc.boolean(),
      fc.integer({ min: 1, max: 3 }),
      fc.nat(999),
      async (reverse, visits, n) =>
        await withGuidance(async (g) => {
          const input = reverse ? g.avoid : g.use;
          const key = reverse ? "whenNotToUse" : "whenToUse";
          const original = g.stored[key] ?? null;
          const text = `Changed ${n}`;
          g.answerWith(async () => {
            g.stored[key] = text;
            g.advance();
            g.setUnavailable(true);
            throw new TypeError("Lost answer");
          });
          type(input, text);
          fireEvent.blur(input);
          await finishWrites();
          type(input, original ?? "");
          for (let i = 0; i < visits; i += 1) {
            g.switchTabs();
            expect(isTypedTextHeld()).toBe(true);
          }
          g.setUnavailable(false);
          g.answerWith(async () => null);
          await act(async () => await g.reload());
          const reopened = screen.getByLabelText(
            reverse
              ? messages.templates.whenNotToUse
              : messages.common.whenToUse,
          );
          expect(reopened).toHaveProperty("value", original ?? "");
          expect(
            screen.queryByRole("button", { name: messages.clauses.keepMyText }),
          ).toBeNull();
          fireEvent.blur(reopened);
          await finishWrites();
          expect(g.stored[key]).toBe(original);
        }),
    ),
    { numRuns: 10 },
  );
});

test("typing in the sibling during a guidance save follows only its unchanged read", async () => {
  await assertProperty(
    "typing in the sibling during a guidance save follows only its unchanged read",
    fc.asyncProperty(
      fc.boolean(),
      fc.array(fc.nat(99), { minLength: 1, maxLength: 4 }),
      fc.boolean(),
      async (reverse, letters, changed) =>
        await withGuidance(async (g) => {
          const held = deferred<undefined>();
          const input = reverse ? g.avoid : g.use;
          const sibling = reverse ? g.use : g.avoid;
          const key = reverse ? "whenToUse" : "whenNotToUse";
          g.answerWith(async () => {
            await held.promise;
            if (changed) {
              g.stored[key] = "Their guidance";
            }
            return null;
          });
          type(input, "First");
          fireEvent.blur(input);
          let text = "Second";
          for (const letter of letters) {
            text += String(letter);
            type(sibling, text);
          }
          held.resolve(undefined);
          await finishWrites();
          await act(async () => await g.reload());
          expect(sibling).toHaveProperty("value", text);
          fireEvent.blur(sibling);
          await finishWrites();
          expect(g.stored[key]).toBe(changed ? "Their guidance" : text);
          expect(g.saves).toHaveLength(changed ? 1 : 2);
          if (changed) {
            expect(screen.getByText("Their guidance")).toBeTruthy();
          }
        }),
    ),
    { numRuns: 10 },
  );
});

test("a sibling retries a failed guidance read before writing", async () => {
  await assertProperty(
    "a sibling retries a failed guidance read before writing",
    fc.asyncProperty(
      fc.boolean(),
      fc.nat(999),
      fc.constantFrom("once", "always", "retry", "changed"),
      async (reverse, n, mode) =>
        await withGuidance(async (g) => {
          const input = reverse ? g.avoid : g.use;
          const sibling = reverse ? g.use : g.avoid;
          const key = reverse ? "whenToUse" : "whenNotToUse";
          const text = `Second ${n}`;
          // One non-retryable query failure per explicit read.
          g.setUnavailable(true, 400);
          type(input, "First");
          type(sibling, text);
          fireEvent.blur(input);
          await finishWrites();
          await g.settled();
          expect(g.reads).toHaveLength(1);
          if (mode === "changed") {
            g.stored[key] = "Another edit";
            g.advance();
          }
          if (mode === "once" || mode === "changed") {
            g.setUnavailable(false);
          }
          const blur = async () => {
            fireEvent.blur(sibling);
            await finishWrites();
            await g.settled();
          };
          await blur();
          if (mode === "always" || mode === "retry") {
            expect(g.saves).toHaveLength(1);
            expect(g.reads).toHaveLength(2);
            expect(isTypedTextHeld()).toBe(true);
            expect(sibling).toHaveProperty("value", text);
            expect(g.toast).toHaveBeenCalled();
            if (mode === "retry") {
              g.setUnavailable(false);
            }
            await blur();
          }
          if (mode === "always" || mode === "changed") {
            expect(g.saves).toHaveLength(1);
            expect(isTypedTextHeld()).toBe(true);
            expect(sibling).toHaveProperty("value", text);
            if (mode === "changed") {
              expect(await screen.findByText("Another edit")).toBeTruthy();
            } else {
              expect(g.reads).toHaveLength(3);
            }
          } else {
            expect(g.saves).toHaveLength(2);
            expect(g.stored[key]).toBe(text);
          }
        }),
    ),
    { numRuns: 12 },
  );
});

test("overlapping edits to both guidance fields follow the record revision", async () => {
  await assertProperty(
    "overlapping edits to both guidance fields follow the record revision",
    fc.asyncProperty(
      fc.boolean(),
      fc.array(fc.boolean(), { maxLength: 4 }),
      async (reverse, tail) =>
        await withGuidance(async (g) => {
          const held = deferred<undefined>();
          g.answerWith(async () => {
            await held.promise;
            return null;
          });
          const intended = { whenToUse: "", whenNotToUse: "" };
          for (const [index, other] of [reverse, !reverse, ...tail].entries()) {
            const input = other ? g.avoid : g.use;
            const text = `Guidance ${index}`;
            intended[other ? "whenNotToUse" : "whenToUse"] = text;
            type(input, text);
            fireEvent.blur(input);
          }
          held.resolve(undefined);
          await finishWrites();
          expect(g.stored).toEqual(intended);
          expect(g.toast).not.toHaveBeenCalled();
        }),
    ),
    { numRuns: 10 },
  );
});

test.each([
  { field: "whenToUse", label: messages.common.whenToUse },
  { field: "whenNotToUse", label: messages.templates.whenNotToUse },
] as const)(
  "reopening $field waits for a decision before updating the stored guidance",
  async ({ field, label }) => {
    const guidance = await mountGuidance();
    guidance.answerWith(async () =>
      Response.json(
        { code: API_VERSION_CONFLICT_ERROR_CODE, message: "Refused" },
        { status: 409 },
      ),
    );
    const note = screen.getByLabelText(label);
    type(note, "My guidance");
    fireEvent.blur(note);
    await finishWrites();
    expect(guidance.toast).toHaveBeenCalled();
    guidance.answerWith(async () => null);
    await act(async () => await guidance.changeElsewhere(field));
    guidance.switchTabs();
    const reopened = screen.getByLabelText(label);
    expect(reopened).toHaveProperty("value", "My guidance");
    expect(screen.getByText("Their guidance")).toBeTruthy();
    type(reopened, "My revised guidance");
    fireEvent.blur(reopened);
    expect(guidance.saves).toHaveLength(1);
    expect(guidance.stored[field]).toBe("Their guidance");
    fireEvent.click(
      screen.getByRole("button", { name: messages.clauses.keepMyText }),
    );
    await finishWrites();
    expect(guidance.stored[field]).toBe("My revised guidance");
    await guidance.settled();
    expect(guidance.saves).toHaveLength(2);
    expect(screen.queryByText("Their guidance")).toBeNull();
  },
);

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
  type(guidance.use, "Office leases");
  guidance.stored["whenToUse"] = "Their guidance";
  guidance.advance();
  fireEvent.blur(guidance.use);
  await waitFor(() => expect(guidance.toast).toHaveBeenCalledTimes(1));
  expect(guidance.toast).toHaveBeenCalledWith(
    expect.objectContaining({
      description: messages.errors.apiCodes.versionConflict,
    }),
  );
  expect(guidance.use).toHaveProperty("value", "Office leases");
  expect(await screen.findByText("Their guidance")).toBeTruthy();
  await guidance.settled();
  expect(guidance.reads).toEqual([`/v1/templates/${TEMPLATE}`]);
  expect(guidance.saves).toHaveLength(1);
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

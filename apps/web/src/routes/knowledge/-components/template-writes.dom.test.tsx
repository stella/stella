import type { PropsWithChildren } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/knowledge/templates",
});
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const {
  templateClausesOptions,
  templateDetailOptions,
  templateRecipesOptions,
} = await import("@/lib/knowledge/queries");
const { memberTemplatesActions } =
  await import("@/features/knowledge/member/member-templates");
const { useUpdateTemplate } =
  await import("@/features/knowledge/member/use-update-template");
const { useOpenTemplate } =
  await import("@/routes/knowledge/-member/use-open-template");
const { toSafeId } = await import("@/lib/safe-id");
const { useLinkTemplateClause } = await import("./use-link-template-clause");
const { useSaveTemplateDocument } =
  await import("./use-save-template-document");

const ORG = MEMBER_SESSION.session.activeOrganizationId;
const TEMPLATE = "44444444-4444-4444-8444-444444444444";
const LINKS = {
  first: "11111111-1111-4111-8111-111111111111",
  second: "22222222-2222-4222-8222-222222222222",
  third: "33333333-3333-4333-8333-333333333333",
};
const DETAIL = `GET /v1/templates/${TEMPLATE}`;
const CLAUSES = `GET /v1/templates/${TEMPLATE}/clauses`;

afterEach(() => {
  cleanup();
  mock.restore();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

type Answer = (
  call: string,
  request: Request,
) => Promise<Response | null> | Response | null;

/** The template API with every request logged, under one signed-in member. */
const templateServer = () => {
  const requests: string[] = [];
  let answer: Answer = () => null;
  let hash = "first";
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/auth/")) {
        return Response.json(MEMBER_SESSION);
      }
      const call = `${request.method} ${path}`;
      requests.push(call);
      const special = await answer(call, request);
      if (special) {
        return special;
      }
      if (path.endsWith("/template-recipes")) {
        return Response.json({ recipes: [] });
      }
      if (path.endsWith("/clauses")) {
        return Response.json({ links: [] });
      }
      return Response.json({
        id: TEMPLATE,
        name: "Lease",
        updatedAt: "2026-03-16T00:00:00.000Z",
        download: { downloadUrl: "https://storage.example.test", sha256: hash },
      });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {children}
      </IntlProvider>
    </QueryClientProvider>
  );
  return {
    client,
    requests,
    wrapper,
    answerWith: (next: Answer) => {
      answer = next;
    },
    storeHash: (next: string) => {
      hash = next;
    },
    settled: async () =>
      await waitFor(() => expect(client.isFetching()).toBe(0)),
  };
};

const refused = () =>
  Response.json(
    { code: "conflict", message: "Refused by the server" },
    { status: 409 },
  );

/** One write beside the views that show template data. */
const mountWrite = async <TWrite,>(useWrite: () => TWrite) => {
  const server = templateServer();
  const { result } = renderHook(
    () => {
      useQuery(templateDetailOptions(ORG, TEMPLATE));
      useQuery(templateClausesOptions(ORG, TEMPLATE));
      useQuery(templateRecipesOptions(ORG));
      return useWrite();
    },
    { wrapper: server.wrapper },
  );
  await server.settled();
  server.requests.length = 0;
  return { ...server, write: result };
};

test("a template edit is read again without its clause links or the recipes", async () => {
  const { write, requests, settled } = await mountWrite(useUpdateTemplate);
  await act(
    async () =>
      await write.current({
        templateId: TEMPLATE,
        version: { current: "2026-03-16T00:00:00.000Z" },
        patch: { name: "Sublease" },
      }),
  );
  await settled();
  expect(requests).toEqual([`POST /v1/templates/${TEMPLATE}`, DETAIL]);
});

test("one template's quick edits reach the server in the order they were made", async () => {
  const { write, requests, answerWith, settled } = await mountWrite(() => ({
    list: useUpdateTemplate(),
    studio: useUpdateTemplate(),
  }));
  const POST = `POST /v1/templates/${TEMPLATE}`;
  const held = deferred<undefined>();
  answerWith(async (call) => {
    if (call.startsWith("POST")) {
      await held.promise;
    }
    return null;
  });
  const edit = {
    templateId: TEMPLATE,
    version: { current: "2026-03-16T00:00:00.000Z" },
    patch: { name: "Sublease" },
  };
  const saves = [write.current.list(edit), write.current.studio(edit)];
  // Another template does not wait for this one.
  const other = write.current.list({ ...edit, templateId: LINKS.first });
  const OTHER = `POST /v1/templates/${LINKS.first}`;
  await waitFor(() => expect(requests).toEqual([POST, OTHER]));
  held.resolve(undefined);
  await act(async () => {
    await Promise.all([...saves, other]);
  });
  await settled();
  expect(requests.filter((call) => call === POST)).toHaveLength(2);
});

test.each(["document", "name"])(
  "the template studio shares a revision across writes, %s first",
  async (first) => {
    const { write, answerWith, settled } = await mountWrite(() => ({
      document: useSaveTemplateDocument(TEMPLATE),
      name: useUpdateTemplate(),
    }));
    const stamps: [string, string, string] = [
      "2026-03-16T00:00:00.000Z",
      "2026-03-16T00:00:01.000Z",
      "2026-03-16T00:00:02.000Z",
    ];
    const version = { current: "2026-03-16T00:00:00.000Z" };
    const held = deferred<undefined>();
    const revisions: unknown[] = [];
    answerWith(async (call, req) => {
      if (req.method !== "POST") {
        return null;
      }
      if (call.endsWith("/document")) {
        revisions.push((await req.formData()).get("expectedUpdatedAt"));
      } else {
        const body: { expectedUpdatedAt: string } = await req.json();
        revisions.push(body.expectedUpdatedAt);
      }
      const index = revisions.length;
      if (index === 1) {
        await held.promise;
      }
      return Response.json({ id: TEMPLATE, updatedAt: stamps[index] });
    });
    const doc = async () =>
      await write.current.document({
        version,
        file: new File(["docx"], "lease.docx"),
        slotRenames: [],
      });
    const name = async () =>
      await write.current.name({
        templateId: TEMPLATE,
        version,
        patch: { name: "Sublease" },
      });
    const firstWrite = first === "document" ? doc() : name();
    await waitFor(() => expect(revisions).toHaveLength(1));
    const second = first === "document" ? name() : doc();
    held.resolve(undefined);
    await act(async () => {
      await Promise.all([firstWrite, second]);
    });
    await settled();
    expect(revisions).toEqual(stamps.slice(0, 2));
    expect(version.current).toBe(stamps[2]);
  },
);

test("a refused template edit rejects and reads nothing again", async () => {
  const { write, requests, answerWith } = await mountWrite(useUpdateTemplate);
  answerWith((call) => (call.startsWith("POST") ? refused() : null));
  let failure: unknown = null;
  await act(async () => {
    await write
      .current({
        templateId: TEMPLATE,
        version: { current: "2026-03-16T00:00:00.000Z" },
        patch: { name: "Sublease" },
      })
      .catch((error: unknown) => {
        failure = error;
      });
  });
  expect(failure).toMatchObject({ status: 409 });
  expect(requests).toEqual([`POST /v1/templates/${TEMPLATE}`]);
});

test("a deleted template is dropped from the template views", async () => {
  const { write, requests, settled } = await mountWrite(
    memberTemplatesActions.useTemplateActions,
  );
  await act(async () => {
    await write.current.remove(TEMPLATE);
  });
  await settled();
  expect(requests).toContain(DETAIL);
  expect(requests).not.toContain(CLAUSES);
});

test("only the template's own not-found answer counts as deleted", async () => {
  const { write, answerWith } = await mountWrite(
    memberTemplatesActions.useTemplateActions,
  );
  const outcome = async (code: string) => {
    answerWith((call) =>
      call.startsWith("DELETE")
        ? Response.json({ code, message: "Not found" }, { status: 404 })
        : null,
    );
    return await act(
      async () =>
        await Result.tryPromise(
          async () => await write.current.remove(TEMPLATE),
        ),
    );
  };
  expect((await outcome("template_not_found")).isOk()).toBe(true);
  expect((await outcome("not_found")).isErr()).toBe(true);
});

test("a linked clause reads the links again and leaves the template alone", async () => {
  const { write, requests, settled } = await mountWrite(() =>
    useLinkTemplateClause(TEMPLATE),
  );
  await act(async () => {
    await write.current({ clauseId: toSafeId<"clause">(LINKS.first) });
  });
  await settled();
  expect(requests).toEqual([`PUT /v1/templates/${TEMPLATE}/clauses`, CLAUSES]);
});

const rename = (linkId: string, slotName: string) => ({
  linkId,
  slotName,
  fromSlot: "old",
});
const patchCall = (linkId: string) =>
  `PATCH /v1/templates/${TEMPLATE}/clauses/${linkId}`;

test("a document save is read back only after its last slot rename", async () => {
  const { write, requests, answerWith, settled } = await mountWrite(() =>
    useSaveTemplateDocument(TEMPLATE),
  );
  const held = deferred<undefined>();
  answerWith(async (call) => {
    if (call === patchCall(LINKS.second)) {
      await held.promise;
    }
    return null;
  });
  const saving = write.current({
    version: { current: "2026-03-16T00:00:00.000Z" },
    file: new File(["docx"], "lease.docx"),
    slotRenames: [rename(LINKS.first, "a"), rename(LINKS.second, "b")],
  });
  const writes = [
    `POST /v1/templates/${TEMPLATE}/document`,
    patchCall(LINKS.first),
    patchCall(LINKS.second),
  ];
  await waitFor(() => expect(requests).toEqual(writes));
  held.resolve(undefined);
  await act(async () => {
    expect((await saving).refusal).toBeNull();
  });
  await settled();
  expect(requests.slice(0, writes.length)).toEqual(writes);
  expect(requests.slice(writes.length).toSorted()).toEqual([DETAIL, CLAUSES]);
});

test("a refused slot rename stops the later ones and keeps the stored document's refresh", async () => {
  const { write, requests, answerWith, settled } = await mountWrite(() =>
    useSaveTemplateDocument(TEMPLATE),
  );
  answerWith((call) => {
    if (call === patchCall(LINKS.first)) {
      return Response.json(
        { code: "template_clause_link_not_found", message: "Gone" },
        { status: 404 },
      );
    }
    return call === patchCall(LINKS.second) ? refused() : null;
  });
  const steps = [
    rename(LINKS.first, "a"),
    rename(LINKS.second, "b"),
    rename(LINKS.third, "c"),
  ];
  await act(async () => {
    const saved = await write.current({
      version: { current: "2026-03-16T00:00:00.000Z" },
      file: new File(["docx"], "lease.docx"),
      slotRenames: steps,
    });
    expect(saved.resolved).toEqual(steps.slice(0, 1));
    expect(saved.refusal?.cause).toMatchObject({ status: 409 });
  });
  await settled();
  expect(requests).not.toContain(patchCall(LINKS.third));
  expect(requests).toContain(DETAIL);
  expect(requests).toContain(CLAUSES);
});

test("a slot rename refused for lost access stays pending", async () => {
  const { write, answerWith } = await mountWrite(() =>
    useSaveTemplateDocument(TEMPLATE),
  );
  answerWith((call) =>
    call === patchCall(LINKS.first)
      ? Response.json(
          { code: "not_found", message: "Not found" },
          { status: 404 },
        )
      : null,
  );
  await act(async () => {
    const saved = await write.current({
      version: { current: "2026-03-16T00:00:00.000Z" },
      file: new File(["docx"], "lease.docx"),
      slotRenames: [rename(LINKS.first, "a")],
    });
    expect(saved.resolved).toEqual([]);
    expect(saved.refusal?.cause).toMatchObject({ status: 404 });
  });
});

test("a reopened template waits for the document its last save stored", async () => {
  const server = templateServer();
  const { client, wrapper, settled } = server;
  await client.query(templateDetailOptions(ORG, TEMPLATE));
  server.storeHash("second");
  await client.invalidateQueries({ refetchType: "none" });
  const opened: string[] = [];
  renderHook(
    () => {
      const { detail, state } = useOpenTemplate(ORG, TEMPLATE);
      if (state === "ready" && detail) {
        opened.push(detail.download.sha256);
      }
    },
    { wrapper },
  );
  await settled();
  await waitFor(() => expect(opened).not.toHaveLength(0));
  expect(new Set(opened)).toEqual(new Set(["second"]));
});

test("an open template stays open while a refresh runs and when it fails", async () => {
  const server = templateServer();
  const states: string[] = [];
  const { result } = renderHook(
    () => {
      const { state } = useOpenTemplate(ORG, TEMPLATE);
      states.push(state);
      return state;
    },
    { wrapper: server.wrapper },
  );
  await waitFor(() => expect(result.current).toBe("ready"));
  states.length = 0;
  server.answerWith(refused);
  await act(async () => {
    await server.client.invalidateQueries();
  });
  await server.settled();
  expect(new Set(states)).toEqual(new Set(["ready"]));
});

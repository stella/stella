import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  type Mock,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  CLAUSE_DIRECTIVES_INVALID_CODE,
  CLAUSE_VERSION_LIMIT_ERROR_CODE,
} from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import type { ClauseParagraph } from "@/components/templates/clause-editor-types";
import arabicMessages from "@/i18n/langs/ar.json";
import englishMessages from "@/i18n/langs/en.json";

import type { ClauseDetailTransport, ClauseHead } from "./clause-detail";
import type { ClauseBodyWrite } from "./use-clause-body-save";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
// Importing the real page also initializes the auth client. Its unauthenticated
// session probe is the only ambient transport this harness permits.
let fetchBoundary: Mock<typeof globalThis.fetch>;
const { QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, renderHook, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { Editor } = await import("@tiptap/core");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { useClauseNavStore } =
  await import("@/stores/knowledge/clause-nav-store");
const { stellaToast } = await import("@stll/ui/toast");
const { toAPIError } = await import("@/lib/errors/api");
const {
  knowledgeKeys,
  clauseDetailOptions,
  templateClausesOptions,
  templateFillDiscoverOptions,
  templateRecipesOptions,
} = await import("@/lib/knowledge/queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { DetailContent } = await import("./clause-detail");
const { clauseBodyToTipTap } = await import("./clause-editor-tiptap");
const A = [{ text: "Initial clause" }];
const B = [{ text: "Edited clause" }];
const C = [{ text: "Later edit" }];
const R1 = [{ text: "First reviewed revision" }];
const R2 = [{ text: "Second reviewed revision" }];
const HISTORY = [{ text: "Historical clause" }];
const REMOTE = [{ text: "Another writer" }];
const VERSION = {
  id: "version_1",
  version: 1,
  createdAt: "2026-01-01T00:00:00Z",
};
const DETAIL = {
  id: "clause_1",
  title: "Clause title",
  categoryId: null,
  description: null,
  usageNotes: null,
  language: null,
  body: A,
  currentVersion: 1,
  createdAt: VERSION.createdAt,
  updatedAt: VERSION.createdAt,
  variants: [
    {
      id: "variant_1",
      label: "Alternative",
      body: HISTORY,
      sortOrder: 0,
      createdAt: VERSION.createdAt,
      updatedAt: VERSION.createdAt,
    },
  ],
  versions: [VERSION],
} satisfies Parameters<typeof DetailContent>[0]["detail"];
type Operation =
  | { type: "save"; write: ClauseBodyWrite }
  | { type: "restore"; versionId: string; expectedBody: ClauseParagraph[] }
  | {
      type: "promote";
      body: ClauseParagraph[];
      expectedBody: ClauseParagraph[];
    };

beforeEach(() => {
  jest.useFakeTimers();
  fetchBoundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        let url;
        if (typeof input === "string") {
          url = new URL(input, "http://localhost:3000");
        } else if (input instanceof URL) {
          url = input;
        } else {
          url = new URL(input.url);
        }
        if (url.pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        throw new Error(
          `unexpected network transport in clause test: ${url.pathname}`,
        );
      },
      { preconnect: () => undefined },
    ),
  );
});

afterEach(() => {
  mock.restore();
  cleanup();
});
afterAll(async () => {
  fetchBoundary.mockRestore();
  jest.restoreAllMocks();
  await unregisterDomEnvironment();
});

const mountDetail = (locale: "en" | "ar" = "en") => {
  const messages = locale === "ar" ? arabicMessages : englishMessages;
  const requests: (Operation & {
    deferred: ReturnType<typeof Promise.withResolvers<ClauseHead>>;
  })[] = [];
  const starts = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<undefined>>
  >();
  const rewrites: ReturnType<
    typeof Promise.withResolvers<ClauseParagraph[]>
  >[] = [];
  const rewriteStarts = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<undefined>>
  >();
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  queryClient.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    session: { ...MEMBER_SESSION.session, activeOrganizationId: "org_1" },
  });
  const key = knowledgeKeys.clauses.detail("org_1", DETAIL.id);
  queryClient.setQueryData(key, DETAIL);
  let head: ClauseHead = {
    body: A,
    currentVersion: 1,
    updatedAt: VERSION.createdAt,
  };
  let departures = 0;
  const toast = spyOn(stellaToast, "add").mockReturnValue("clause-test-toast");
  toast.mockClear();
  const request = async (operation: Operation) => {
    const deferred = Promise.withResolvers<ClauseHead>();
    const index = requests.length;
    requests.push({ ...operation, deferred });
    starts.get(index)?.resolve(undefined);
    return deferred.promise;
  };
  const transport = {
    save: async (write) => request({ type: "save", write }),
    read: async () => head,
    restore: async (versionId, expectedBody) =>
      request({ type: "restore", versionId, expectedBody }),
    promote: async (body, expectedBody) =>
      request({ type: "promote", body, expectedBody }),
    rewrite: async () => {
      const deferred = Promise.withResolvers<ClauseParagraph[]>();
      const index = rewrites.length;
      rewrites.push(deferred);
      rewriteStarts.get(index)?.resolve(undefined);
      return deferred.promise;
    },
  } satisfies ClauseDetailTransport;
  const content = (detail: typeof DETAIL) => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale={locale} messages={messages} timeZone="UTC">
        <FormattingProvider locale={locale} timeZone="UTC">
          <button
            type="button"
            onClick={() => useClauseNavStore.getState().open?.exit()}
          >
            {englishMessages.clauses.backToList}
          </button>
          <DetailContent
            organizationId="org_1"
            detail={detail}
            clauseId={DETAIL.id}
            categories={[]}
            canEdit
            canDelete={false}
            onBack={() => {
              departures += 1;
            }}
            onDeleted={() => {}}
            transport={transport}
          />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  let view = render(content(DETAIL));
  const editor = () => {
    const element = view.container.querySelector(".tiptap");
    if (
      !element ||
      !("editor" in element) ||
      !(element.editor instanceof Editor)
    ) {
      throw new Error("expected the real mounted clause editor");
    }
    return element.editor;
  };
  const click = async (button: HTMLElement) =>
    act(async () => {
      fireEvent.click(button);
    });
  const edit = async (body: ClauseParagraph[]) =>
    act(() => {
      editor().commands.setContent(clauseBodyToTipTap(body));
    });
  const tick = async () =>
    act(async () => {
      jest.advanceTimersByTime(1200);
    });
  const started = async (index: number) => {
    await act(async () => {
      if (requests.at(index)) {
        return;
      }
      const barrier = Promise.withResolvers<undefined>();
      starts.set(index, barrier);
      await barrier.promise;
    });
    const pending = requests.at(index);
    if (!pending) {
      throw new Error("expected detail write transport to start");
    }
    return pending;
  };
  const settle = async (
    index: number,
    body: ClauseParagraph[],
    failure?: unknown,
  ) => {
    const pending = await started(index);
    await act(async () => {
      if (failure !== undefined) {
        pending.deferred.reject(failure);
        return;
      }
      const publication =
        pending.type !== "save" || pending.write.snapshotVersion === true;
      head = {
        body,
        currentVersion: head.currentVersion + (publication ? 1 : 0),
        updatedAt: "2026-01-02T00:00:00Z",
      };
      pending.deferred.resolve(head);
    });
  };
  const rewrite = async (index: number, body: ClauseParagraph[]) => {
    await click(
      view.getByRole("button", {
        name: englishMessages.ai.editWithAI,
      }),
    );
    await act(async () => {
      if (!rewrites.at(index)) {
        const barrier = Promise.withResolvers<undefined>();
        rewriteStarts.set(index, barrier);
        await barrier.promise;
      }
      const pending = rewrites.at(index);
      if (!pending) {
        throw new Error("expected injected rewrite transport");
      }
      pending.resolve(body);
    });
  };
  const saveButton = () =>
    view.getByRole("button", { name: messages.clauses.saveAsVersion });
  const rerenderBody = async (
    body: ClauseParagraph[],
    updatedAt = DETAIL.updatedAt,
  ) => act(() => view.rerender(content({ ...DETAIL, body, updatedAt })));
  const setRemote = (body: ClauseParagraph[], updatedAt = DETAIL.updatedAt) => {
    head = { ...head, body, updatedAt };
  };
  const reopen = () => {
    const cached = queryClient.getQueryData(
      clauseDetailOptions("org_1", DETAIL.id).queryKey,
    );
    if (!cached) {
      throw new Error("expected acknowledged head in cache before reopening");
    }
    view.unmount();
    view = render(content({ ...DETAIL, body: cached.body }));
  };
  return {
    get view() {
      return view;
    },
    queryClient,
    key,
    requests,
    toast,
    editor,
    click,
    edit,
    tick,
    started,
    settle,
    rewrite,
    reopen,
    saveButton,
    rerenderBody,
    setRemote,
    head: () => head,
    departures: () => departures,
  };
};

describe("clause detail with the real editor", () => {
  test("publishing refreshes what templates insert, and an autosave does not", async () => {
    restoreRealTimers();
    const save = mountDetail();
    let reads = 0;
    let recipeReads = 0;
    let linkReads = 0;
    const schema = renderHook(
      () => {
        useQuery({
          meta: templateRecipesOptions("org_1").meta,
          queryKey: ["recipes"],
          queryFn: async () => ({ revision: ++recipeReads }),
          staleTime: Infinity,
        });
        useQuery({
          meta: templateClausesOptions("org_1", "template_1").meta,
          queryKey: ["links"],
          queryFn: async () => ({ revision: ++linkReads }),
          staleTime: Infinity,
        });
        return useQuery({
          meta: templateFillDiscoverOptions({
            key: {
              organizationId: "org_1",
              templateId: "template_1",
              sourceStamp: "version_1",
            },
            context: { presignedUrl: "blob:lease", fileName: "Lease.docx" },
          }).meta,
          queryKey: ["discovered"],
          queryFn: async () => ({ revision: ++reads }),
          staleTime: Infinity,
        });
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={save.queryClient}>
            {children}
          </QueryClientProvider>
        ),
      },
    );
    await waitFor(() =>
      expect(schema.result.current.data).toEqual({ revision: 1 }),
    );
    await save.edit(C);
    await act(async () => {
      fireEvent.blur(save.editor().view.dom);
    });
    await save.settle(0, C);
    await waitFor(() =>
      expect(save.queryClient.getQueryData(save.key)).toMatchObject({
        body: C,
      }),
    );
    expect(reads).toBe(1);
    expect(linkReads).toBe(1);
    await save.edit(B);
    await save.click(save.saveButton());
    await save.settle(1, B);
    await waitFor(() =>
      expect(schema.result.current.data).toEqual({ revision: 2 }),
    );
    expect(recipeReads).toBe(1);
    expect(linkReads).toBe(2);
    schema.unmount();
  });
  test.each(["en", "ar"])(
    "an incomplete directive autosaves, reloads, and refuses only publication inline (%s)",
    async (locale) => {
      const messages = locale === "ar" ? arabicMessages : englishMessages;
      const save = mountDetail(locale);
      const draft = [{ text: "{% if %}" }];
      await save.edit(draft);
      await save.tick();
      const autosave = await save.started(0);
      expect(autosave).toMatchObject({ type: "save", write: { body: draft } });
      expect(
        autosave.type === "save" && autosave.write.snapshotVersion,
      ).toBeUndefined();
      await save.settle(0, draft);
      expect(save.head().body).toEqual(draft);
      save.reopen();
      expect(save.editor().getText()).toBe("{% if %}");
      await save.edit([{ text: "{% if party %}" }]);
      await save.click(save.saveButton());
      await save.settle(
        1,
        draft,
        toAPIError({
          status: 422,
          value: {
            code: CLAUSE_DIRECTIVES_INVALID_CODE,
            message: "Clause paragraph 1 has invalid directives",
          },
        }),
      );
      expect(save.view.getByRole("alert").textContent).toBe(
        messages.clauses.directivesInvalid,
      );
      expect(save.editor().getText()).toBe("{% if party %}");
      expect(save.head().body).toEqual(draft);
      expect(save.toast).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "error" }),
      );
    },
  );

  test.each([false, true])(
    "immediate version save retains the live body; later edit=%s",
    async (laterEdit) => {
      const save = mountDetail();
      await save.edit(B);
      await save.click(save.saveButton());
      const pending = await save.started(0);
      expect(pending).toMatchObject({
        type: "save",
        write: { body: B, expectedBody: A, snapshotVersion: true },
      });
      if (laterEdit) {
        await save.edit(C);
      }
      await save.settle(0, B);
      expect(save.head().body).toEqual(B);
      if (!laterEdit) {
        expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
        return;
      }
      expect(save.saveButton().getAttribute("aria-disabled")).toBeNull();
      await save.tick();
      expect(await save.started(1)).toMatchObject({
        type: "save",
        write: { body: C, expectedBody: B },
      });
      await save.settle(1, C);
      expect(save.editor().getText()).toBe("Later edit");
    },
  );

  test.each(["History restore", "variant promotion"])(
    "%s reseeds the mounted editor, reports success, closes the dialog and stays clean",
    async (action) => {
      const save = mountDetail();
      const originalEditor = save.editor();
      if (action === "History restore") {
        await save.click(
          save.view.getByRole("tab", { name: englishMessages.common.history }),
        );
        await save.click(
          save.view.getByRole("button", {
            name: englishMessages.clauses.restoreVersion,
          }),
        );
        await save.click(
          within(save.view.getByRole("alertdialog")).getByRole("button", {
            name: englishMessages.clauses.restoreVersion,
          }),
        );
        expect(await save.started(0)).toMatchObject({
          type: "restore",
          versionId: VERSION.id,
          expectedBody: A,
        });
      } else {
        await save.click(
          save.view.getByRole("tab", {
            name: englishMessages.clauses.variants,
          }),
        );
        const variantRow = save.view.getByText("Alternative").closest("li");
        if (!variantRow) {
          throw new Error("expected the variant row");
        }
        await save.click(
          within(variantRow).getByRole("button", {
            name: englishMessages.common.actions,
          }),
        );
        await save.click(
          save.view.getByRole("menuitem", {
            name: englishMessages.clauses.useAsMainBody,
          }),
        );
        await save.click(
          within(save.view.getByRole("alertdialog")).getByRole("button", {
            name: englishMessages.clauses.useAsMainBody,
          }),
        );
        expect(await save.started(0)).toMatchObject({
          type: "promote",
          body: HISTORY,
          expectedBody: A,
        });
      }
      await save.settle(0, HISTORY);
      await act(async () => {
        jest.advanceTimersToNextFrame();
      });
      expect(save.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "success",
          title:
            action === "History restore"
              ? englishMessages.clauses.versionRestored
              : englishMessages.clauses.variantPromoted,
        }),
      );
      expect(save.view.queryByRole("alertdialog")).toBeNull();
      expect(save.editor()).toBe(originalEditor);
      expect(save.editor().getText()).toBe("Historical clause");
      expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
      await save.tick();
      expect(save.requests).toHaveLength(1);
    },
  );

  test.each(["typing", "blur"])(
    "review publication remains blocked after failed persist until %s retry succeeds",
    async (retry) => {
      const save = mountDetail();
      await save.rewrite(0, R1);
      expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.docxReview.acceptAll,
        }),
      );
      expect(await save.started(0)).toMatchObject({
        type: "save",
        write: { body: R1, expectedBody: A },
      });
      expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
      await save.settle(0, R1, new Error("review persist refused"));
      expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
      if (retry === "typing") {
        await save.edit(C);
        await save.tick();
      } else {
        await act(() =>
          save.editor().emit("blur", {
            editor: save.editor(),
            event: new FocusEvent("blur"),
            transaction: save.editor().state.tr,
          }),
        );
      }
      await save.started(1);
      expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
      await save.settle(1, retry === "typing" ? C : R1);
      expect(save.saveButton().getAttribute("aria-disabled")).toBeNull();
      await save.click(save.saveButton());
      expect(await save.started(2)).toMatchObject({
        type: "save",
        write: { snapshotVersion: true, body: retry === "typing" ? C : R1 },
      });
      await save.settle(2, retry === "typing" ? C : R1);
    },
  );

  test("settling an older accepted review cannot open publication during a newer review", async () => {
    const save = mountDetail();
    await save.rewrite(0, R1);
    await save.click(
      save.view.getByRole("button", {
        name: englishMessages.docxReview.acceptAll,
      }),
    );
    await save.started(0);
    await save.rewrite(1, R2);
    await save.settle(0, R1);
    expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
    expect(
      save.view.getByRole("button", {
        name: englishMessages.docxReview.acceptAll,
      }),
    ).toBeDefined();
    await save.click(
      save.view.getByRole("button", {
        name: englishMessages.docxReview.acceptAll,
      }),
    );
    await save.started(1);
    expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
    await save.settle(1, R2);
    expect(save.saveButton().getAttribute("aria-disabled")).toBeNull();
  });

  test("fully rejecting another rewrite cannot open publication while an earlier acceptance remains unpersisted", async () => {
    const save = mountDetail();
    await save.rewrite(0, R1);
    await save.click(
      save.view.getByRole("button", {
        name: englishMessages.docxReview.acceptAll,
      }),
    );
    await save.settle(0, R1, new Error("first acceptance unpersisted"));
    await save.rewrite(1, R2);
    await save.click(
      save.view.getByRole("button", {
        name: englishMessages.docxReview.rejectAll,
      }),
    );
    expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
    await act(() =>
      save.editor().emit("blur", {
        editor: save.editor(),
        event: new FocusEvent("blur"),
        transaction: save.editor().state.tr,
      }),
    );
    await save.settle(1, R1);
    expect(save.saveButton().getAttribute("aria-disabled")).toBeNull();
  });

  test("a clean external head delivery reseeds the real editor without a write", async () => {
    const save = mountDetail();
    await save.rerenderBody(REMOTE);
    expect(save.editor().getText()).toBe("Another writer");
    await save.tick();
    expect(save.requests).toHaveLength(0);
    expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
  });

  test.each([false, true])(
    "save and leave publishes the live editor body; later edit=%s",
    async (laterEdit) => {
      const save = mountDetail();
      await save.edit(B);
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.clauses.backToList,
        }),
      );
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.clauses.saveVersionAndLeave,
        }),
      );
      expect(await save.started(0)).toMatchObject({
        type: "save",
        write: { body: B, expectedBody: A, snapshotVersion: true },
      });
      expect(save.departures()).toBe(0);
      if (laterEdit) {
        await save.click(
          save.view.getByRole("button", {
            name: englishMessages.common.goBackToEditing,
          }),
        );
        await save.edit(C);
      }
      await save.settle(0, B);
      expect(save.departures()).toBe(laterEdit ? 0 : 1);
      expect(save.editor().getText()).toBe(
        laterEdit ? "Later edit" : "Edited clause",
      );
      if (!laterEdit) {
        return;
      }
      await save.tick();
      expect(await save.started(1)).toMatchObject({
        type: "save",
        write: { body: C, expectedBody: B },
      });
      await save.settle(1, C);
    },
  );

  test.each(["leaveWithoutVersion", "saveVersionAndLeave"])(
    "failed %s offers an explicit discard escape",
    async (action) => {
      const save = mountDetail();
      await save.edit(B);
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.clauses.backToList,
        }),
      );
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.clauses[action],
        }),
      );
      await save.settle(0, B, new Error("leave persist refused"));
      expect(save.departures()).toBe(0);
      expect(save.editor().getText()).toBe("Edited clause");
      expect(
        save.view.getByText(englishMessages.clauses.saveFailedLeaveDescription),
      ).toBeDefined();
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.clauses.leaveAndDiscard,
        }),
      );
      expect(save.departures()).toBe(1);
      expect(save.requests).toHaveLength(1);
      expect(save.head().body).toEqual(A);
    },
  );

  test("a review whose persistence failed still offers an explicit leave escape", async () => {
    const save = mountDetail();
    await save.rewrite(0, R1);
    await save.click(
      save.view.getByRole("button", {
        name: englishMessages.docxReview.acceptAll,
      }),
    );
    await save.settle(0, R1, new Error("review unavailable"));
    await save.click(
      save.view.getByRole("button", {
        name: englishMessages.clauses.backToList,
      }),
    );
    expect(
      save.view.getByText(englishMessages.clauses.reviewBeforeLeaving),
    ).toBeDefined();
    await save.click(
      save.view.getByRole("button", {
        name: englishMessages.clauses.leaveAndDiscard,
      }),
    );
    expect(save.departures()).toBe(1);
  });

  test("the choice shows the changed paragraphs without the identical opening", async () => {
    const save = mountDetail();
    const second = "2026-01-01T00:01:00Z";
    await save.edit([...A, ...B]);
    save.setRemote([...A, ...REMOTE], second);
    await save.rerenderBody([...A, ...REMOTE], second);
    const alert = save.view.getByRole("alert");
    expect(alert.textContent).toContain("Another writer");
    expect(alert.textContent).not.toContain("Initial clause");
  });

  test("taking a clause asks again before replacing local work with a later revision", async () => {
    const save = mountDetail();
    const second = "2026-01-01T00:01:00Z";
    const third = "2026-01-01T00:02:00Z";
    await save.edit(B);
    await save.rerenderBody(REMOTE, second);
    await save.rerenderBody(C, third);
    const take = async () =>
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.clauses.takeTheirs,
        }),
      );
    expect(save.view.getByRole("alert").textContent).toContain(
      "Another writer",
    );
    await take();
    expect(save.editor().getText()).toBe("Edited clause");
    expect(save.view.getByRole("alert").textContent).toContain("Later edit");
    await take();
    expect(save.editor().getText()).toBe("Later edit");
    await save.tick();
    expect(save.requests).toHaveLength(0);
  });

  test("a blank replacement is distinct from an identical clause", async () => {
    const save = mountDetail();
    await save.edit(B);
    await save.rerenderBody([{ text: "" }], "2026-01-01T00:01:00Z");
    expect(save.view.getByRole("alert").textContent).toContain(
      englishMessages.common.empty,
    );
  });
  test("Keep my text uses the revision that raised the alert and asks again after a third edit", async () => {
    const save = mountDetail();
    const second = "2026-01-01T00:01:00Z";
    const third = "2026-01-01T00:02:00Z";
    await save.edit(B);
    save.setRemote(REMOTE, second);
    await save.rerenderBody(REMOTE, second);
    const keep = async () =>
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.clauses.keepMyText,
        }),
      );
    save.setRemote(C, third);
    await save.rerenderBody(C, third);
    await keep();
    expect(await save.started(0)).toMatchObject({
      type: "save",
      write: { body: B, expectedBody: REMOTE, expectedUpdatedAt: second },
    });
    await save.settle(
      0,
      C,
      toAPIError({
        status: 409,
        value: { code: "version_conflict", message: "Another edit" },
      }),
    );
    expect(save.editor().getText()).toBe("Edited clause");
    expect(
      save.view.getByText(englishMessages.clauses.saveConflictTitle),
    ).toBeDefined();
    await save.tick();
    expect(save.requests).toHaveLength(1);
    await keep();
    expect(await save.started(1)).toMatchObject({
      type: "save",
      write: { body: B, expectedBody: C, expectedUpdatedAt: third },
    });
    await save.settle(1, B);
    expect(
      save.view.queryByText(englishMessages.clauses.saveConflictTitle),
    ).toBeNull();
  });

  test.each(["keepMyText", "takeTheirs"])(
    "an external delivery preserves local text until %s",
    async (choice) => {
      const save = mountDetail();
      await save.edit(B);
      save.setRemote(REMOTE);
      await save.rerenderBody(REMOTE);
      expect(save.editor().getText()).toBe("Edited clause");
      expect(
        save.view.getByText(englishMessages.clauses.saveConflictTitle),
      ).toBeDefined();
      await save.click(
        save.view.getByRole("button", {
          name: englishMessages.clauses[choice],
        }),
      );
      if (choice === "takeTheirs") {
        expect(save.editor().getText()).toBe("Another writer");
        expect(save.saveButton().getAttribute("aria-disabled")).toBe("true");
        await save.tick();
        expect(save.requests).toHaveLength(0);
        return;
      }
      expect(await save.started(0)).toMatchObject({
        type: "save",
        write: { body: B, expectedBody: REMOTE },
      });
      await save.settle(0, B);
      expect(save.editor().getText()).toBe("Edited clause");
      expect(
        save.view.queryByText(englishMessages.clauses.saveConflictTitle),
      ).toBeNull();
    },
  );

  test.each(
    ["History restore", "variant promotion"].flatMap((action) => [
      {
        action,
        status: 400,
        code: CLAUSE_VERSION_LIMIT_ERROR_CODE,
        description: englishMessages.clauses.versionLimitReached,
      },
      {
        action,
        status: 500,
        code: CLAUSE_VERSION_LIMIT_ERROR_CODE,
        description: englishMessages.common.unexpectedError,
      },
      {
        action,
        status: 400,
        code: "unknown_error",
        description: englishMessages.common.unexpectedError,
      },
    ]),
  )(
    "$action refusal at $status ($code) leaves head and editor unchanged",
    async ({ action, status, code, description }) => {
      const save = mountDetail();
      if (action === "History restore") {
        await save.click(
          save.view.getByRole("tab", { name: englishMessages.common.history }),
        );
        await save.click(
          save.view.getByRole("button", {
            name: englishMessages.clauses.restoreVersion,
          }),
        );
        await save.click(
          within(save.view.getByRole("alertdialog")).getByRole("button", {
            name: englishMessages.clauses.restoreVersion,
          }),
        );
      } else {
        await save.click(
          save.view.getByRole("tab", {
            name: englishMessages.clauses.variants,
          }),
        );
        const row = save.view.getByText("Alternative").closest("li");
        if (!row) {
          throw new Error("expected the variant row");
        }
        await save.click(
          within(row).getByRole("button", {
            name: englishMessages.common.actions,
          }),
        );
        await save.click(
          save.view.getByRole("menuitem", {
            name: englishMessages.clauses.useAsMainBody,
          }),
        );
        await save.click(
          within(save.view.getByRole("alertdialog")).getByRole("button", {
            name: englishMessages.clauses.useAsMainBody,
          }),
        );
      }
      await save.settle(
        0,
        HISTORY,
        toAPIError({ status, value: { code, message: "server detail" } }),
      );
      expect(save.head().body).toEqual(A);
      expect(save.editor().getText()).toBe("Initial clause");
      expect(save.view.getByRole("alertdialog")).toBeDefined();
      expect(save.requests).toHaveLength(1);
      expect(save.toast).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "success" }),
      );
      expect(save.toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", description }),
      );
    },
  );

  test("an acknowledged head survives cancelled refetch and reopening from cache", async () => {
    const save = mountDetail();
    const response = Promise.withResolvers<typeof DETAIL>();
    const reading = Promise.withResolvers<undefined>();
    const aborted = Promise.withResolvers<undefined>();
    const refetch = Result.tryPromise(async () =>
      save.queryClient.query({
        queryKey: save.key,
        staleTime: 0,
        queryFn: async ({ signal }) => {
          signal.addEventListener("abort", () => aborted.resolve(undefined), {
            once: true,
          });
          reading.resolve(undefined);
          return response.promise;
        },
      }),
    );
    await reading.promise;
    await save.edit(B);
    await save.click(save.saveButton());
    await save.settle(0, B);
    await aborted.promise;
    const cancelled = await refetch;
    expect(cancelled.isOk()).toBe(true);
    response.resolve(DETAIL);
    await act(async () => {
      await response.promise;
    });
    const cachedHead = save.queryClient.getQueryData(save.key);
    expect(cachedHead).toMatchObject({ body: B });
    act(() => {
      save.reopen();
    });
    expect(save.editor().getText()).toBe("Edited clause");
    await save.edit(C);
    await save.click(save.saveButton());
    expect(await save.started(1)).toMatchObject({
      type: "save",
      write: { body: C, expectedBody: B, snapshotVersion: true },
    });
    await save.settle(1, C);
  });
});

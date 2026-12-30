import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { TextSelection } from "@tiptap/pm/state";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import { CITATION_CHECK_CLAIM_MAX_CHARS } from "@stll/api-contract/citation-check";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import type { DocxEditorRef } from "@/components/docx/app-docx-editor";
import type { CitationCheckMenu } from "@/components/docx/citation-check/use-docx-citation-check";

// The check beside the published editor: its own selection reports and
// paragraph anchors decide when the check nobody asked for runs.

GlobalRegistrator.register({ url: "http://localhost:3000/document" });
const { act, cleanup, render, waitFor, within } =
  await import("@testing-library/react");
const { createRef } = await import("react");
const { notifyManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { createEmptyDocument } = await import("@stll/folio-react");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { memberSessionFor } =
  await import("@/lib/account/auth-session.test-fixtures");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { DocxEditor } = await import("@/components/docx/app-docx-editor");
const { useDocxCitationCheck } = await import("./use-docx-citation-check");
const messages = await loadLocaleMessages("en");

const user = {
  activeOrganizationId: "citation-org",
  id: "citation-member",
  email: "member@example.test",
  name: "Member",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const FIRST = "21 Cdo 1234/2020";
const SECOND = "33 Cdo 957/2026";
const FIRST_SENTENCE = `The limitation period runs anew, see sp. zn. ${FIRST}.`;
const FIRST_PARAGRAPH = `${FIRST_SENTENCE} ${"The debtor paid in part. ".repeat(CITATION_CHECK_CLAIM_MAX_CHARS / 20)}`;
const SECOND_PARAGRAPH = `An acknowledged debt is due, see sp. zn. ${SECOND}.`;
/** Part of the citing sentence, so it asks another question than all of it. */
const FIRST_PART = FIRST_SENTENCE.slice("The ".length, -1);

const CLOCK = "29 Cdo";
/** One sentence for each time a test waits: none is checked twice. */
const CLOCK_PARAGRAPHS = [
  `The first notice was late, see sp. zn. ${CLOCK} 11/2019.`,
  `The second notice was late, see sp. zn. ${CLOCK} 12/2019.`,
] as const;

const TOO_LONG =
  "The selected text is too long to check. Select at most 2,000 characters.";

/** Half the writer's wait: still far longer than any step a test takes in it. */
const SETTLE_MS = 750;

const originalFetch = globalThis.fetch;
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const NOT_FOUND = {
  status: "not_found",
  basis: {
    read: "decision_index",
    scope: "case_law",
    asOf: null,
    completeness: "complete",
  },
};
const AMBIGUOUS = {
  status: "ambiguous",
  basis: NOT_FOUND.basis,
  candidates: [
    {
      id: "00000000-0000-7000-8000-000000000001",
      caseNumber: FIRST,
      country: "CZ",
      court: "Supreme Court",
      courtAbbreviation: null,
      decisionDate: "2020-01-01",
      decisionTypeKind: null,
      language: "cs",
      languageAlternates: [],
      slug: null,
    },
  ],
};

/** The member's session with "Check citations while I write" as saved. */
const sessionWith = (checkCitationsWhileWriting: boolean) => {
  const session = memberSessionFor({ userId: user.id, locale: "en" });
  return {
    session: {
      ...session.session,
      activeOrganizationId: user.activeOrganizationId,
    },
    user: { ...session.user, checkCitationsWhileWriting },
  };
};

/** Once what the query cache queued for its readers has reached them. */
const readersTold = async () => {
  const { promise, resolve } = Promise.withResolvers<null>();
  notifyManager.schedule(() => resolve(null));
  await promise;
};

type HeldCheck = {
  claim: string;
  /** Whether the page gave the request up. */
  ended: () => boolean;
  answer: (body?: unknown, status?: number) => void;
};

/**
 * Holds every check until the test answers it. The account's session is served
 * as `session` says and keeps what the account saves.
 */
const holdChecks = (session: "read" | "waiting" | "failed" = "read") => {
  const saved: boolean[] = [];
  const checks: HeldCheck[] = [];
  /** The checks of the document that only tells the time. */
  const ticks: HeldCheck[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/update-user")) {
        const { checkCitationsWhileWriting } = v.parse(
          v.strictObject({ checkCitationsWhileWriting: v.boolean() }),
          await request.json(),
        );
        saved.push(checkCitationsWhileWriting);
        return Response.json({ status: true });
      }
      if (request.url.endsWith("/get-session") && session !== "failed") {
        return session === "waiting"
          ? await Promise.withResolvers<Response>().promise
          : Response.json(sessionWith(saved.at(-1) ?? true));
      }
      if (!request.url.endsWith("/case/citations/check")) {
        return Response.json({ message: "Not served" }, { status: 503 });
      }
      const { claim } = v.parse(
        v.object({ claim: v.string() }),
        await request.json(),
      );
      const { promise, resolve } = Promise.withResolvers<Response>();
      (claim.includes(CLOCK) ? ticks : checks).push({
        claim,
        ended: () => request.signal.aborted,
        answer: (body = NOT_FOUND, status = 200) =>
          resolve(Response.json(body, { status })),
      });
      return await promise;
    },
    { preconnect: originalFetch.preconnect },
  );
  return { checks, saved, ticks };
};

const openDocument = async (
  [first, ...rest]: readonly [string, ...string[]],
  mode: "reading" | "editing" = "reading",
  whileWriting: "on" | "off" | "unread" = "on",
) => {
  const document = createEmptyDocument({ initialText: first });
  for (const initialText of rest) {
    document.package.document.content.push(
      ...createEmptyDocument({ initialText }).package.document.content,
    );
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }).queryKey,
    citationCheckSettings("enabled"),
  );
  client.setQueryData(roleOptions.queryKey, "member");
  if (whileWriting !== "unread") {
    client.setQueryData(
      sessionOptions.queryKey,
      sessionWith(whileWriting === "on"),
    );
  }
  const editorRef = createRef<DocxEditorRef>();
  const menu: { current: CitationCheckMenu["onCustomContextAction"] | null } = {
    current: null,
  };
  const Host = () => {
    const { card, editorProps } = useDocxCitationCheck({
      editorRef,
      onSelectionTextChange: () => undefined,
      settleMs: SETTLE_MS,
    });
    const { onCustomContextAction } = editorProps;
    useExternalSyncEffect(() => {
      menu.current = onCustomContextAction ?? null;
    }, [onCustomContextAction]);
    return (
      <>
        <DocxEditor
          accessibleName="Statement of claim"
          document={document}
          readOnly={mode === "reading"}
          ref={editorRef}
          showOutline={false}
          showToolbar={false}
          {...editorProps}
        />
        {card}
      </>
    );
  };
  const { container, unmount } = render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={user}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <Host />
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(editorRef.current).not.toBeNull());
  await act(async () => {
    editorRef.current?.ensureEditorView({ focus: false });
  });
  await waitFor(() =>
    expect(editorRef.current?.createAIEditSnapshot() ?? null).not.toBeNull(),
  );
  const view =
    editorRef.current?.getEditorRef()?.getActiveView() ??
    panic("Missing editor view");
  /** Where the text starts in the document, and where it ends. */
  const rangeOf = (text: string) => {
    const ranges: { from: number; to: number }[] = [];
    view.state.doc.descendants((node, position) => {
      const offset = node.isTextblock ? node.textContent.indexOf(text) : -1;
      if (offset !== -1) {
        const from = position + 1 + offset;
        ranges.push({ from, to: from + text.length });
      }
    });
    return ranges.at(0) ?? panic("The document does not hold the text");
  };
  const select = async ({ from, to }: { from: number; to: number }) => {
    await act(async () => {
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, from, to),
        ),
      );
    });
  };
  const placeCaretIn = async (text: string) => {
    const { from } = rangeOf(text);
    await select({ from: from + 1, to: from + 1 });
  };
  /**
   * Selects the text and runs the menu entry the editor was given. A pointer
   * needs a page layout to land on the selection, which this DOM has not.
   */
  const askAbout = async (text: string, through = text) => {
    const range = { from: rangeOf(text).from, to: rangeOf(through).to };
    await select(range);
    const check = await waitFor(
      () => menu.current ?? panic("The editor has no menu entry"),
    );
    await act(async () => check("stella.check-citation", range));
  };
  /** Types the words in at the caret, as the browser hands them over. */
  const typeBefore = async (text: string, typed: string) => {
    const { from } = rangeOf(text);
    await select({ from, to: from });
    await act(async () => {
      view.dom.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          data: typed,
          inputType: "insertText",
        }),
      );
    });
    // An editor that turned the edit down would leave nothing to test.
    expect(view.state.doc.textContent).toContain(`${typed}${text}`);
  };
  // The host loads after the editor; until then a selection starts nothing.
  await waitFor(async () => {
    await placeCaretIn(first);
    await select(rangeOf(first));
    expect(menu.current).not.toBeNull();
  });
  const card = () =>
    within(container).queryByRole("complementary", { name: "Citation check" });
  /** The answer the card shows in full, without the stack of earlier ones. */
  const shownInFull = () =>
    (card()?.textContent ?? "").split("Earlier checks").at(0);
  const press = async (name: string) => {
    const shown = card() ?? panic("The card shows no answer");
    await act(async () => within(shown).getByRole("button", { name }).click());
  };
  /** The choice changes elsewhere, as on the settings page. */
  const chooseWhileWriting = async (on: boolean) => {
    await act(async () => {
      client.setQueryData(sessionOptions.queryKey, sessionWith(on));
      await readersTold();
    });
  };
  const close = async () => {
    await act(async () => unmount());
  };
  /** The organization loses the citation check while the document is open. */
  const hideFeature = async () => {
    await act(async () => {
      client.setQueryData(
        organizationSettingsOptions({
          organizationId: user.activeOrganizationId,
          userId: user.id,
        }).queryKey,
        citationCheckSettings("hidden"),
      );
      await readersTold();
    });
  };
  /** The session is read again and the read fails. */
  const failSessionRead = async () => {
    await act(async () => {
      await client.invalidateQueries({ queryKey: sessionOptions.queryKey });
      await readersTold();
    });
    expect(client.getQueryState(sessionOptions.queryKey)?.status).toBe("error");
  };
  const whileWritingSwitch = () =>
    within(container).queryByRole("switch", {
      name: "Check citations while I write",
    });
  const pressSwitch = async () => {
    const shown = card() ?? panic("The card shows no answer");
    // The whole row is the switch's label, so its name flips it.
    await act(async () =>
      within(shown).getByText("Check citations while I write").click(),
    );
  };
  return {
    askAbout,
    card,
    chooseWhileWriting,
    close,
    failSessionRead,
    hideFeature,
    placeCaretIn,
    press,
    pressSwitch,
    shownInFull,
    typeBefore,
    whileWritingSwitch,
  };
};

/**
 * Tells when a paragraph has had its time to settle: the caret comes to rest
 * in a second document, which nobody asks about, after it did in the one under
 * test. Once that document's check is sent, the other's would have been.
 */
const openClock = async (ticks: readonly HeldCheck[]) => {
  const { placeCaretIn } = await openDocument(CLOCK_PARAGRAPHS);
  return async (paragraph: (typeof CLOCK_PARAGRAPHS)[number]) => {
    await placeCaretIn(paragraph);
    await waitFor(() =>
      expect(ticks.map(({ claim }) => claim)).toContain(paragraph),
    );
  };
};

const STATEMENT = [FIRST_PARAGRAPH, SECOND_PARAGRAPH] as const;

test("a selection too long to check keeps its message when the paragraph settles", async () => {
  const { checks, ticks } = holdChecks();
  const settleAt = await openClock(ticks);
  const { askAbout, placeCaretIn, shownInFull } = await openDocument(STATEMENT);
  await askAbout(FIRST_PARAGRAPH.trim());
  expect(shownInFull()).toContain(TOO_LONG);

  // The caret comes to rest in the paragraph they asked about.
  await placeCaretIn("The debtor paid");
  await settleAt(CLOCK_PARAGRAPHS[0]);

  expect(checks).toEqual([]);
  expect(shownInFull()).toContain(TOO_LONG);
});

test.each([
  { end: "first", paragraph: "The debtor paid" },
  { end: "last", paragraph: SECOND_PARAGRAPH },
])(
  "a selection over two paragraphs keeps its message when it collapses into its $end one",
  async ({ paragraph }) => {
    const { checks, ticks } = holdChecks();
    const settleAt = await openClock(ticks);
    const { askAbout, placeCaretIn, shownInFull } =
      await openDocument(STATEMENT);
    await askAbout(FIRST_PARAGRAPH.trim(), SECOND_PARAGRAPH);
    expect(shownInFull()).toContain(TOO_LONG);

    await placeCaretIn(paragraph);
    await settleAt(CLOCK_PARAGRAPHS[0]);

    expect(checks).toEqual([]);
    expect(shownInFull()).toContain(TOO_LONG);
  },
);

test("a check asked for is the only one until the person moves on", async () => {
  const { checks, ticks } = holdChecks();
  const settleAt = await openClock(ticks);
  const { askAbout, placeCaretIn, shownInFull } = await openDocument(STATEMENT);
  await askAbout(FIRST_PART);
  await settleAt(CLOCK_PARAGRAPHS[0]);
  expect(checks.map(({ claim }) => claim)).toEqual([FIRST_PART]);
  await act(async () => checks.at(0)?.answer());
  await waitFor(() => expect(shownInFull()).toContain(FIRST));

  await placeCaretIn(SECOND_PARAGRAPH);
  await waitFor(() =>
    expect(checks.map(({ claim }) => claim)).toEqual([
      FIRST_PART,
      SECOND_PARAGRAPH,
    ]),
  );
  await act(async () => checks.at(1)?.answer());
  await waitFor(() => expect(shownInFull()).toContain(SECOND));
});

test("an automatic answer still on its way lands below the one asked for", async () => {
  const { checks } = holdChecks();
  const { askAbout, card, placeCaretIn, shownInFull } =
    await openDocument(STATEMENT);
  await placeCaretIn(SECOND_PARAGRAPH);
  await waitFor(() => expect(checks).toHaveLength(1));
  await askAbout(FIRST_PART);
  await waitFor(() => expect(checks).toHaveLength(2));
  await act(async () => checks.at(1)?.answer());
  await waitFor(() => expect(shownInFull()).toContain(FIRST));

  await act(async () => checks.at(0)?.answer());
  await waitFor(() => expect(card()?.textContent).toContain("Earlier checks"));
  expect(shownInFull()).toContain(FIRST);
  expect(shownInFull()).not.toContain(SECOND);
});

test("once the answer is dismissed the paragraph is checked again as it settles", async () => {
  const { checks } = holdChecks();
  const { askAbout, placeCaretIn, press } = await openDocument(STATEMENT);
  await askAbout(FIRST_PARAGRAPH.trim());
  await press("Close");
  await placeCaretIn("The debtor paid");

  await waitFor(() =>
    expect(checks.map(({ claim }) => claim)).toEqual([FIRST_SENTENCE]),
  );
});

/** Chooses a decision from the card with the caret in the second paragraph. */
const chooseFromSecondParagraph = async (checks: readonly HeldCheck[]) => {
  const opened = await openDocument(STATEMENT);
  const { askAbout, placeCaretIn, press, shownInFull } = opened;
  await askAbout(FIRST_PART);
  await act(async () => checks.at(0)?.answer(AMBIGUOUS));
  await waitFor(() => expect(shownInFull()).toContain("Supreme Court"));

  await placeCaretIn(SECOND_PARAGRAPH);
  await press("Check this one");
  await placeCaretIn(SECOND_PARAGRAPH);
  return opened;
};

test("choosing a decision leaves the caret's own paragraph alone", async () => {
  const { checks, ticks } = holdChecks();
  const settleAt = await openClock(ticks);
  await chooseFromSecondParagraph(checks);
  await settleAt(CLOCK_PARAGRAPHS[0]);

  expect(checks.map(({ claim }) => claim)).toEqual([FIRST_PART, FIRST_PART]);
});

test("choosing a decision leaves no other paragraph alone, nor its own for good", async () => {
  const { checks } = holdChecks();
  const { placeCaretIn } = await chooseFromSecondParagraph(checks);
  const claims = () => checks.map(({ claim }) => claim);
  expect(claims()).toEqual([FIRST_PART, FIRST_PART]);

  await placeCaretIn("The debtor paid");
  await waitFor(() => expect(claims().slice(2)).toEqual([FIRST_SENTENCE]));
  await placeCaretIn(SECOND_PARAGRAPH);
  await waitFor(() =>
    expect(claims().slice(2)).toEqual([FIRST_SENTENCE, SECOND_PARAGRAPH]),
  );
});

test("a paragraph left alone is checked again once its text changes", async () => {
  const { checks } = holdChecks();
  const { askAbout, typeBefore, placeCaretIn } = await openDocument(
    STATEMENT,
    "editing",
  );
  await askAbout(FIRST_PART);
  await typeBefore("runs anew", "never ");
  // The editor reports the caret after an edit once it has laid the page out,
  // which this DOM cannot, so the caret is reported by moving it in place.
  await placeCaretIn("The debtor paid");

  await waitFor(() =>
    expect(checks.map(({ claim }) => claim)).toEqual([
      FIRST_PART,
      FIRST_SENTENCE.replace("runs anew", "never runs anew"),
    ]),
  );
});

test("a check that did not complete can be asked again from the card", async () => {
  const { checks } = holdChecks();
  const { askAbout, press, shownInFull } = await openDocument(STATEMENT);
  await askAbout(FIRST_PART);
  await act(async () => checks.at(0)?.answer({ message: "Unavailable" }, 503));
  await waitFor(() => expect(shownInFull()).toContain("did not complete"));

  await press(messages.common.retry);
  await waitFor(() =>
    expect(checks.map(({ claim }) => claim)).toEqual([FIRST_PART, FIRST_PART]),
  );
  expect(shownInFull()).not.toContain("did not complete");
  await act(async () => checks.at(1)?.answer());
  await waitFor(() =>
    expect(shownInFull()).toContain(`No decision matching ${FIRST}`),
  );
});

test("an answer to a dismissed check does not bring the card back", async () => {
  const { checks } = holdChecks();
  const { askAbout, card, press, shownInFull } = await openDocument(STATEMENT);
  await askAbout(FIRST_PART);
  await press("Close");
  await askAbout(SECOND_PARAGRAPH);
  await act(async () => checks.at(0)?.answer());
  await act(async () => checks.at(1)?.answer());

  await waitFor(() =>
    expect(shownInFull()).toContain(`No decision matching ${SECOND}`),
  );
  expect(card()?.textContent).not.toContain(FIRST);
});

test("switched off, a settled paragraph is left alone and the menu entry still checks", async () => {
  const { checks, ticks } = holdChecks();
  const settleAt = await openClock(ticks);
  const { askAbout, placeCaretIn, shownInFull } = await openDocument(
    STATEMENT,
    "reading",
    "off",
  );
  await placeCaretIn(SECOND_PARAGRAPH);
  await settleAt(CLOCK_PARAGRAPHS[0]);
  expect(checks).toEqual([]);

  await askAbout(FIRST_PART);
  expect(checks.map(({ claim }) => claim)).toEqual([FIRST_PART]);
  await act(async () => checks.at(0)?.answer());
  await waitFor(() =>
    expect(shownInFull()).toContain(`No decision matching ${FIRST}`),
  );
});

test("switching off while a paragraph settles sends nothing, switching on checks again", async () => {
  const { checks, ticks } = holdChecks();
  const settleAt = await openClock(ticks);
  const { chooseWhileWriting, placeCaretIn } = await openDocument(STATEMENT);
  await placeCaretIn(SECOND_PARAGRAPH);
  await chooseWhileWriting(false);
  await settleAt(CLOCK_PARAGRAPHS[0]);
  expect(checks).toEqual([]);

  await chooseWhileWriting(true);
  await placeCaretIn(SECOND_PARAGRAPH);
  await waitFor(() =>
    expect(checks.map(({ claim }) => claim)).toEqual([SECOND_PARAGRAPH]),
  );
});

test("switching off ends the automatic check under way and keeps the one asked for", async () => {
  const { checks } = holdChecks();
  const { askAbout, card, chooseWhileWriting, placeCaretIn, shownInFull } =
    await openDocument(STATEMENT);
  await placeCaretIn(SECOND_PARAGRAPH);
  await waitFor(() => expect(checks).toHaveLength(1));
  await askAbout(FIRST_PART);
  await waitFor(() => expect(checks).toHaveLength(2));

  await chooseWhileWriting(false);
  await act(async () => checks.at(0)?.answer());
  await act(async () => checks.at(1)?.answer());
  await waitFor(() =>
    expect(shownInFull()).toContain(`No decision matching ${FIRST}`),
  );
  expect(card()?.textContent).not.toContain(SECOND);

  // The sentence was never answered, so it is asked about once switched on.
  await chooseWhileWriting(true);
  await placeCaretIn(SECOND_PARAGRAPH);
  await waitFor(() =>
    expect(checks.map(({ claim }) => claim)).toEqual([
      SECOND_PARAGRAPH,
      FIRST_PART,
      SECOND_PARAGRAPH,
    ]),
  );
});

test.each([{ leaves: "close" }, { leaves: "hideFeature" }] as const)(
  "a check nobody asked for ends with its host, one asked for does not: $leaves",
  async ({ leaves }) => {
    const { checks } = holdChecks();
    const opened = await openDocument(STATEMENT);
    await opened.placeCaretIn(SECOND_PARAGRAPH);
    await waitFor(() => expect(checks).toHaveLength(1));
    await opened.askAbout(FIRST_PART);
    await waitFor(() => expect(checks).toHaveLength(2));
    expect(checks.map(({ ended }) => ended())).toEqual([false, false]);

    await opened[leaves]();
    expect(checks.map(({ ended }) => ended())).toEqual([true, false]);
  },
);

test.each([{ session: "waiting" }, { session: "failed" }] as const)(
  "with the session read $session nothing is checked unasked",
  async ({ session }) => {
    // The clock's own session is in its cache, so only this one is read.
    const { checks, ticks } = holdChecks(session);
    const settleAt = await openClock(ticks);
    const { placeCaretIn } = await openDocument(STATEMENT, "reading", "unread");
    await placeCaretIn(SECOND_PARAGRAPH);
    await settleAt(CLOCK_PARAGRAPHS[0]);

    expect(checks).toEqual([]);
  },
);

test("a choice that could not be read again checks nothing unasked", async () => {
  const { checks, ticks } = holdChecks("failed");
  const settleAt = await openClock(ticks);
  const { failSessionRead, placeCaretIn } = await openDocument(STATEMENT);
  await failSessionRead();
  await placeCaretIn(SECOND_PARAGRAPH);
  await settleAt(CLOCK_PARAGRAPHS[0]);

  expect(checks).toEqual([]);
});

test("an automatic answer carries the switch, and switching off there keeps the answer", async () => {
  const { checks, saved, ticks } = holdChecks();
  const settleAt = await openClock(ticks);
  const { placeCaretIn, pressSwitch, shownInFull, whileWritingSwitch } =
    await openDocument(STATEMENT);
  await placeCaretIn(SECOND_PARAGRAPH);
  await waitFor(() => expect(checks).toHaveLength(1));
  await act(async () => checks.at(0)?.answer());
  await waitFor(() =>
    expect(whileWritingSwitch()?.getAttribute("aria-checked")).toBe("true"),
  );

  await pressSwitch();
  await waitFor(() => expect(saved).not.toEqual([]));
  expect(saved).toEqual([false]);
  await waitFor(() =>
    expect(whileWritingSwitch()?.getAttribute("aria-checked")).toBe("false"),
  );
  expect(shownInFull()).toContain(`No decision matching ${SECOND}`);
  await placeCaretIn("The debtor paid");
  await settleAt(CLOCK_PARAGRAPHS[1]);
  expect(checks).toHaveLength(1);
});

test("an answer the writer asked for carries no switch", async () => {
  const { checks } = holdChecks();
  const { askAbout, shownInFull, whileWritingSwitch } =
    await openDocument(STATEMENT);
  await askAbout(FIRST_PART);
  await act(async () => checks.at(0)?.answer());
  await waitFor(() =>
    expect(shownInFull()).toContain(`No decision matching ${FIRST}`),
  );

  expect(whileWritingSwitch()).toBeNull();
});

import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const originalFetch = globalThis.fetch;

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { stellaToast } = await import("@stll/ui/toast");
const { DocumentCommentInput } = await import("./document-comment-input");
const { DocumentCommentContext, useDocumentCommentMentions } =
  await import("./document-comment-mentions");

const ORGANIZATION = "00000000-0000-7000-8000-00000000f001";
const WORKSPACE = "00000000-0000-7000-8000-00000000f002";
const SESSION = "00000000-0000-7000-8000-00000000f003";
const USER = "00000000-0000-7000-8000-0000000000ff";
const EVA = {
  userId: "00000000-0000-7000-8000-0000000000e1",
  name: "Eva Nova",
  email: "eva@example.test",
  image: null,
};
const ADAM = {
  userId: "00000000-0000-7000-8000-0000000000a1",
  name: "Adam Kral",
  email: "adam@example.test",
  image: null,
};
const MENTIONS = `/v1/entities/${WORKSPACE}/comment-mentions`;

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

type Answer = (request: Request) => Promise<Response> | Response;

const TOGGLE = "Toggle";

/** The composer as the editor holds it, with a button for the comment sent. */
const Composer = () => {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(true);
  // What is written next is a reply, which keeps a draft of its own.
  const [kind, setKind] = useState<"comment" | "reply">("comment");
  const { context, onCommentSubmitted } = useDocumentCommentMentions({
    holder: { type: "session", sessionId: SESSION },
    workspaceId: WORKSPACE,
  });
  const send = () => {
    onCommentSubmitted({ commentId: 7, text: text.trim() });
    setText("");
  };
  return (
    <DocumentCommentContext value={context}>
      <button
        onClick={() => {
          setOpen(!open);
          setKind("reply");
        }}
        type="button"
      >
        {TOGGLE}
      </button>
      {open && (
        <DocumentCommentInput
          aria-label="Comment"
          inputRef={() => undefined}
          kind={kind}
          onChange={setText}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              send();
            }
          }}
          placeholder="Comment"
          value={text}
        />
      )}
    </DocumentCommentContext>
  );
};

const show = (answer: Answer) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      await answer(new Request(input, init)),
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId: ORGANIZATION,
            email: "owner@example.test",
            id: USER,
            image: null,
            name: "Owner",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <Composer />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment" });
};

const type = (field: HTMLTextAreaElement, value: string) => {
  act(() => {
    fireEvent.change(field, {
      target: {
        value,
        selectionStart: value.length,
        selectionEnd: value.length,
      },
    });
  });
};

const press = (field: HTMLTextAreaElement, key: string) => {
  act(() => {
    fireEvent.keyDown(field, { key });
  });
};

const people = () => Response.json({ people: [ADAM, EVA] });

test("a person picked with the keyboard goes with the comment, as plain words in the file", async () => {
  const sent: unknown[] = [];
  const field = show(async (request) => {
    if (new URL(request.url).pathname !== MENTIONS) {
      return people();
    }
    sent.push(await request.json());
    return Response.json({ kept: true });
  });
  type(field, "Ask @ev");
  await screen.findByRole("button", { name: /Eva Nova/u });
  expect(screen.queryByRole("button", { name: /Adam Kral/u })).toBeNull();
  press(field, "Enter");
  // The list took the key: nothing was sent.
  expect(sent).toEqual([]);
  expect(field.value.trim()).toBe("Ask @Eva Nova");

  press(field, "Enter");
  await waitFor(() =>
    expect(sent).toEqual([
      {
        commentId: 7,
        holder: { type: "session", sessionId: SESSION },
        userIds: [EVA.userId],
      },
    ]),
  );
});

test("a comment whose name was typed or taken out names nobody", async () => {
  const requests: string[] = [];
  const field = show(({ url }) => {
    requests.push(new URL(url).pathname);
    return people();
  });
  type(field, "Ask @ev");
  await screen.findByRole("button", { name: /Eva Nova/u });
  press(field, "Enter");
  type(field, "Ask ");
  press(field, "Enter");
  type(field, "Ask @Eva Nova, please");
  press(field, "Enter");
  expect(requests).not.toContain(MENTIONS);
});

test.each(["sent", "put away"])(
  "a comment of the same words as one that was %s names nobody by itself",
  async (end) => {
    let sent = 0;
    const first = show(({ url }) => {
      if (new URL(url).pathname !== MENTIONS) {
        return people();
      }
      sent += 1;
      return Response.json({ kept: true });
    });
    type(first, "@ev");
    await screen.findByRole("button", { name: /Eva Nova/u });
    press(first, "Enter");
    const toggle = () =>
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: TOGGLE }));
      });
    if (end === "sent") {
      press(first, "Enter");
      await waitFor(() => expect(sent).toBe(1));
    }
    toggle();
    toggle();
    const before = sent;
    const again = screen.getByRole<HTMLTextAreaElement>("textbox");
    type(again, "@Eva Nova,");
    type(again, "@Eva Nova");
    press(again, "Enter");
    await act(async () => await Promise.resolve());
    expect(sent).toBe(before);
  },
);

test("names that could not be sent are said, and go on retry", async () => {
  let accepts = false;
  let kept = 0;
  const field = show(({ url }) => {
    if (new URL(url).pathname !== MENTIONS) {
      return people();
    }
    if (!accepts) {
      return Response.json({ message: "Refused" }, { status: 409 });
    }
    kept += 1;
    return Response.json({ kept: true });
  });
  const toasts = spyOn(stellaToast, "add");
  try {
    type(field, "@ev");
    await screen.findByRole("button", { name: /Eva Nova/u });
    press(field, "Enter");
    press(field, "Enter");
    await waitFor(() =>
      expect(toasts.mock.calls.at(0)?.[0]).toMatchObject({
        title: messages.folio.comments.mentionsNotSent,
      }),
    );
    accepts = true;
    act(() => {
      Reflect.apply(
        toasts.mock.calls.at(0)?.[0].action?.onClick ?? expect.unreachable,
        undefined,
        [],
      );
    });
    await waitFor(() => expect(kept).toBe(1));
  } finally {
    toasts.mockRestore();
  }
});

test("people who cannot be read are said to be missing, and come back on retry", async () => {
  let readable = false;
  const field = show(() =>
    readable
      ? people()
      : Response.json({ message: "Refused" }, { status: 409 }),
  );
  type(field, "@");
  await screen.findByText(messages.tasks.peopleLoadFailed);
  readable = true;
  act(() => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.retry }),
    );
  });
  await screen.findByRole("button", { name: /Eva Nova/u });
});

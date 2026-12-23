import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { rejectionOf } from "@stll/property-testing/rejection";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { AlertDialog, AlertDialogFooter, AlertDialogPopup } =
  await import("@stll/ui/alert-dialog");
const { Dialog, DialogFooter, DialogPopup } = await import("@stll/ui/dialog");
const { Sheet, SheetFooter, SheetPopup } = await import("@stll/ui/sheet");
const { stellaToast } = await import("@stll/ui/toast");
const { ToastProvider } = await import("@stll/ui/toast");
const { createApiClient } = await import("@stll/api-client");
const { MutationObserver } = await import("@tanstack/react-query");
const { authClient } = await import("@/lib/auth-client");
const { webApiClientOptions } = await import("@/lib/api");
const { createAppQueryClient } = await import("@/lib/react-query");
const { notifyUserProblem, REPORTS_OWN_FAILURE } = await import("./user-toast");

const COPY = "Copy";
const OPTION = "Option";
const FIRST = "The copy failed";
const SECOND = "The copy failed again";

const SURFACES: [
  string,
  (props: { children: ReactNode; open?: boolean }) => ReactNode,
  (props: { children: ReactNode }) => ReactNode,
][] = [
  [
    "dialog",
    ({ children, open = true }) => (
      <Dialog open={open}>
        <DialogPopup>{children}</DialogPopup>
      </Dialog>
    ),
    DialogFooter,
  ],
  [
    "alert dialog",
    ({ children, open = true }) => (
      <AlertDialog open={open}>
        <AlertDialogPopup>{children}</AlertDialogPopup>
      </AlertDialog>
    ),
    AlertDialogFooter,
  ],
  [
    "sheet",
    ({ children, open = true }) => (
      <Sheet open={open}>
        <SheetPopup closeLabel="Close">{children}</SheetPopup>
      </Sheet>
    ),
    SheetFooter,
  ],
];

const fail = (title = FIRST) => {
  notifyUserProblem("expected", title, { description: "Try again" });
};

/** The server: it is asked, and answers when the test says so. */
const server = {
  answer: Promise.withResolvers<null>(),
  asked: Promise.withResolvers<null>(),
};
const serverAnswers = async () => {
  server.asked.resolve(null);
  await server.answer.promise;
};

/** Starts work, ends the task it began in, and only then does other things. */
const startWork = async (start: () => void) => {
  jest.useFakeTimers();
  start();
  await server.asked.promise;
  jest.advanceTimersByTime(1);
  restoreRealTimers();
};

const refusal = async () => {
  await serverAnswers();
  return Response.json({ message: "Refused" }, { status: 400 });
};

/** The ways a dialog's work reaches the server, each refused after a wait. */
const WORK: [string, () => Promise<unknown>][] = [
  [
    "an API call",
    async () => {
      const client = createApiClient<{
        items: {
          post: {
            body: unknown;
            params: unknown;
            query: unknown;
            headers: unknown;
            response: { 200: null };
          };
        };
      }>("http://localhost:3000", {
        fetcher: refusal,
        onCall: webApiClientOptions.onCall,
      });
      await client.items.post({});
      // A second step keeps the origin of the first.
      await client.items.post({});
      fail();
    },
  ],
  [
    "a mutation",
    async () => {
      const mutation = new MutationObserver(createAppQueryClient(), {
        meta: REPORTS_OWN_FAILURE,
        mutationFn: async () => {
          await serverAnswers();
          return panic("Refused");
        },
        onError: () => fail(),
      });
      await rejectionOf(mutation.mutate());
    },
  ],
  [
    "an account request",
    async () => {
      const fetched = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(refusal, { preconnect: () => undefined }),
      );
      try {
        await authClient.organization.setActive({ organizationId: "example" });
        fail();
      } finally {
        fetched.mockRestore();
      }
    },
  ],
];

const withToasts = (run: (added: string[]) => Promise<void>) => async () => {
  const added: string[] = [];
  const add = spyOn(stellaToast, "add").mockImplementation(({ title }) => {
    added.push(String(title));
    return "toast";
  });
  try {
    await run(added);
  } finally {
    add.mockRestore();
  }
};

type WorkDialogProps = { onCopy: () => void; open?: boolean };

const WorkDialog = ({ onCopy, open = true }: WorkDialogProps) => (
  <Dialog open={open}>
    <DialogPopup showCloseButton={false}>
      <button onClick={onCopy} type="button">
        {COPY}
      </button>
    </DialogPopup>
  </Dialog>
);

const copyButton = async () =>
  await screen.findByRole("button", { name: COPY });

beforeEach(() => {
  server.answer = Promise.withResolvers();
  server.asked = Promise.withResolvers();
});
afterEach(cleanup);
afterAll(unregisterDomEnvironment);

for (const [name, Surface, Footer] of SURFACES) {
  test(
    `a ${name} shows its failure above its buttons until the next try`,
    withToasts(async (added) => {
      const titles = [FIRST, SECOND];
      const onCopy = () => {
        const title = titles.shift();
        if (title !== undefined) {
          fail(title);
        }
      };
      render(
        <Surface>
          <button type="button">{OPTION}</button>
          <Footer>
            <button onClick={onCopy} type="button">
              {COPY}
            </button>
          </Footer>
        </Surface>,
      );
      const copy = await copyButton();
      copy.focus();
      fireEvent.click(copy);
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toBe(`${FIRST}Try again`);
      expect(alert.nextElementSibling?.contains(copy)).toBe(true);
      expect(document.activeElement === copy).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: OPTION }));
      expect(screen.queryAllByRole("alert")).toHaveLength(1);
      fireEvent.click(copy);
      expect(screen.getByRole("alert").textContent).toContain(SECOND);
      fireEvent.click(copy);
      await waitFor(() =>
        expect(screen.queryAllByRole("alert").length).toBe(0),
      );
      expect(added).toEqual([]);
    }),
  );
}

for (const [name, work] of WORK) {
  test(
    `${name} started in a dialog fails inside it`,
    withToasts(async (added) => {
      let done: Promise<unknown> | undefined;
      render(
        <WorkDialog
          onCopy={() => {
            done = work();
          }}
        />,
      );
      const copy = await copyButton();
      await startWork(() => fireEvent.click(copy));
      server.answer.resolve(null);
      await done;
      expect((await screen.findByRole("alert")).textContent).toContain(FIRST);
      expect(added).toEqual([]);
    }),
  );

  test(
    `${name} started before the dialog opened fails over the page`,
    withToasts(async (added) => {
      const done = work();
      render(<WorkDialog onCopy={() => undefined} />);
      const copy = await copyButton();
      await startWork(() => fireEvent.click(copy));
      server.answer.resolve(null);
      await done;
      expect(added).toEqual([FIRST]);
      expect(screen.queryAllByRole("alert")).toHaveLength(0);
    }),
  );

  test(
    `${name} fails over the page once its dialog has closed`,
    withToasts(async (added) => {
      let done: Promise<unknown> | undefined;
      const onCopy = () => {
        done = work();
      };
      const { rerender } = render(<WorkDialog onCopy={onCopy} />);
      const copy = await copyButton();
      await startWork(() => fireEvent.click(copy));
      rerender(<WorkDialog onCopy={onCopy} open={false} />);
      server.answer.resolve(null);
      await done;
      expect(added).toEqual([FIRST]);
      expect(screen.queryAllByRole("alert")).toHaveLength(0);
    }),
  );
}

test(
  "work whose start nobody knows fails over the page",
  withToasts(async (added) => {
    render(<WorkDialog onCopy={() => undefined} />);
    const copy = await copyButton();
    server.asked.resolve(null);
    await startWork(() => fireEvent.click(copy));
    fail();
    expect(added).toEqual([FIRST]);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  }),
);

test("notices stand at the top while a dialog is open", async () => {
  const view = (open: boolean) => (
    <ToastProvider closeLabel="Close notification">
      <WorkDialog onCopy={() => undefined} open={open} />
    </ToastProvider>
  );
  const place = () =>
    document.querySelector<HTMLElement>('[data-slot="toast-viewport"]')
      ?.dataset["position"];
  const { rerender } = render(view(false));
  expect(place()).toBe("bottom-right");
  rerender(view(true));
  await waitFor(() => expect(place()).toBe("top-center"));
  rerender(view(false));
  await waitFor(() => expect(place()).toBe("bottom-right"));
});

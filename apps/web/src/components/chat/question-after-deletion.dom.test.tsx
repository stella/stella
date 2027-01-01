import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test" });
const { flushSync } = await import("react-dom");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { createStore, useStore } = await import("zustand");
const { default: messages } = await import("@/i18n/langs/en.json");
const { Button } = await import("@stll/ui/button");
const { DestructiveConfirm } =
  await import("@stll/ui/destructive-confirm-dialog");
const { DialogProvider } = await import("@stll/ui/dialog-context");
const { RowDeleteDialog } =
  await import("@/components/workspaces/row-delete-dialog");
const { ConversationContent, ConversationScrollProvider } =
  await import("@/components/ai-elements/conversation");
const { ChatApprovalContext } = await import("./chat-approval-context");
const { ToolApprovalCard } = await import("./tool-approval-card");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const QUESTION = {
  approval: { id: engineApprovalId("question"), needsApproval: true },
  arguments: JSON.stringify({ query: "court fees" }),
  id: "question",
  input: { query: "court fees" },
  name: "web_search",
  state: "approval-requested",
  type: "tool-call",
} as const;

const DELETE = messages.common.delete;

type AskProps = {
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
};
const DIALOGS = [
  {
    dialog: "the confirm dialog",
    Ask: ({ onConfirm, ...props }: AskProps) => (
      <DestructiveConfirm
        {...props}
        cancelLabel={messages.common.cancel}
        confirmLabel={DELETE}
        describeFailure={() => "Not deleted."}
        onConfirm={async () => {
          onConfirm();
          return await Promise.resolve("done");
        }}
        title="Delete it?"
      />
    ),
  },
  {
    dialog: "the row dialog",
    Ask: (props: AskProps) => (
      <RowDeleteDialog {...props} isBulk={false} name="a" selectedCount={1} />
    ),
  },
];

/** Two changes of one moment: the item or its dialog goes, a question comes. */
const ORDERS = {
  "in one commit": (goes: () => void, comes: () => void) => {
    goes();
    comes();
  },
  "the question first": (goes: () => void, comes: () => void) => {
    flushSync(comes);
    flushSync(goes);
  },
  "the question last": (goes: () => void, comes: () => void) => {
    flushSync(goes);
    flushSync(comes);
  },
};

/** What the question comes together with, and where the focus ends. */
const MOMENTS = [
  {
    moment: "the dialog closes",
    order: "in one commit",
    lands: "the question",
  },
  {
    moment: "the dialog closes",
    order: "the question first",
    lands: "the question",
  },
  {
    moment: "the dialog closes",
    order: "the question last",
    lands: "the question",
  },
  // React takes the closed dialog out in a commit of its own.
  {
    moment: "the dialog leaves the page",
    order: "the question last",
    lands: "the next item",
  },
  {
    moment: "the item leaves, after its dialog",
    order: "in one commit",
    lands: "the next item",
  },
  {
    moment: "the item leaves, after its dialog",
    order: "the question first",
    lands: "the question",
  },
  {
    moment: "the item leaves, after its dialog",
    order: "the question last",
    lands: "the next item",
  },
] as const;

const CASES = DIALOGS.flatMap((dialog) =>
  MOMENTS.map((moment) => ({ ...dialog, ...moment })),
);

/** Whatever still wants the focus has its turn by then. */
const nextFrame = async () => {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  });
};

test.each(CASES)(
  "a question comes as $moment ($dialog, $order): the focus moves once, to $lands",
  async ({ Ask, lands, moment, order }) => {
    const inOrder = ORDERS[order];
    const answered: string[] = [];
    const answer = (id: string) => {
      answered.push(id);
    };
    /** Where the focus went on the page since the two changes began. */
    const landings: EventTarget[] = [];
    const follow = ({ target }: FocusEvent) => {
      if (
        target instanceof Element &&
        target.closest("[data-base-ui-portal]") === null
      ) {
        landings.push(target);
      }
    };
    const begin = () => {
      document.addEventListener("focusin", follow);
    };
    const page = createStore(() => ({
      hasQuestion: false,
      items: ["a", "b", "c"],
    }));
    const removeItem = () => page.setState({ items: ["b", "c"] });
    const askQuestion = () => page.setState({ hasQuestion: true });

    const Page = () => {
      const { hasQuestion, items } = useStore(page);
      const [target, setTarget] = useState<string | null>(null);
      return (
        <main>
          <ul>
            {items.map((item) => (
              <li key={item}>
                <Button
                  aria-haspopup="dialog"
                  onClick={() => setTarget(item)}
                >{`Ask about ${item}`}</Button>
              </li>
            ))}
          </ul>
          <Ask
            onConfirm={() => undefined}
            onOpenChange={() => {
              if (moment !== "the dialog closes") {
                if (moment === "the dialog leaves the page") {
                  removeItem();
                }
                setTarget(null);
                return;
              }
              begin();
              inOrder(() => {
                removeItem();
                setTarget(null);
              }, askQuestion);
            }}
            open={target !== null}
          />
          <ConversationScrollProvider>
            <ConversationContent>
              {hasQuestion && (
                <ToolApprovalCard
                  asked={null}
                  isAwaitingUser
                  isTurnActive={false}
                  part={QUESTION}
                />
              )}
            </ConversationContent>
          </ConversationScrollProvider>
        </main>
      );
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DialogProvider
            labels={{
              close: "Close",
              unsavedChanges: "Unsaved changes",
              unsavedChangesClose: "Close anyway",
            }}
          >
            <ChatApprovalContext
              value={{
                ...testChatApprovalContextValue,
                handleAllowInConversation: answer,
                handleAlwaysAllow: answer,
                handleApprove: answer,
                handleApproveForRun: answer,
                handleDeny: answer,
              }}
            >
              <Page />
            </ChatApprovalContext>
          </DialogProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    const opener = screen.getByRole("button", { name: "Ask about a" });
    opener.focus();
    fireEvent.click(opener);
    const popup = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(popup.contains(document.activeElement)).toBe(true),
    );
    const leaves = new MutationObserver(() => {
      if (!popup.isConnected) {
        leaves.disconnect();
        begin();
        flushSync(askQuestion);
      }
    });
    if (moment === "the dialog leaves the page") {
      leaves.observe(document.body, { childList: true, subtree: true });
    }
    try {
      await act(async () => {
        screen.getByRole("button", { name: DELETE }).click();
      });
      await waitFor(() => expect(popup.isConnected).toBe(false));
      if (moment === "the item leaves, after its dialog") {
        expect(document.activeElement).toBe(opener);
        await act(async () => {
          begin();
          inOrder(removeItem, askQuestion);
        });
      }
      await nextFrame();
      await nextFrame();

      const card = screen
        .getByRole("button", { name: messages.chat.approval.allowOnce })
        .closest("[data-awaits-reader]");
      const next = screen.getByRole("button", { name: "Ask about b" });
      const active = document.activeElement;
      const places = { "the question": card, "the next item": next };
      expect(opener.isConnected).toBe(false);
      expect(active === places[lands]).toBe(true);
      expect(landings.length).toBe(1);
      expect(landings.at(0) === active).toBe(true);

      // What Enter does there: a button is pressed, a card is not.
      if (active instanceof HTMLButtonElement) {
        fireEvent.click(active);
      }
      expect(answered).toEqual([]);
      expect(
        screen.queryByRole("button", { hidden: true, name: "Ask about b" }),
      ).not.toBeNull();
    } finally {
      leaves.disconnect();
      document.removeEventListener("focusin", follow);
    }
  },
);

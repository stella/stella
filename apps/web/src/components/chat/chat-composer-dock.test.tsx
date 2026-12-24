import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";

import { ChatComposerDock } from "@/components/chat/chat-composer-dock";
import { ChatMatterPickerPending } from "@/components/chat/chat-matter-picker.pending";
import { PromptBarPending } from "@/components/chat/docked-composer";
import { FormattingProvider } from "@/i18n/formatting-context";
import en from "@/i18n/langs/en.json";
import { toChatThreadId } from "@/lib/chat-thread-ref";

describe("chat composer dock", () => {
  test("keeps known controls real while only the matter label is pending", () => {
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <ChatComposerDock
              leadingContext={<ChatMatterPickerPending />}
              models={null}
              status="pending"
              threadRef={{
                scope: "global",
                threadId: toChatThreadId("thread-1"),
              }}
            />
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(markup).toContain('data-status="pending"');
    expect(markup).toContain("lucide-layers");
    expect(markup).toContain("lucide-chevron-down");
    expect(markup).toContain("lucide-globe");
    expect(markup).toContain("lucide-eye");
    expect(markup).not.toContain("lucide-eye-off");
    expect(markup).toContain('data-slot="chat-context-ring"');
    expect(markup).not.toContain('role="status"');
    expect(markup.match(/data-slot="skeleton"/gu)).toHaveLength(1);
  });

  const dockFor = (
    runTarget: ChatRunTarget,
    state: "loading" | "ready" = "ready",
  ) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <ChatComposerDock
              models={{
                activeOrganizationId: "org-1",
                threadRef: {
                  scope: "global",
                  threadId: toChatThreadId("thread-1"),
                },
                state: { type: state },
                selectedModel: null,
                selectedReasoningEffort: null,
                selectModel: () => undefined,
                runTarget: {
                  type: "choice",
                  selected: runTarget,
                  select: () => undefined,
                  startedInCloud: null,
                },
              }}
              status="pending"
              threadRef={{
                scope: "global",
                threadId: toChatThreadId("thread-1"),
              }}
            />
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

  test("a chat on the member's computer has no web search switch: its agent always searches", () => {
    expect(dockFor({ kind: "cloud", approvals: "ask" })).toContain(
      "lucide-globe",
    );
    expect(
      dockFor({
        kind: "local",
        harness: "codex",
        model: "gpt-5-codex",
        approvals: "ask",
        reasoningEffort: null,
      }),
    ).not.toContain("lucide-globe");
  });

  const AUTO_LABEL = `>${en.chat.modelSelector.autoLabel}<`;
  const PENDING_CHIP = 'data-composer-chip="pending"';
  const CODEX = {
    kind: "local",
    harness: "codex",
    model: "gpt-5-codex",
    approvals: "ask",
    reasoningEffort: null,
  } as const satisfies ChatRunTarget;

  test("a model chip whose stored choice is not read yet holds a bar, never Auto", () => {
    const pending = dockFor({ kind: "cloud", approvals: "ask" }, "loading");
    expect(pending).toContain(PENDING_CHIP);
    expect(pending).not.toContain(AUTO_LABEL);
    // Once read, a chat on stella with no model chosen says Auto.
    const ready = dockFor({ kind: "cloud", approvals: "ask" });
    expect(ready).toContain(AUTO_LABEL);
    expect(ready).not.toContain(PENDING_CHIP);
  });

  test("a computer's model chip waits for the agent's own name of the model", () => {
    // The member's computers are not read in this render: the chip holds its
    // box instead of showing the stored id and then the agent's label.
    const markup = dockFor(CODEX);
    expect(markup).toContain(PENDING_CHIP);
    expect(markup).not.toContain(">gpt-5-codex<");
  });

  test("keeps the known plus control in the pending prompt row", () => {
    const markup = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={en} timeZone="UTC">
          <PromptBarPending>{null}</PromptBarPending>
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(markup).toContain("lucide-plus");
    expect(markup).toContain("lucide-arrow-up");
  });
});

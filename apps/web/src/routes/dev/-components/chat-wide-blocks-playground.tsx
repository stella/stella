import { useState } from "react";
import type { ComponentProps } from "react";

import type { TableChartResponse } from "@stll/api-contract/table-chart";

import {
  Conversation,
  ConversationContent,
  ConversationScrollProvider,
} from "@/components/ai-elements/conversation";
import { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { ChatMattersContext } from "@/components/chat/chat-matters-context";
import {
  CHAT_THREAD_CONVERSATION_CLASS,
  CHAT_TRANSCRIPT_COLUMN_CLASS_NAME,
} from "@/components/chat/chat-reading-column";
import { ChatTableChart } from "@/components/chat/chat-table-chart";
import { ChatThreadMessages } from "@/components/chat/chat-thread-messages";
import { projectCanonicalChatUIMessages } from "@/components/chat/chat-ui-tools";
import { StreamdownMentionLink } from "@/components/chat/streamdown-mention-link";
import { createPlaygroundChatApproval } from "@/routes/dev/-components/playground-chat-approval";

import { CHAT_WIDE_BLOCKS_CASSETTE } from "./chat-wide-blocks-cassette";

// The chart a table with numbers offers, answered without the API.
const CHART_PLAN = {
  status: "ready",
  plan: {
    kind: "bar",
    columns: [
      { index: 0, role: "label" },
      { index: 1, role: "y" },
      { index: 2, role: "y" },
    ],
    sort: "none",
    title: "Lhůty podle čtvrtletí",
  },
  ranOn: { target: "cloud" },
} satisfies TableChartResponse;
const requestPlan = async () => await Promise.resolve(CHART_PLAN);

// The chat page draws answer tables through `ChatTableChart`, as here.
const STREAMDOWN_COMPONENTS = {
  a: (props: ComponentProps<"a">) => (
    <StreamdownMentionLink {...props} interactive={false} />
  ),
  table: (
    props: Omit<
      ComponentProps<typeof ChatTableChart>,
      "cacheScope" | "threadId"
    >,
  ) => (
    <ChatTableChart
      {...props}
      cacheScope={["dev-active-organization", "dev-user"]}
      threadId="00000000-0000-4000-8000-000000000001"
      requestPlan={requestPlan}
    />
  ),
};

const noop = () => {
  /* no-op in playground */
};

/**
 * Settled answers with wide tables, a diagram and a code block, in the chat
 * page's own transcript boxes: the log box the pane's width comes from and
 * the reading column inside it. The pane is the page's width, so the
 * viewport sets how much room the blocks have beside the column.
 */
export function ChatWideBlocksPlayground() {
  const [messages] = useState(() =>
    projectCanonicalChatUIMessages([...CHAT_WIDE_BLOCKS_CASSETTE]),
  );
  const [activitySession] = useState(() => ({
    reportedUnknownActivityTypes: new Set<string>(),
  }));
  return (
    <ChatMattersContext
      value={{ createDocumentMattersView: { type: "empty" } }}
    >
      <ChatApprovalContext
        value={createPlaygroundChatApproval("dev-active-organization")}
      >
        <ConversationScrollProvider>
          <div className="flex h-[calc(100dvh-2rem)] min-h-0 flex-col">
            <Conversation className={CHAT_THREAD_CONVERSATION_CLASS}>
              <ConversationContent
                className={CHAT_TRANSCRIPT_COLUMN_CLASS_NAME}
                data-chat-wide-blocks-column=""
              >
                <ChatThreadMessages
                  threadAnonymization={{ status: "unknown" }}
                  activitySession={activitySession}
                  isGenerating={false}
                  messages={messages}
                  onAskUserSubmit={() => undefined}
                  onCreateDocumentResolve={noop}
                  onOpenCreatedDocument={noop}
                  onResend={noop}
                  streamdownComponents={STREAMDOWN_COMPONENTS}
                />
              </ConversationContent>
            </Conversation>
          </div>
        </ConversationScrollProvider>
      </ChatApprovalContext>
    </ChatMattersContext>
  );
}

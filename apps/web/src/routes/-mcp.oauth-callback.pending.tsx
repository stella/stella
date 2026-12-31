import type { ReactElement } from "react";

import { useSearch } from "@tanstack/react-router";

import { ButtonFace } from "@stll/ui/control-face";
import { OutcomeScreenFace } from "@stll/ui/outcome-screen-face";

import { MessagePageFace } from "@/components/message-page-face.pending";
import { PageMain } from "@/components/page-main";
import { PendingText } from "@/components/pending-text";
import type { McpOAuthOutcome } from "@/lib/mcp-oauth-channel";
import { framePendingView } from "@/routes/-pending-view.logic";

export const MCP_OAUTH_OUTCOME_LABELS = {
  connected: {
    title: "knowledge.mcp.callbackConnectedTitle",
    description: "knowledge.mcp.callbackConnectedDescription",
  },
  error: {
    title: "knowledge.mcp.callbackFailedTitle",
    description: "knowledge.mcp.callbackFailedDescription",
  },
} as const satisfies Record<
  McpOAuthOutcome["status"],
  { title: string; description: string }
>;

const RetryActionsPending = ({ slug }: { slug: string | undefined }) => (
  <>
    <ButtonFace size="default" variant="default">
      <PendingText id="common.tryAgain" />
    </ButtonFace>
    {slug !== undefined && (
      <ButtonFace size="default" variant="ghost">
        <PendingText id="knowledge.mcp.openTools" />
      </ButtonFace>
    )}
  </>
);

/** A connection just made fills the window; a failed one is a message page. */
export const McpOAuthCallbackShell = ({
  children,
  status,
}: {
  children: ReactElement;
  status: McpOAuthOutcome["status"];
}) => (status === "connected" ? children : <PageMain>{children}</PageMain>);

export const McpOAuthCallbackPending = framePendingView(() => {
  const { connected, slug } = useSearch({
    strict: false,
    select: (search) => ({
      connected: search.status === "connected",
      slug: typeof search.slug === "string" ? search.slug : undefined,
    }),
  });
  const status = connected ? "connected" : "error";
  const { description, title } = MCP_OAUTH_OUTCOME_LABELS[status];
  const texts = {
    description: <PendingText barClassName="w-64" id={description} />,
    title: <PendingText barClassName="w-56 max-w-full" id={title} />,
  };
  return (
    <McpOAuthCallbackShell status={status}>
      {status === "connected" ? (
        <OutcomeScreenFace {...texts} tone="success" />
      ) : (
        <MessagePageFace
          actions={<RetryActionsPending slug={slug} />}
          description={texts.description}
          // The page draws the logo; until then its room is kept.
          logo={null}
          title={texts.title}
        />
      )}
    </McpOAuthCallbackShell>
  );
});

import type { ComponentProps } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button, buttonVariants } from "@stll/ui/button";
import { OutcomeScreen, useCloseTab } from "@stll/ui/outcome-screen";
import type { OutcomeCloseTab } from "@stll/ui/outcome-screen";
import { cn } from "@stll/ui/utils";

import { focusHeading } from "@/components/focus-heading";
import { MessagePage } from "@/components/message-page";
import { mcpConnectorConnection } from "@/lib/api";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { McpOAuthOutcome } from "@/lib/mcp-oauth-channel";
import { useMcpOAuthWindow } from "@/lib/mcp-oauth-channel";
import { pageTitleLiteral } from "@/lib/page-title";
import { resourceMutation } from "@/lib/workspace-realtime";

import { MCP_OAUTH_OUTCOME_LABELS } from "./-mcp.oauth-callback.pending";

/** Where integrations are connected and managed. */
export const MCP_TOOLS_PATH = "/knowledge/tools";

/**
 * A failed sign-in's way on. With the connector named, "Try again" starts its
 * sign-in once more and the integration's page is one click away; without it,
 * the integrations page is where connecting starts.
 */
const RetryActions = ({ slug }: { slug: string | undefined }) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const goToTools = () =>
    detached(
      navigate({ to: MCP_TOOLS_PATH, search: slug ? { slug } : {} }),
      "mcp-oauth-outcome.navigate",
    );
  const notifyFailed = (error: unknown) => {
    notifyUserError(error, t("knowledge.mcp.errorTitle"), {
      description: userErrorFromThrown(
        error,
        t("knowledge.mcp.errorDescription"),
      ),
    });
  };
  const openOAuthWindow = useMcpOAuthWindow((outcome) => {
    if (outcome.status === "connected") {
      goToTools();
    }
  });
  // Built outside useMutation so the connection start's result types the
  // mutation instead of being inferred back from useMutation's own generics.
  const restartFn = resourceMutation({
    mutation: "connectMcpServer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (connectorSlug: string) =>
      await mcpConnectorConnection.start(connectorSlug),
  });
  const restart = useMutation({
    mutationFn: restartFn,
    onSuccess: (data) => {
      // A connector that no longer signs in through OAuth is set up on its
      // own page.
      if (
        data.type !== "oauth2" ||
        openOAuthWindow(data.authorizeUrl) === "invalid"
      ) {
        goToTools();
      }
    },
    onError: notifyFailed,
  });

  if (slug === undefined) {
    return (
      <Link className={cn(buttonVariants())} to={MCP_TOOLS_PATH}>
        {t("common.tryAgain")}
      </Link>
    );
  }
  return (
    <>
      <Button
        loading={restart.isPending}
        onClick={() => restart.mutate(slug)}
        type="button"
      >
        {t("common.tryAgain")}
      </Button>
      <Link
        className={cn(buttonVariants({ variant: "ghost" }))}
        search={{ slug }}
        to={MCP_TOOLS_PATH}
      >
        {t("knowledge.mcp.openTools")}
      </Link>
    </>
  );
};

type McpOAuthOutcomeScreenProps = {
  outcome: McpOAuthOutcome;
  slug: string | undefined;
  closeTab?: OutcomeCloseTab;
};

/**
 * Where an integration's sign-in ends. A popup tells its opener and closes. A
 * tab that stays open shows the connection just made, or why there is none and
 * the way on.
 */
export const McpOAuthOutcomeScreen = ({
  outcome,
  slug,
  closeTab,
  surface = "page",
}: McpOAuthOutcomeScreenProps & {
  surface?: ComponentProps<typeof OutcomeScreen>["surface"];
}) => {
  const t = useTranslations();
  const labels = MCP_OAUTH_OUTCOME_LABELS[outcome.status];
  const title = t(labels.title);
  const description = t(labels.description);
  if (outcome.status === "connected") {
    return (
      <OutcomeScreen
        {...(closeTab === undefined ? {} : { closeTab })}
        description={description}
        documentTitle={pageTitleLiteral(title)}
        surface={surface}
        title={title}
        tone="success"
      />
    );
  }
  return (
    <McpNotConnected
      closeTab={closeTab}
      description={description}
      slug={slug}
      title={title}
    />
  );
};

const McpNotConnected = ({
  closeTab,
  description,
  slug,
  title,
}: {
  closeTab: OutcomeCloseTab | undefined;
  description: string;
  slug: string | undefined;
  title: string;
}) => {
  useCloseTab(closeTab);
  return (
    <>
      <title>{pageTitleLiteral(title)}</title>
      <MessagePage
        actions={<RetryActions slug={slug} />}
        description={description}
        headingRef={focusHeading}
        title={title}
      />
    </>
  );
};

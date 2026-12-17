import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { mcpConnectorConnection } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { mcpConnectionsOptions } from "@/lib/knowledge/queries";
import {
  subscribeToMcpConnectionRefresh,
  useMcpOAuthWindow,
} from "@/lib/mcp-oauth-channel";
import { resourceMutation } from "@/lib/workspace-realtime";

type McpReconnectButtonProps = {
  slug: string;
  authType: "none" | "bearer" | "oauth2";
  oauthRefresh?: "self" | "owner";
};

export const useMcpConnectionOAuthRefresh = (enabled = true) => {
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const onConnected = useLatestCallback(() => {
    detached(
      queryClient.invalidateQueries({
        queryKey: mcpConnectionsOptions(activeOrganizationId, userId).queryKey,
      }),
      "mcp-reconnect-button.invalidate",
    );
  });
  useExternalSyncEffect(() => {
    if (!enabled) {
      return undefined;
    }
    return subscribeToMcpConnectionRefresh(onConnected);
  }, [enabled, onConnected]);
};

export const McpReconnectButton = ({
  slug,
  authType,
  oauthRefresh = "self",
}: McpReconnectButtonProps) => {
  const t = useTranslations();
  useMcpConnectionOAuthRefresh(
    oauthRefresh === "self" && authType === "oauth2",
  );
  const reconnect = useMcpReconnect(slug);

  switch (authType) {
    case "none":
      return null;
    case "bearer":
      return (
        <Button
          className="min-h-11"
          render={<Link search={{ slug }} to="/knowledge/tools" />}
          size="xs"
          variant="outline"
        >
          {t("common.reconnect")}
        </Button>
      );
    case "oauth2":
      return (
        <Button
          className="min-h-11"
          disabled={reconnect.isPending}
          disabledReason={t("common.connecting")}
          onClick={() => reconnect.mutate()}
          size="xs"
          type="button"
          variant="outline"
        >
          {t("common.reconnect")}
        </Button>
      );
    default:
      return panic(authType satisfies never);
  }
};

export const useMcpReconnect = (slug: string) => {
  const t = useTranslations();
  const handleError = (error: unknown) => {
    notifyUserError(error, t("knowledge.mcp.errorTitle"), {
      description: userErrorFromThrown(
        error,
        t("knowledge.mcp.errorDescription"),
      ),
    });
  };
  const openOAuthWindow = useMcpOAuthWindow((outcome) => {
    if (outcome.status === "error") {
      handleError(undefined);
    }
  });
  const queryClient = useQueryClient();
  // Built outside useMutation so the connection start's result types the
  // mutation instead of being inferred back from useMutation's own generics.
  const reconnectMutationFn = resourceMutation({
    mutation: "connectMcpServer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async () => await mcpConnectorConnection.start(slug),
  });
  return useMutation({
    mutationFn: reconnectMutationFn,
    onSuccess: (data) => {
      switch (data.type) {
        case "oauth2":
          if (openOAuthWindow(data.authorizeUrl) === "invalid") {
            handleError(undefined);
          }
          return;
        case "bearer":
        case "none":
          handleError(undefined);
          return;
        default:
          panic(data satisfies never);
      }
    },
    onError: handleError,
  });
};

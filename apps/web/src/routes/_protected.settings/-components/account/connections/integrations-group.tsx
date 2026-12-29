import { useState } from "react";

import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useLinkProps } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { MCP_GATEWAY_CONNECTORS_MAX } from "@stll/api-contract/limits";
import { stripDirectionalControls } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { ChevronRightIcon } from "@stll/ui/icons";
import {
  ItemRow,
  type RowAction,
  RowsSection,
  type RowStatusTone,
} from "@stll/ui/rows";
import { SettingsRow } from "@stll/ui/settings";

import { getCatalogueIconImageSrc } from "@/components/catalogue/catalogue-entry-icon.logic";
import { McpAuthorizationReview } from "@/components/mcp-authorization-review";
import {
  useMcpConnectionOAuthRefresh,
  useMcpReconnect,
} from "@/components/mcp-reconnect-button";
import { useProxiedIconSrc } from "@/components/proxied-icon";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import {
  canApproveIntegrationAuthorization,
  type IntegrationAuthorizationStatus,
  type IntegrationConnection,
  integrationStatus,
  matchesConnectionQuery,
} from "@/lib/account/connections.logic";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  type CatalogueMcp,
  isEffectivelyInstalled,
} from "@/lib/knowledge/catalogue-types";
import {
  mcpConnectionsOptions,
  mcpConnectorsOptions,
  type McpConnectorsResponse,
} from "@/lib/knowledge/queries";
import { catalogueOptions } from "@/lib/knowledge/queries/catalogue";
import { toSafeId } from "@/lib/safe-id";
import { useResourceMutation } from "@/lib/workspace-realtime";

type McpWritePolicy = IntegrationConnection["writePolicy"];

const MCP_WRITE_POLICY_ORDER: readonly McpWritePolicy[] = [
  "read_only",
  "ask_before_writing",
  "allow_writes",
];

const MCP_WRITE_POLICY_LABEL_KEYS = {
  read_only: "settings.connections.writePolicyReadOnly",
  ask_before_writing: "settings.connections.writePolicyAskBeforeWriting",
  allow_writes: "settings.connections.writePolicyAllowWrites",
} as const;

const useToolsLink = (search: { kind: "mcp" } | { slug: string }) => {
  const { href, onClick } = useLinkProps({ to: "/knowledge/tools", search });
  return { href: href ?? panic("Missing tools route"), onClick };
};

export type IntegrationsData = {
  /** Every integration the organization added. */
  installed: readonly CatalogueMcp[];
  /** The ones matching the search query. */
  visible: readonly CatalogueMcp[];
  connectionBySlug: ReadonlyMap<string, IntegrationConnection>;
  authorizationStatusBySlug: ReadonlyMap<
    string,
    IntegrationAuthorizationStatus
  >;
  authorizationReviewBySlug: ReadonlyMap<
    string,
    McpConnectorsResponse["connectors"][number]["authorizationReview"]
  >;
};

export const useIntegrations = (query: string): IntegrationsData => {
  const { id: userId, activeOrganizationId } = useAuthenticatedUser();
  const { data: catalogue } = useSuspenseQuery(
    catalogueOptions(activeOrganizationId, userId),
  );
  const { data: connectionsData } = useSuspenseQuery(
    mcpConnectionsOptions(activeOrganizationId, userId),
  );
  const { data: connectorsData } = useSuspenseQuery(
    mcpConnectorsOptions(activeOrganizationId),
  );

  const connectionBySlug = new Map<string, IntegrationConnection>(
    connectionsData.connections.map((connection) => [
      connection.connectorSlug,
      connection,
    ]),
  );
  const installed = catalogue.entries
    .filter((entry) => entry.kind === "mcp")
    .filter((entry) => isEffectivelyInstalled(entry));
  const visible = installed.filter((entry) =>
    matchesConnectionQuery(query, [entry.displayName, entry.description]),
  );
  const authorizationStatusBySlug = new Map(
    connectorsData.connectors.map((connector) => [
      connector.slug,
      connector.authorizationStatus,
    ]),
  );
  const authorizationReviewBySlug = new Map(
    connectorsData.connectors.map((connector) => [
      connector.slug,
      connector.authorizationReview,
    ]),
  );
  return {
    installed,
    visible,
    connectionBySlug,
    authorizationStatusBySlug,
    authorizationReviewBySlug,
  };
};

/**
 * Integrations the organization added (MCP servers the AI calls in chat), with
 * this user's sign-in state. Browsing and adding stays in Tools; each row opens
 * its entry there.
 */
export const IntegrationsGroup = ({
  showAdd,
  integrations: {
    visible,
    connectionBySlug,
    authorizationStatusBySlug,
    authorizationReviewBySlug,
  },
}: {
  showAdd: boolean;
  integrations: IntegrationsData;
}) => {
  const t = useTranslations();
  useMcpConnectionOAuthRefresh();
  const format = useFormatter();
  const canManageOrganizationSettings = usePermissions({
    organizationSettings: ["update"],
  });

  const link = useToolsLink({ kind: "mcp" });
  const rank = (item: CatalogueMcp) =>
    connectionBySlug.get(item.installedConnectorSlug ?? item.slug)?.status ===
    "connected"
      ? 0
      : 1;
  const connectedCount = [...connectionBySlug.values()].filter(
    ({ suppliesTools }) => suppliesTools,
  ).length;
  return (
    <RowsSection
      title={t("settings.connections.integrationsTitle")}
      description={
        connectedCount > MCP_GATEWAY_CONNECTORS_MAX
          ? t("settings.connections.integrationsOverLimit", {
              max: format.number(MCP_GATEWAY_CONNECTORS_MAX),
            })
          : undefined
      }
    >
      {visible
        .toSorted((a, b) => rank(a) - rank(b))
        .map((entry) => {
          const connectorSlug = entry.installedConnectorSlug ?? entry.slug;
          const authorizationStatus =
            authorizationStatusBySlug.get(connectorSlug);
          const review = authorizationReviewBySlug.get(connectorSlug);
          const approval =
            canApproveIntegrationAuthorization(
              canManageOrganizationSettings,
              authorizationStatus,
            ) &&
            review !== undefined &&
            review !== null &&
            review.issuer !== null
              ? { ...review, issuer: review.issuer }
              : undefined;
          return (
            <IntegrationRow
              key={connectorSlug}
              entry={entry}
              connectorSlug={connectorSlug}
              connection={connectionBySlug.get(connectorSlug)}
              authorizationStatus={authorizationStatus}
              approval={approval}
            />
          );
        })}
      {showAdd && (
        <SettingsRow
          title={
            <DottedDetail
              title={t("settings.connections.browseIntegrations")}
              detail={t("settings.connections.integrationsDescription")}
            >
              {t("settings.connections.browseIntegrations")}
            </DottedDetail>
          }
        >
          <Button
            render={<a {...link} />}
            aria-label={t("settings.connections.browseIntegrations")}
            variant="ghost"
            size="icon"
          >
            <DirectionalIcon icon={ChevronRightIcon} className="size-4" />
          </Button>
        </SettingsRow>
      )}
    </RowsSection>
  );
};

const STATUS_TONES = {
  neutral: "inactive",
  success: "ok",
  warning: "attention",
} as const satisfies Record<
  NonNullable<ReturnType<typeof integrationStatus>>["tone"],
  RowStatusTone
>;

type AuthorizationApproval = NonNullable<
  McpConnectorsResponse["connectors"][number]["authorizationReview"]
> & { issuer: string };

const buildIntegrationRowActions = (
  primaryAction: RowAction | undefined,
  approveAction: RowAction,
  hasApproval: boolean,
): readonly [RowAction] | readonly [RowAction, RowAction] | undefined => {
  if (primaryAction !== undefined && hasApproval) {
    return [primaryAction, approveAction];
  }
  if (primaryAction !== undefined) {
    return [primaryAction];
  }
  if (hasApproval) {
    return [approveAction];
  }
  return undefined;
};

type IntegrationRowProps = {
  entry: CatalogueMcp;
  connectorSlug: string;
  connection: IntegrationConnection | undefined;
  authorizationStatus: IntegrationAuthorizationStatus | undefined;
  approval: AuthorizationApproval | undefined;
};

const IntegrationRow = ({
  entry,
  connectorSlug,
  connection,
  authorizationStatus,
  approval,
}: IntegrationRowProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const link = useToolsLink({ slug: entry.slug });
  const reconnectLink = useToolsLink({ slug: connectorSlug });
  const [open, setOpen] = useState(false);
  const proxied = useProxiedIconSrc(entry.iconUrl);
  const src = getCatalogueIconImageSrc(entry.icon) ?? proxied;
  const reconnect = useMcpReconnect(connectorSlug);
  const updateWritePolicy = useResourceMutation({
    resource: {
      mutation: "updateMcpConnection",
      scope: { type: "organization" },
    },
    mutationFn: async (nextPolicy: McpWritePolicy) => {
      if (connection === undefined) {
        return;
      }
      await invokeAppOnlyWrite(
        "mcp.connections.write-policy.update",
        async () =>
          unwrapApiResponse(
            await api.mcp
              .connections({
                connectionId: toSafeId<"mcpUserConnection">(connection.id),
              })
              .patch({ writePolicy: nextPolicy }),
          ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: mcpConnectionsOptions(activeOrganizationId, userId).queryKey,
      });
    },
    onError: (error) => {
      notifyUserError(error, t("settings.connections.writePolicyUpdateError"));
    },
  });
  const status = integrationStatus({
    authType: entry.authType,
    authorizationStatus,
    connection,
  });
  const displayName = stripDirectionalControls(entry.displayName);
  const canReconnect =
    entry.authType !== "none" &&
    (connection?.status === "needs_reauth" || connection?.status === "revoked");
  const configurableConnection =
    !canReconnect &&
    connection?.status === "connected" &&
    connection.responseDisposition === "normal"
      ? connection
      : undefined;
  const reconnectAction =
    entry.authType === "oauth"
      ? ({
          kind: "button",
          label: t("common.reconnect"),
          pending: reconnect.isPending,
          onPress: () => reconnect.mutate(),
        } as const satisfies RowAction)
      : ({
          kind: "link",
          label: t("common.reconnect"),
          ...reconnectLink,
        } as const satisfies RowAction);
  const approveAction = {
    kind: "button",
    label: t("common.approve"),
    onPress: () => setOpen(true),
  } as const satisfies RowAction;
  const writePolicyAction: RowAction | undefined =
    configurableConnection !== undefined
      ? {
          kind: "menu",
          id: "write-policy",
          ariaLabel: t("settings.connections.writePolicyLabel", {
            name: displayName,
          }),
          label: t(
            MCP_WRITE_POLICY_LABEL_KEYS[configurableConnection.writePolicy],
          ),
          items: MCP_WRITE_POLICY_ORDER.map((policy) => ({
            label: t(MCP_WRITE_POLICY_LABEL_KEYS[policy]),
            onSelect: () => {
              if (policy !== configurableConnection.writePolicy) {
                updateWritePolicy.mutate(policy);
              }
            },
          })),
        }
      : undefined;

  const initialAction =
    connection === undefined &&
    entry.authType !== "none" &&
    authorizationStatus !== "needs_reapproval"
      ? ({
          kind: "link",
          label: t("settings.connections.connectAccount"),
          ...link,
        } as const)
      : writePolicyAction;
  const actions = buildIntegrationRowActions(
    canReconnect ? reconnectAction : initialAction,
    approveAction,
    approval !== undefined,
  );
  return (
    <>
      <ItemRow
        title={displayName}
        link={link}
        media={
          src === undefined
            ? { type: "avatar", name: displayName }
            : { type: "image", src, alt: "" }
        }
        description={entry.description || undefined}
        status={
          status === null ||
          (status.labelKey === "common.notConnected" &&
            connection === undefined)
            ? undefined
            : { tone: STATUS_TONES[status.tone], label: t(status.labelKey) }
        }
        actions={actions}
      />
      {approval !== undefined && (
        <ApproveAuthorizationDialog
          connectorSlug={connectorSlug}
          {...approval}
          open={open}
          setOpen={setOpen}
        />
      )}
    </>
  );
};

const ApproveAuthorizationDialog = ({
  connectorSlug,
  issuer,
  endpointOrigins,
  open,
  setOpen,
}: AuthorizationApproval & {
  connectorSlug: string;
  open: boolean;
  setOpen: (open: boolean) => void;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const approve = useMutation({
    mutationFn: async () => {
      const connectorApi = api.mcp.connectors({ slug: connectorSlug });
      return unwrapApiResponse(
        await connectorApi["approve-authorization"].post({
          confirmedIssuer: issuer,
          confirmedEndpointOrigins: endpointOrigins,
        }),
      );
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: mcpConnectorsOptions(activeOrganizationId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: mcpConnectionsOptions(activeOrganizationId, userId)
            .queryKey,
        }),
      ]);
      setOpen(false);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "ApproveAuthorizationButton:failure",
        scope: {
          type: "handler",
          handlerId: "ApproveAuthorizationButton:failure",
        },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("common.approve")}</DialogTitle>
        </DialogHeader>
        <McpAuthorizationReview
          issuer={issuer}
          endpointOrigins={endpointOrigins}
        />
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                disabled={approve.isPending}
                disabledReason={t("common.approving")}
                onClick={() => approve.mutate()}
                variant="outline"
              >
                {t("common.approve")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

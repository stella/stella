import { useState } from "react";

import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  AUTO_CONNECT_ISSUER_ORIGINS,
  type OrganizationAutoConnectIssuer,
} from "@stll/api-contract/auto-connect";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import {
  List,
  ListGroup,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  fetchOrgAutoConnectSettings,
  removeOrgAutoConnectIssuer,
  trustOrgAutoConnectIssuer,
} from "@/features/auto-connect/auto-connect-api";
import { useTextSubmission } from "@/hooks/use-text-submission";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { formatFullTimestamp } from "@/lib/relative-time";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { CopyValueField } from "./sso-shared";

/** The query the auto-connect section reads and its mutations refresh. */
const AUTO_CONNECT_SETTINGS_QUERY_KEY = ["org-auto-connect-settings"] as const;

const ISSUER_PLACEHOLDER = `${AUTO_CONNECT_ISSUER_ORIGINS[0]}/issuers/…`;

/**
 * The auto-connect settings read. The SSO page starts it beside its own
 * settings read, so the section does not wait a network round for it.
 */
export const useAutoConnectSettingsQuery = () =>
  useQuery(
    resourceQueryOptions(
      queryOptions({
        queryKey: AUTO_CONNECT_SETTINGS_QUERY_KEY,
        queryFn: async ({ signal }) =>
          await fetchOrgAutoConnectSettings(signal),
      }),
      { type: "independent" },
    ),
  );
type AutoConnectSettingsQuery = ReturnType<typeof useAutoConnectSettingsQuery>;

/**
 * Claude auto-connect: the tenant ID an administrator enters in Claude, the
 * Claude organizations the organization trusts, and trusting another by its
 * issuer URL. Shown beside SSO because it is another way members reach the
 * organization without the sign-in screen.
 */
export const AutoConnectSection = ({
  settingsQuery,
}: {
  settingsQuery: AutoConnectSettingsQuery;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const invalidate = async () => {
    await queryClient.invalidateQueries({
      queryKey: AUTO_CONNECT_SETTINGS_QUERY_KEY,
    });
  };

  const view = queryView(settingsQuery);

  return (
    <ListGroup>
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle>
            {t("settings.organization.autoConnect.title")}
          </ListGroupTitle>
          <ListGroupDescription>
            {t("settings.organization.autoConnect.description")}
          </ListGroupDescription>
        </ListGroupHeading>
      </ListGroupHeader>
      {view.type === "items" ? (
        <div className="flex flex-col gap-4">
          <p className="bg-muted/40 text-foreground rounded-lg p-4 text-sm">
            {t("settings.organization.autoConnect.warning")}
          </p>
          <CopyValueField
            label={t("settings.organization.autoConnect.tenantId")}
            value={view.items.tenantId}
          />
          <TrustedIssuers issuers={view.items.issuers} onChanged={invalidate} />
          <TrustIssuer onChanged={invalidate} />
        </div>
      ) : (
        <QueryViewFeedback view={view} />
      )}
    </ListGroup>
  );
};

const TrustedIssuers = ({
  issuers,
  onChanged,
}: {
  issuers: readonly OrganizationAutoConnectIssuer[];
  onChanged: () => Promise<void>;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [pendingRemove, setPendingRemove] =
    useState<OrganizationAutoConnectIssuer | null>(null);
  const pendingIssuer = pendingRemove?.issuer ?? "";

  const removeMutationFn = resourceMutation({
    mutation: "removeOrganizationAutoConnectIssuer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (issuerId: string) =>
      await removeOrgAutoConnectIssuer(issuerId),
  });
  const removeMutation = useMutation({
    mutationFn: removeMutationFn,
    onSuccess: async () => {
      setPendingRemove(null);
      await onChanged();
      stellaToast.add({
        title: t("settings.organization.autoConnect.removed"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const confirmRemove = async (): Promise<DestructiveConfirmOutcome> => {
    if (pendingRemove !== null) {
      await removeMutation.mutateAsync(pendingRemove.id);
    }
    return "done";
  };

  if (issuers.length === 0) {
    return null;
  }

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <span className="text-foreground text-sm font-medium">
          {t("settings.organization.autoConnect.listTitle")}
        </span>
        <List>
          {issuers.map((issuer) => (
            <ListItem key={issuer.id}>
              <ListItemContent>
                <ListItemTitle dir="ltr">{issuer.issuer}</ListItemTitle>
                <ListItemDescription>
                  {issuer.createdByName === null
                    ? t("settings.organization.autoConnect.addedOn", {
                        date: formatFullTimestamp(issuer.createdAt),
                      })
                    : t("settings.organization.autoConnect.addedByOn", {
                        name: issuer.createdByName,
                        date: formatFullTimestamp(issuer.createdAt),
                      })}
                </ListItemDescription>
              </ListItemContent>
              <ListItemActions>
                <Button
                  disabled={removeMutation.isPending}
                  disabledReason={t("common.deleting")}
                  onClick={() => setPendingRemove(issuer)}
                  size="sm"
                  type="button"
                  variant="muted-destructive"
                >
                  {t("common.remove")}
                </Button>
              </ListItemActions>
            </ListItem>
          ))}
        </List>
      </div>
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={pendingIssuer}
        confirmLabel={t("common.remove")}
        description={t("settings.organization.autoConnect.removeDescription")}
        failureMessage={t("errors.actionFailed")}
        inputLabel={t("admin.deleteTypeToConfirm", { name: pendingIssuer })}
        loading={removeMutation.isPending}
        onConfirm={confirmRemove}
        onOpenChange={(open) => {
          if (!open && !removeMutation.isPending) {
            setPendingRemove(null);
          }
        }}
        open={pendingRemove !== null}
        title={t("settings.organization.autoConnect.removeTitle")}
      />
    </>
  );
};

const TrustIssuer = ({ onChanged }: { onChanged: () => Promise<void> }) => {
  const t = useTranslations();
  const queryClient = useQueryClient();

  const trustMutationFn = resourceMutation({
    mutation: "trustOrganizationAutoConnectIssuer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (issuer: string) =>
      await trustOrgAutoConnectIssuer(issuer),
  });
  const trustMutation = useMutation({
    mutationFn: trustMutationFn,
    onSuccess: async () => {
      await onChanged();
      stellaToast.add({
        title: t("settings.organization.autoConnect.added"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  const draft = useTextSubmission({
    onSubmit: async (value) => {
      if (!value) {
        return false;
      }
      const result = await Result.tryPromise(
        async () => await trustMutation.mutateAsync(value),
      );
      return Result.isOk(result);
    },
  });

  const trimmed = draft.text.trim();
  return (
    <Form
      density="compact"
      layout="inline"
      onSubmit={(event) => {
        event.preventDefault();
        draft.save();
      }}
    >
      <Input
        aria-label={t("settings.organization.autoConnect.issuerLabel")}
        autoComplete="off"
        className="min-w-64 flex-1"
        dir="ltr"
        onChange={(event) => draft.edit(event.target.value)}
        placeholder={ISSUER_PLACEHOLDER}
        type="url"
        value={draft.text}
      />
      <Button
        disabled={draft.saving || trimmed === ""}
        disabledReason={
          draft.saving
            ? t("common.loading")
            : t("errors.apiCodes.validationRequired")
        }
        loading={draft.saving}
        type="submit"
        variant="outline"
      >
        {t("settings.organization.autoConnect.add")}
      </Button>
    </Form>
  );
};

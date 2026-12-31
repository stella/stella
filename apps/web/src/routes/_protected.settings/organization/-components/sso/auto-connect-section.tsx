import { useState } from "react";

import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { OrganizationAutoConnectIssuer } from "@stll/api-contract/auto-connect";
import { Button } from "@stll/ui/button";
import { Collapsible, CollapsiblePanel } from "@stll/ui/collapsible";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { Form } from "@stll/ui/form";
import { Heading } from "@stll/ui/heading";
import { Input } from "@stll/ui/input";
import { SettingsPanel, SettingsRow, SettingsSection } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

import { CopyControl } from "@/components/copy-control";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  fetchOrgAutoConnectSettings,
  removeOrgAutoConnectIssuer,
  trustOrgAutoConnectIssuer,
} from "@/features/auto-connect/auto-connect-api";
import { useTextSubmission } from "@/hooks/use-text-submission";
import { useFormatter } from "@/i18n/formatting-context";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import { SettingsFoldTrigger } from "@/routes/_protected.settings/-components/settings-fold";
import { CopyActionSlot } from "@/routes/_protected.settings/organization/-components/organization/copy-control-face.pending";
import { IdentifierRow } from "@/routes/_protected.settings/organization/-components/organization/identifier-panel.pending";

/** The query the auto-connect section reads and its mutations refresh. */
const AUTO_CONNECT_SETTINGS_QUERY_KEY = ["org-auto-connect-settings"] as const;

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
    <>
      <section className="flex flex-col gap-2">
        <Heading className="mx-1" level={2} variant="section">
          {t("settings.organization.autoConnect.separateAccess")}
        </Heading>
        <Collapsible>
          <SettingsFoldTrigger
            label={t("settings.organization.autoConnect.title")}
          />
          <CollapsiblePanel hiddenUntilFound>
            {view.type === "items" ? (
              <ul className="divide-y">
                <SettingsPanel>
                  <p className="text-sm">
                    {t("settings.organization.autoConnect.warning")}
                  </p>
                  <p className="text-muted-foreground mt-2 text-sm">
                    {t("settings.organization.autoConnect.description")}
                  </p>
                </SettingsPanel>
                <IdentifierRow
                  action={
                    <CopyActionSlot>
                      <CopyControl
                        labelWidth="shown"
                        size="sm"
                        text={view.items.tenantId}
                        variant="ghost"
                      />
                    </CopyActionSlot>
                  }
                  title={t("settings.organization.autoConnect.tenantId")}
                  value={view.items.tenantId}
                />
                <TrustIssuer onChanged={invalidate} />
              </ul>
            ) : null}
          </CollapsiblePanel>
        </Collapsible>
        {view.type !== "items" && <QueryViewFeedback view={view} />}
      </section>
      {view.type === "items" && (
        <TrustedIssuers issuers={view.items.issuers} onChanged={invalidate} />
      )}
    </>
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
  const format = useFormatter();
  const queryClient = useQueryClient();
  const [pendingRemove, setPendingRemove] =
    useState<OrganizationAutoConnectIssuer | null>(null);
  const addedLine = ({
    createdAt,
    createdByName,
  }: OrganizationAutoConnectIssuer) => {
    const date = format.dateTime(new Date(createdAt), { dateStyle: "medium" });
    return createdByName === null
      ? t("settings.organization.autoConnect.addedOn", { date })
      : t("settings.organization.autoConnect.addedByOn", {
          name: createdByName,
          date,
        });
  };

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
      <SettingsSection title={t("settings.organization.autoConnect.listTitle")}>
        {issuers.map((issuer) => (
          <SettingsRow
            description={addedLine(issuer)}
            key={issuer.id}
            title={issuer.issuer}
          >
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
          </SettingsRow>
        ))}
      </SettingsSection>
      <DestructiveConfirm
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.remove")}
        description={
          <>
            {t("settings.organization.autoConnect.removeDescription")}
            {/* stella knows no name for it; who added it, and when, tells
                it from the others. */}
            <span className="mt-1 block">
              {pendingRemove !== null && addedLine(pendingRemove)}
            </span>
          </>
        }
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        onConfirm={confirmRemove}
        onOpenChange={(open) => {
          if (!open) {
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
    <SettingsPanel>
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
          className="min-w-40 flex-1"
          dir="ltr"
          onChange={(event) => draft.edit(event.target.value)}
          placeholder={t("settings.organization.autoConnect.issuerLabel")}
          type="url"
          value={draft.text}
        />
        {(draft.saving || trimmed !== "") && (
          <Button
            disabled={draft.saving}
            disabledReason={t("common.loading")}
            loading={draft.saving}
            type="submit"
            variant="outline"
          >
            {t("settings.organization.autoConnect.add")}
          </Button>
        )}
      </Form>
    </SettingsPanel>
  );
};

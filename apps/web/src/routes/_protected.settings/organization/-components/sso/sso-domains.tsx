import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { OrganizationSsoDomainSummary } from "@stll/api-contract/sso";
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
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";
import { stellaToast } from "@stll/ui/toast";

import {
  addOrgSsoDomain,
  removeOrgSsoDomain,
  verifyOrgSsoDomain,
} from "@/features/sso/sso-api";
import { useTextSubmission } from "@/hooks/use-text-submission";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { formatFullTimestamp } from "@/lib/relative-time";
import { resourceMutation } from "@/lib/workspace-realtime";

import { CopyValueField, SsoListTruncated } from "./sso-shared";

const DNS_RECORD_TYPE = "TXT";

type SsoDomainsProps = {
  domains: readonly OrganizationSsoDomainSummary[];
  /** The organization has more domains than `domains` holds. */
  domainsTruncated: boolean;
  onChanged: () => Promise<void>;
  /** A titled list on its own; none inside the setup checklist's step. */
  header?: { title: string; description: string } | undefined;
};

/**
 * The organization's email domains: the table with each domain's status,
 * the DNS record a pending domain still needs, and adding or removing one.
 */
export const SsoDomains = ({
  domains,
  domainsTruncated,
  header,
  onChanged,
}: SsoDomainsProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [pendingDelete, setPendingDelete] =
    useState<OrganizationSsoDomainSummary | null>(null);
  const pendingDeleteDomain = pendingDelete?.domain ?? "";

  const deleteDomainMutationFn = resourceMutation({
    mutation: "removeOrganizationSsoDomain",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (domainId: string) => await removeOrgSsoDomain(domainId),
  });
  const deleteDomainMutation = useMutation({
    mutationFn: deleteDomainMutationFn,
    onSuccess: async () => {
      setPendingDelete(null);
      await onChanged();
      stellaToast.add({
        title: t("settings.organization.sso.domains.deleted"),
        type: "success",
      });
    },
  });

  const pendingDomains = domains.filter(
    (domain) => domain.status === "pending",
  );

  const confirmDeleteDomain = async (): Promise<DestructiveConfirmOutcome> => {
    if (pendingDelete !== null) {
      await deleteDomainMutation.mutateAsync(pendingDelete.id);
    }
    return "done";
  };

  return (
    <div className="flex flex-col gap-4">
      {(header !== undefined || domains.length > 0) && (
        <ListGroup>
          {header !== undefined && (
            <ListGroupHeader>
              <ListGroupHeading>
                <ListGroupTitle>{header.title}</ListGroupTitle>
                <ListGroupDescription>
                  {header.description}
                </ListGroupDescription>
              </ListGroupHeading>
            </ListGroupHeader>
          )}
          {domains.length > 0 && (
            <List>
              {domains.map((domain) => (
                <ListItem key={domain.id}>
                  <ListItemContent>
                    <ListItemTitle dir="ltr">{domain.domain}</ListItemTitle>
                  </ListItemContent>
                  {domain.status === "verified" ? (
                    <ListItemStatus tone="success">
                      {t("common.verified")}
                    </ListItemStatus>
                  ) : (
                    <ListItemStatus tone="warning">
                      {t("settings.organization.sso.domains.pending")}
                    </ListItemStatus>
                  )}
                  <ListItemActions>
                    <Button
                      disabled={deleteDomainMutation.isPending}
                      disabledReason={t("common.deleting")}
                      onClick={() => setPendingDelete(domain)}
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
          )}
        </ListGroup>
      )}
      {domainsTruncated && <SsoListTruncated shown={domains.length} />}

      {pendingDomains.map((domain) => (
        <DnsRecordInstructions
          domain={domain}
          key={domain.id}
          onChanged={onChanged}
        />
      ))}

      <AddDomain hasDomains={domains.length > 0} onChanged={onChanged} />

      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={pendingDeleteDomain}
        confirmLabel={t("common.remove")}
        description={pendingDeleteDomain}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("admin.deleteTypeToConfirm", {
          name: pendingDeleteDomain,
        })}
        loading={deleteDomainMutation.isPending}
        onConfirm={confirmDeleteDomain}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDelete(null);
          }
        }}
        open={pendingDelete !== null}
        title={t("common.confirmAction")}
      />
    </div>
  );
};

/** The TXT record a pending domain needs, and a check for it. */
const DnsRecordInstructions = ({
  domain,
  onChanged,
}: {
  domain: OrganizationSsoDomainSummary;
  onChanged: () => Promise<void>;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();

  const verifyDomainMutationFn = resourceMutation({
    mutation: "verifyOrganizationSsoDomain",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async () => await verifyOrgSsoDomain(domain.id),
  });
  const verifyDomainMutation = useMutation({
    mutationFn: verifyDomainMutationFn,
    onSuccess: async ({ verified }) => {
      await onChanged();
      stellaToast.add({
        title: verified
          ? t("settings.organization.sso.domains.verified")
          : t("settings.organization.sso.domains.recordNotFound"),
        type: verified ? "success" : "warning",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  return (
    <section className="bg-muted/40 flex flex-col gap-3 rounded-lg p-4">
      <p className="text-foreground text-sm">
        {t("settings.organization.sso.domains.dnsInstructions", {
          domain: domain.domain,
        })}
      </p>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5 text-sm">
          <span className="text-foreground font-medium">
            {t("common.type")}
          </span>
          <code className="font-mono text-xs" dir="ltr">
            {DNS_RECORD_TYPE}
          </code>
        </div>
        <CopyValueField label={t("common.name")} value={domain.txtHost} />
        <CopyValueField label={t("common.value")} value={domain.txtValue} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={verifyDomainMutation.isPending}
          disabledReason={t("common.loading")}
          loading={verifyDomainMutation.isPending}
          onClick={() => verifyDomainMutation.mutate()}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("settings.organization.sso.domains.checkNow")}
        </Button>
        {domain.lastCheckedAt !== null && (
          <span className="text-muted-foreground text-xs">
            {t("settings.organization.sso.domains.lastChecked", {
              checkedAt: formatFullTimestamp(domain.lastCheckedAt),
            })}
          </span>
        )}
      </div>
    </section>
  );
};

/** Adding a domain: the field at once, or behind a button once one exists. */
const AddDomain = ({
  hasDomains,
  onChanged,
}: {
  hasDomains: boolean;
  onChanged: () => Promise<void>;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  const createDomainMutationFn = resourceMutation({
    mutation: "addOrganizationSsoDomain",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (domain: string) => await addOrgSsoDomain(domain),
  });
  const createDomainMutation = useMutation({
    mutationFn: createDomainMutationFn,
    onSuccess: async () => {
      await onChanged();
      stellaToast.add({
        title: t("settings.organization.sso.domains.added"),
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
        async () => await createDomainMutation.mutateAsync(value),
      );
      return Result.isOk(result);
    },
    onAcknowledged: () => setOpen(false),
  });

  if (hasDomains && !open && draft.text === "") {
    return (
      <div>
        <Button
          onClick={() => setOpen(true)}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("settings.organization.sso.domains.addAnother")}
        </Button>
      </div>
    );
  }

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
        aria-label={t("settings.organization.sso.domains.inputLabel")}
        autoComplete="off"
        className="min-w-48 flex-1"
        dir="ltr"
        onChange={(event) => draft.edit(event.target.value)}
        placeholder="firm.example"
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
        {t("settings.organization.sso.domains.add")}
      </Button>
      {hasDomains && (
        <Button
          onClick={() => {
            setOpen(false);
            draft.edit("");
          }}
          type="button"
          variant="ghost"
        >
          {t("common.cancel")}
        </Button>
      )}
    </Form>
  );
};

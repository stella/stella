import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import {
  identifySsoBrand,
  ORGANIZATION_SSO_SEAT_LIMIT_MAX,
} from "@stll/api-contract/sso";
import type {
  OrganizationScimTokenSummary,
  OrganizationSsoPendingMemberSummary,
  OrganizationSsoPolicyRequirement,
  OrganizationSsoProviderSummary,
  OrganizationSsoProvisioningMode,
  OrganizationSsoSettingsResponse,
  UpdateOrganizationSsoPolicyBody,
} from "@stll/api-contract/sso";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import {
  DestructiveConfirm,
  DestructiveConfirmDialog,
} from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { Field, FieldDescription, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Heading } from "@stll/ui/heading";
import { ExternalLinkIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { ListItemMedia, ListItemStatus } from "@stll/ui/list";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsPanel, SettingsRow, SettingsSection } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

import { SsoBrandMark } from "@/components/auth/sso-provider-mark";
import { CopyControl } from "@/components/copy-control";
import {
  approveOrgSsoPendingMember,
  createOrganizationScimToken,
  rejectOrgSsoPendingMember,
  removeOrgSsoProvider,
  revokeOrganizationScimToken,
  saveOrgSsoPolicy,
} from "@/features/sso/sso-api";
import { SSO_PROTOCOL_NAMES } from "@/features/sso/sso-providers";
import { SSO_SETUP_PICKER } from "@/features/sso/sso-setup-kinds";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { resourceMutation } from "@/lib/workspace-realtime";

import { SsoDomains } from "./sso-domains";
import { parseSeatLimitInput, scimBaseUrl } from "./sso-setup.logic";
import { CopyValueField, ssoAuthOrigin, SsoListTruncated } from "./sso-shared";

type Refresh = () => Promise<void>;

/** Saves the organization's SSO policy; every section edits through it. */
const usePolicyMutation = ({
  onChanged,
  successKey,
}: {
  onChanged: Refresh;
  successKey: TranslationKey;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resourceMutation({
      mutation: "saveOrganizationSsoPolicy",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (body: UpdateOrganizationSsoPolicyBody) =>
        await saveOrgSsoPolicy(body),
    }),
    onSuccess: async () => {
      await onChanged();
      stellaToast.add({ title: t(successKey), type: "success" });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

/** A connected provider's technical values, for its administrator. */
const TechnicalDetails = ({
  provider,
}: {
  provider: OrganizationSsoProviderSummary;
}) => {
  const t = useTranslations();
  return (
    <Collapsible>
      <CollapsibleTrigger render={<Button size="sm" variant="muted" />}>
        {t("settings.organization.sso.active.technicalDetails")}
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-4 pt-3">
          {provider.spMetadataUrl !== null && (
            <CopyValueField
              label={t("settings.organization.sso.active.spEntityId")}
              value={provider.spMetadataUrl}
            />
          )}
          {provider.acsUrl !== null && (
            <CopyValueField
              label={t("settings.organization.sso.active.acsUrl")}
              value={provider.acsUrl}
            />
          )}
          {provider.protocol === "oidc" && (
            <CopyValueField
              label={t("settings.organization.sso.connect.redirectUriLabel")}
              value={provider.callbackUrl}
            />
          )}
          {provider.clientId !== null && (
            <CopyValueField
              label={t("settings.organization.sso.connect.clientIdLabel")}
              value={provider.clientId}
            />
          )}
          <CopyValueField
            label={t("settings.organization.sso.active.idpIssuer")}
            value={provider.issuer}
          />
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
};

/** The connected providers, each with its sign-in link and test. */
const SsoConnections = ({
  onChanged,
  providers,
  providersTruncated,
}: {
  providers: readonly OrganizationSsoProviderSummary[];
  /** The organization has more providers than `providers` holds. */
  providersTruncated: boolean;
  onChanged: Refresh;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [pendingDelete, setPendingDelete] =
    useState<OrganizationSsoProviderSummary | null>(null);
  const pendingDeleteLabel =
    pendingDelete?.displayName ?? pendingDelete?.providerId ?? "";

  const deleteProviderMutationFn = resourceMutation({
    mutation: "removeOrganizationSsoProvider",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (providerId: string) =>
      await removeOrgSsoProvider(providerId),
  });
  const deleteProviderMutation = useMutation({
    mutationFn: deleteProviderMutationFn,
    onSuccess: async () => {
      setPendingDelete(null);
      await onChanged();
      stellaToast.add({
        title: t("settings.organization.sso.active.providerDeleted"),
        type: "success",
      });
    },
  });

  const confirmDeleteProvider =
    async (): Promise<DestructiveConfirmOutcome> => {
      if (pendingDelete !== null) {
        await deleteProviderMutation.mutateAsync(pendingDelete.providerId);
      }
      return "done";
    };

  return (
    <SettingsSection
      action={
        <Button
          render={
            <Link
              search={{ setup: SSO_SETUP_PICKER }}
              to="/settings/organization/sso"
            />
          }
          size="sm"
          variant="outline"
        >
          {t("settings.organization.sso.active.addProvider")}
        </Button>
      }
      title={t("settings.organization.sso.active.connectionsTitle")}
    >
      {providers.map((provider) => {
        const brand = identifySsoBrand(provider.issuer);
        return (
          <SettingsRow
            description={
              <>
                {t("settings.organization.sso.active.providerDomains")}:{" "}
                <bdi dir="ltr">{provider.domains.join(", ")}</bdi>
              </>
            }
            footer={
              <div className="flex flex-col gap-4">
                <CopyValueField
                  label={t("settings.organization.sso.active.signInLink")}
                  value={provider.launchUrl}
                />
                <TechnicalDetails provider={provider} />
              </div>
            }
            key={provider.id}
            media={
              brand === null ? undefined : (
                <ListItemMedia variant="icon">
                  <SsoBrandMark brand={brand} />
                </ListItemMedia>
              )
            }
            title={
              <>
                {provider.displayName ?? provider.providerId}{" "}
                <span className="text-muted-foreground font-normal">
                  {SSO_PROTOCOL_NAMES[provider.protocol]}
                </span>
              </>
            }
          >
            <Button
              render={
                <a
                  href={sanitizeHref(provider.launchUrl)}
                  rel="noreferrer"
                  target="_blank"
                />
              }
              size="sm"
              variant="outline"
            >
              <ExternalLinkIcon />
              {t("settings.organization.sso.wizard.testAction")}
            </Button>
            <Button
              disabled={deleteProviderMutation.isPending}
              disabledReason={t("common.deleting")}
              onClick={() => setPendingDelete(provider)}
              size="sm"
              type="button"
              variant="muted-destructive"
            >
              {t("common.delete")}
            </Button>
          </SettingsRow>
        );
      })}
      {providersTruncated && (
        <SettingsPanel>
          <SsoListTruncated shown={providers.length} />
        </SettingsPanel>
      )}
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={pendingDeleteLabel}
        confirmLabel={t("common.delete")}
        description={pendingDeleteLabel}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("admin.deleteTypeToConfirm", {
          name: pendingDeleteLabel,
        })}
        loading={deleteProviderMutation.isPending}
        onConfirm={confirmDeleteProvider}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDelete(null);
          }
        }}
        open={pendingDelete !== null}
        title={t("common.confirmAction")}
      />
    </SettingsSection>
  );
};

const REQUIREMENT_CHOICES = [
  {
    value: "optional",
    title: "settings.organization.sso.active.optionalTitle",
    description: "settings.organization.sso.active.optionalDescription",
  },
  {
    value: "required",
    title: "settings.organization.sso.active.requiredTitle",
    description: "settings.organization.sso.active.requiredDescription",
  },
] as const satisfies readonly {
  value: OrganizationSsoPolicyRequirement;
  title: TranslationKey;
  description: TranslationKey;
}[];

/**
 * Optional or required SSO; requiring it asks first. Requiring it is open
 * only once every member has signed in through SSO, and until then the
 * choice says how many have not.
 */
const SsoSignInMode = ({
  membersWithoutSsoCount,
  onChanged,
  requirement,
}: {
  requirement: OrganizationSsoPolicyRequirement;
  membersWithoutSsoCount: number;
  onChanged: Refresh;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const requireBlocked =
    requirement !== "required" && membersWithoutSsoCount > 0;
  const [confirming, setConfirming] = useState(false);
  const policyMutation = usePolicyMutation({
    onChanged,
    successKey: "settings.organization.sso.active.policyUpdated",
  });

  return (
    <SettingsSection
      description={t("settings.organization.sso.active.requirementDescription")}
      title={t("settings.organization.sso.active.requirementTitle")}
    >
      <SettingsPanel>
        <fieldset className="flex flex-col gap-2">
          <legend className="sr-only">
            {t("settings.organization.sso.active.requirementLegend")}
          </legend>
          {REQUIREMENT_CHOICES.map((choice) => (
            <Label key={choice.value} variant="choice-card">
              <input
                checked={requirement === choice.value}
                className="accent-primary mt-0.5 size-4 shrink-0"
                disabled={
                  policyMutation.isPending ||
                  (choice.value === "required" && requireBlocked)
                }
                name="sso-requirement"
                onChange={() => {
                  if (choice.value === "required") {
                    setConfirming(true);
                  } else {
                    policyMutation.mutate({ requirement: "optional" });
                  }
                }}
                type="radio"
                value={choice.value}
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium">{t(choice.title)}</span>
                <span className="text-muted-foreground text-xs">
                  {t(choice.description)}
                </span>
                {choice.value === "required" && requireBlocked && (
                  <span className="text-warning-foreground text-xs">
                    {t("settings.organization.sso.active.requiredBlocked", {
                      count: format.number(membersWithoutSsoCount),
                    })}
                  </span>
                )}
              </span>
            </Label>
          ))}
        </fieldset>
      </SettingsPanel>
      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !policyMutation.isPending) {
            setConfirming(false);
          }
        }}
        open={confirming}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings.organization.sso.active.requireConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.organization.sso.active.requireConfirmBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              {t("common.cancel")}
            </AlertDialogClose>
            <Button
              disabled={policyMutation.isPending}
              disabledReason={t("common.saving")}
              loading={policyMutation.isPending}
              onClick={() =>
                policyMutation.mutate(
                  { requirement: "required" },
                  { onSettled: () => setConfirming(false) },
                )
              }
            >
              {t("settings.organization.sso.active.requireConfirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
};

const PROVISIONING_MODES = [
  {
    value: "admin_approval",
    label: "settings.organization.sso.active.modeAdminApproval",
  },
  {
    value: "jit_active",
    label: "settings.organization.sso.active.modeJitActive",
  },
  {
    value: "invite_only",
    label: "settings.organization.sso.active.modeInviteOnly",
  },
] as const satisfies readonly {
  value: OrganizationSsoProvisioningMode;
  label: TranslationKey;
}[];

const isProvisioningMode = (
  value: unknown,
): value is OrganizationSsoProvisioningMode =>
  PROVISIONING_MODES.some((mode) => mode.value === value);

type ProvisioningModeFieldProps = {
  provisioningMode: OrganizationSsoProvisioningMode;
  onChanged: Refresh;
};

/**
 * What a first SSO sign-in does for someone who is not yet a member. A choice
 * saves at once; a refused save shows its error.
 */
export const SsoProvisioningModeField = ({
  onChanged,
  provisioningMode,
}: ProvisioningModeFieldProps) => {
  const t = useTranslations();
  const policyMutation = usePolicyMutation({
    onChanged,
    successKey: "settings.organization.sso.active.provisioningUpdated",
  });
  const modes = PROVISIONING_MODES.map((mode) => ({
    value: mode.value,
    label: t(mode.label),
  }));
  return (
    <Field className="max-w-sm">
      <FieldLabel>
        {t("settings.organization.sso.active.firstSignIn")}
      </FieldLabel>
      <Select
        disabled={policyMutation.isPending}
        items={modes}
        onValueChange={(value) => {
          if (isProvisioningMode(value) && value !== provisioningMode) {
            policyMutation.mutate({ provisioningMode: value });
          }
        }}
        value={provisioningMode}
      >
        <SelectTrigger className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {modes.map((mode) => (
            <SelectItem key={mode.value} value={mode.value}>
              {mode.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
};

const PENDING_REASON = {
  admin_approval: {
    label: "settings.organization.sso.active.pendingReasonApproval",
    tone: "neutral",
  },
  seat_limit_reached: {
    label: "settings.organization.sso.active.pendingReasonSeatLimit",
    tone: "warning",
  },
  member_limit_reached: {
    label: "settings.organization.sso.active.pendingReasonMemberLimit",
    tone: "warning",
  },
} as const satisfies Record<
  OrganizationSsoPendingMemberSummary["reason"],
  { label: TranslationKey; tone: "neutral" | "warning" }
>;

/**
 * Why the person waits: who removed them before, or what holds them up.
 *
 * Boundary: during a rollout, or after the API alone is rolled back, this page
 * can read from an API that sends no `removal`. Make it required once every
 * running API sends it: one release after the one that ships it.
 */
const PendingMemberReason = ({
  pending: { reason, removal },
}: {
  pending: Pick<OrganizationSsoPendingMemberSummary, "reason"> &
    Partial<Pick<OrganizationSsoPendingMemberSummary, "removal">>;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  if (removal === null || removal === undefined) {
    const { label, tone } = PENDING_REASON[reason];
    return <ListItemStatus tone={tone}>{t(label)}</ListItemStatus>;
  }
  const date = format.dateTime(new Date(removal.removedAt), {
    dateStyle: "medium",
  });
  return (
    <ListItemStatus tone="warning">
      {removal.removedByName === null
        ? t("settings.organization.sso.active.pendingRemoved", { date })
        : t("settings.organization.sso.active.pendingRemovedBy", {
            date,
            name: removal.removedByName,
          })}
    </ListItemStatus>
  );
};

type NewPeopleProps = {
  provisioningMode: OrganizationSsoProvisioningMode;
  seatLimit: number | null;
  activeSeatCount: number;
  pendingMembers: readonly OrganizationSsoPendingMemberSummary[];
  /** More people wait than `pendingMembers` holds. */
  pendingMembersTruncated: boolean;
  onChanged: Refresh;
};

/** What a first SSO sign-in does, the seat limit and pending approvals. */
const SsoNewPeople = ({
  activeSeatCount,
  onChanged,
  pendingMembers,
  pendingMembersTruncated,
  provisioningMode,
  seatLimit,
}: NewPeopleProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const [seatLimitInput, setSeatLimitInput] = useState(
    seatLimit === null ? "" : String(seatLimit),
  );
  const policyMutation = usePolicyMutation({
    onChanged,
    successKey: "settings.organization.sso.active.provisioningUpdated",
  });
  const parsedSeatLimit = parseSeatLimitInput(
    seatLimitInput,
    ORGANIZATION_SSO_SEAT_LIMIT_MAX,
  );

  const approveMutationFn = resourceMutation({
    mutation: "approveOrganizationSsoPendingMember",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (pendingId: string) =>
      await approveOrgSsoPendingMember(pendingId),
  });
  const approveMutation = useMutation({
    mutationFn: approveMutationFn,
    onSuccess: async () => {
      await onChanged();
      stellaToast.add({
        title: t("settings.organization.sso.active.pendingApproved"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const rejectMutationFn = resourceMutation({
    mutation: "rejectOrganizationSsoPendingMember",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (pendingId: string) =>
      await rejectOrgSsoPendingMember(pendingId),
  });
  const rejectMutation = useMutation({
    mutationFn: rejectMutationFn,
    onSuccess: async () => {
      await onChanged();
      stellaToast.add({
        title: t("settings.organization.sso.active.pendingRejected"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const deciding = approveMutation.isPending || rejectMutation.isPending;

  return (
    <SettingsSection
      description={t(
        "settings.organization.sso.active.provisioningDescription",
      )}
      title={t("settings.organization.sso.active.provisioningTitle")}
    >
      {/* A settings form's stack: the fields one under another at the start,
          each with what qualifies it, and the seat limit's save under it. */}
      <SettingsPanel>
        <div className="flex w-full flex-col gap-6">
          <SsoProvisioningModeField
            onChanged={onChanged}
            provisioningMode={provisioningMode}
          />
          <Form
            onSubmit={(event) => {
              event.preventDefault();
              if (parsedSeatLimit.valid) {
                policyMutation.mutate({
                  seatLimit: parsedSeatLimit.seatLimit,
                });
              }
            }}
          >
            <Field className="max-w-sm">
              <FieldLabel>
                {t("settings.organization.sso.active.seatLimitLabel")}
              </FieldLabel>
              <Input
                dir="ltr"
                inputMode="numeric"
                onChange={(event) => setSeatLimitInput(event.target.value)}
                placeholder={t(
                  "settings.organization.sso.active.seatLimitPlaceholder",
                )}
                value={seatLimitInput}
              />
              <FieldDescription>
                {seatLimit === null
                  ? t("settings.organization.sso.active.seatsActive", {
                      count: activeSeatCount,
                    })
                  : t("settings.organization.sso.active.seatsUsed", {
                      active: String(activeSeatCount),
                      limit: String(seatLimit),
                    })}
              </FieldDescription>
            </Field>
            <Button
              className="w-fit"
              disabled={policyMutation.isPending || !parsedSeatLimit.valid}
              disabledReason={
                policyMutation.isPending
                  ? t("common.saving")
                  : t("settings.organization.sso.active.seatLimitInvalid", {
                      max: format.number(ORGANIZATION_SSO_SEAT_LIMIT_MAX),
                    })
              }
              type="submit"
              variant="outline"
            >
              {t("common.save")}
            </Button>
          </Form>
        </div>
      </SettingsPanel>
      {pendingMembers.length > 0 && (
        <SettingsPanel inset="flush">
          <Heading className="mx-4 mt-3" level={3} variant="label">
            {t("settings.organization.sso.active.pendingTitle", {
              count: `${format.number(pendingMembers.length)}${pendingMembersTruncated ? "+" : ""}`,
            })}
          </Heading>
        </SettingsPanel>
      )}
      {pendingMembers.map((pending) => (
        <SettingsRow
          description={
            <>
              {pending.name !== null && (
                <>
                  <BidiText as="span">{pending.email}</BidiText>
                  {" · "}
                </>
              )}
              <PendingMemberReason pending={pending} />
            </>
          }
          key={pending.id}
          title={<BidiText as="span">{pending.name ?? pending.email}</BidiText>}
        >
          <Button
            disabled={deciding}
            disabledReason={t("common.loading")}
            onClick={() => approveMutation.mutate(pending.id)}
            size="sm"
            type="button"
          >
            {t("common.approve")}
          </Button>
          <Button
            disabled={deciding}
            disabledReason={t("common.loading")}
            onClick={() => rejectMutation.mutate(pending.id)}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("common.decline")}
          </Button>
        </SettingsRow>
      ))}
      {pendingMembersTruncated && (
        <SettingsPanel>
          <SsoListTruncated shown={pendingMembers.length} />
        </SettingsPanel>
      )}
    </SettingsSection>
  );
};

/** SCIM provisioning: the endpoint, tokens to create and revoke. */
const SsoScim = ({
  onChanged,
  tokens,
}: {
  tokens: readonly OrganizationScimTokenSummary[];
  onChanged: Refresh;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(tokens.length > 0);
  /** The bearer value shown once, with the token it belongs to. */
  const [createdToken, setCreatedToken] = useState<{
    tokenId: string;
    bearerToken: string;
  } | null>(null);
  const createdBearerToken = createdToken?.bearerToken ?? null;
  const baseUrl = scimBaseUrl(ssoAuthOrigin());

  const createTokenMutationFn = resourceMutation({
    mutation: "createOrganizationScimToken",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async () => await createOrganizationScimToken({}),
  });
  const createTokenMutation = useMutation({
    mutationFn: createTokenMutationFn,
    onSuccess: async (created) => {
      setCreatedToken({
        tokenId: created.token.id,
        bearerToken: created.bearerToken,
      });
      stellaToast.add({
        title: t("settings.organization.sso.active.scimTokenCreated"),
        type: "success",
      });
      await onChanged();
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const revokeTokenMutationFn = resourceMutation({
    mutation: "revokeOrganizationScimToken",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (tokenId: string) =>
      await revokeOrganizationScimToken(tokenId),
  });
  const revokeTokenMutation = useMutation({
    mutationFn: revokeTokenMutationFn,
    onSuccess: async (_revoked, tokenId) => {
      setCreatedToken((current) =>
        current?.tokenId === tokenId ? null : current,
      );
      stellaToast.add({
        title: t("settings.organization.sso.active.scimTokenRevoked"),
        type: "success",
      });
      await onChanged();
    },
  });

  return (
    <SettingsSection
      action={
        open ? (
          <Button
            disabled={createTokenMutation.isPending}
            disabledReason={t("common.loading")}
            loading={createTokenMutation.isPending}
            onClick={() => createTokenMutation.mutate()}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("settings.organization.sso.active.scimGenerateToken")}
          </Button>
        ) : (
          <Button
            onClick={() => setOpen(true)}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("settings.organization.sso.active.scimSetUp")}
          </Button>
        )
      }
      description={t("settings.organization.sso.active.scimDescription")}
      title={t("settings.organization.sso.active.scimTitle")}
    >
      {open && (
        <SettingsPanel>
          <div className="flex flex-col gap-4">
            <CopyValueField
              label={t("settings.organization.sso.active.scimBaseUrl")}
              value={baseUrl}
            />
            {createdBearerToken !== null && (
              <div className="flex flex-col gap-1.5">
                <p className="text-foreground text-sm">
                  {t("settings.organization.sso.active.scimTokenOnceNotice")}
                </p>
                <div className="border-border flex items-center gap-2 rounded-lg border py-1 ps-3 pe-1">
                  <code
                    className="text-foreground min-w-0 flex-1 font-mono text-xs break-all"
                    dir="ltr"
                  >
                    {createdBearerToken}
                  </code>
                  <CopyControl
                    size="xs"
                    text={createdBearerToken}
                    variant="ghost"
                  />
                </div>
              </div>
            )}
          </div>
        </SettingsPanel>
      )}
      {open &&
        tokens.map((token) => (
          <SettingsRow
            description={
              token.status === "active"
                ? t("settings.organization.sso.active.scimTokenExpires", {
                    date: format.dateTime(new Date(token.expiresAt), {
                      dateStyle: "medium",
                    }),
                  })
                : t("settings.organization.sso.active.scimTokenRevokedAt")
            }
            key={token.id}
            title={
              <code className="font-mono text-xs" dir="ltr">
                {token.id}
              </code>
            }
          >
            {token.status === "active" && (
              <DestructiveConfirm
                cancelLabel={t("common.cancel")}
                confirmLabel={t(
                  "settings.organization.sso.active.scimRevokeTokenNamed",
                )}
                description={t(
                  "settings.organization.sso.active.scimRevokeTokenConsequence",
                )}
                describeFailure={(error) =>
                  describeUserError(error, t("errors.actionFailed"))
                }
                onConfirm={async () => {
                  await revokeTokenMutation.mutateAsync(token.id);
                  return "done";
                }}
                title={t(
                  "settings.organization.sso.active.scimRevokeTokenTitle",
                  {
                    token: token.id,
                  },
                )}
                trigger={
                  <Button
                    disabled={revokeTokenMutation.isPending}
                    disabledReason={t("common.loading")}
                    size="sm"
                    type="button"
                    variant="muted-destructive"
                  >
                    {t("settings.organization.sso.active.scimRevokeToken")}
                  </Button>
                }
              />
            )}
          </SettingsRow>
        ))}
    </SettingsSection>
  );
};

type SsoActiveProps = {
  settings: OrganizationSsoSettingsResponse;
  onChanged: Refresh;
};

/** The page once a provider is connected: connections and access rules. */
export const SsoActive = ({ onChanged, settings }: SsoActiveProps) => {
  const t = useTranslations();
  const truncated = new Set(settings.truncatedLists);
  return (
    <>
      <SsoConnections
        onChanged={onChanged}
        providers={settings.providers}
        providersTruncated={truncated.has("providers")}
      />
      <SsoSignInMode
        membersWithoutSsoCount={settings.membersWithoutSsoCount}
        onChanged={onChanged}
        requirement={settings.requirement}
      />
      <SsoNewPeople
        activeSeatCount={settings.activeSeatCount}
        onChanged={onChanged}
        pendingMembers={settings.pendingMembers}
        pendingMembersTruncated={truncated.has("pendingMembers")}
        provisioningMode={settings.provisioningMode}
        seatLimit={settings.seatLimit}
      />
      <SsoScim onChanged={onChanged} tokens={settings.scimTokens} />
      <SsoDomains
        domains={settings.domains}
        domainsTruncated={truncated.has("domains")}
        header={{
          title: t("settings.organization.sso.domains.title"),
          description: t("settings.organization.sso.domains.description"),
        }}
        onChanged={onChanged}
      />
    </>
  );
};

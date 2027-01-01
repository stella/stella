import { Fragment, useId, useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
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
import { BidiText, stripDirectionalControls } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  DestructiveConfirm,
  DestructiveConfirmDialog,
} from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { Field, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Heading } from "@stll/ui/heading";
import { NewTabIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ListItemMedia, ListItemStatus } from "@stll/ui/list";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import {
  SettingsPanel,
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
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
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";
import { CopyActionSlot } from "@/routes/_protected.settings/organization/-components/organization/copy-control-face.pending";
import { IdentifierRow } from "@/routes/_protected.settings/organization/-components/organization/identifier-panel.pending";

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
    <SettingsFold
      label={t("settings.organization.sso.active.technicalDetails")}
      whenClosed="keep"
    >
      <div className="flex flex-col gap-4">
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
    </SettingsFold>
  );
};

/** The name somebody gave the connection; null where none can be read. */
const nameOf = ({
  displayName,
}: OrganizationSsoProviderSummary): string | null => {
  const visible = stripDirectionalControls(displayName ?? "").trim();
  return visible === "" ? null : visible;
};

/** The connected providers, each with its sign-in link and test. */
const SsoConnections = ({
  onChanged,
  providers,
  providersTruncated,
  requirement,
}: {
  providers: readonly OrganizationSsoProviderSummary[];
  requirement: OrganizationSsoPolicyRequirement;
  /** The organization has more providers than `providers` holds. */
  providersTruncated: boolean;
  onChanged: Refresh;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [pendingDelete, setPendingDelete] =
    useState<OrganizationSsoProviderSummary | null>(null);
  const givenName = pendingDelete === null ? null : nameOf(pendingDelete);
  const providerName = isolatedText(
    givenName ?? pendingDelete?.providerId ?? "",
  );
  // An early connection can have an id only, which nobody should type.
  const isUnnamed = givenName === null;
  const confirmation = givenName ?? t("common.remove");
  const capabilities = useQuery({
    ...authCapabilitiesOptions,
    enabled: pendingDelete !== null,
  });
  const view = queryView(capabilities);
  const canSignInByCode =
    requirement === "optional" &&
    capabilities.fetchStatus === "idle" &&
    view.type === "items" &&
    view.refetchError === undefined &&
    view.items.emailOtp;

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
          <Fragment key={provider.id}>
            <SettingsRow
              description={
                <>
                  {t("settings.organization.sso.active.providerDomains")}:{" "}
                  <bdi dir="ltr">{provider.domains.join(", ")}</bdi>
                </>
              }
              media={
                brand === null ? undefined : (
                  <ListItemMedia variant="icon">
                    <SsoBrandMark brand={brand} />
                  </ListItemMedia>
                )
              }
              title={
                <>
                  {nameOf(provider) ?? provider.providerId}{" "}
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
                <NewTabIcon />
                {t("settings.organization.sso.wizard.testAction")}
                <span className="sr-only"> {t("common.openInNewTab")}</span>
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
            <IdentifierRow
              title={t("settings.organization.sso.active.signInLink")}
              value={provider.launchUrl}
              action={
                <CopyActionSlot>
                  <CopyControl
                    labelWidth="shown"
                    size="sm"
                    text={provider.launchUrl}
                    variant="ghost"
                  />
                </CopyActionSlot>
              }
            />
            <TechnicalDetails provider={provider} />
          </Fragment>
        );
      })}
      {providersTruncated && (
        <SettingsPanel>
          <SsoListTruncated shown={providers.length} />
        </SettingsPanel>
      )}
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={confirmation}
        confirmLabel={t("common.remove")}
        description={
          <>
            {t("settings.organization.sso.active.providerRemoval", {
              provider: providerName,
            })}
            <span className="mt-1 block">
              {t("settings.organization.sso.active.providerRemovalAccess", {
                provider: providerName,
              })}
            </span>
            {canSignInByCode && (
              <span className="mt-1 block">
                {t("settings.organization.sso.active.providerRemovalCode")}
              </span>
            )}
            {pendingDelete !== null && pendingDelete.domains.length > 0 && (
              <span className="mt-1 block">
                {t("settings.organization.sso.active.providerDomains")}:{" "}
                <bdi dir="ltr">{pendingDelete.domains.join(", ")}</bdi>
              </span>
            )}
          </>
        }
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={
          isUnnamed
            ? t("common.typeWordsToConfirm", { words: confirmation })
            : t("common.typeNameToConfirm")
        }
        loading={deleteProviderMutation.isPending}
        onConfirm={confirmDeleteProvider}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDelete(null);
          }
        }}
        open={pendingDelete !== null}
        phrase={isUnnamed ? "in-label" : "in-title"}
        title={t("settings.organization.sso.active.removeProviderTitle", {
          name: providerName,
        })}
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
  const warningId = useId();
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
      <SettingsPanel inset="flush">
        <fieldset>
          <legend className="sr-only">
            {t("settings.organization.sso.active.requirementLegend")}
          </legend>
          <ul className="divide-y">
            {REQUIREMENT_CHOICES.map((choice) => {
              const id = `sso-requirement-${choice.value}`;
              const ids = settingsRowIds(id);
              const title = t(choice.title);
              const required = choice.value === "required";
              const description = t(choice.description);
              return (
                <SettingsRow
                  key={choice.value}
                  id={id}
                  interaction={required ? "none" : "label"}
                  title={
                    required ? (
                      <DottedDetail title={title} detail={description}>
                        {title}
                      </DottedDetail>
                    ) : (
                      title
                    )
                  }
                  description={
                    required
                      ? t("settings.organization.sso.active.requiredSummary")
                      : description
                  }
                >
                  <input
                    aria-describedby={
                      required && requirement !== "required"
                        ? `${ids.description} ${warningId}`
                        : ids.description
                    }
                    id={ids.control}
                    aria-labelledby={ids.label}
                    checked={requirement === choice.value}
                    className="accent-primary size-4 shrink-0"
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
                </SettingsRow>
              );
            })}
          </ul>
        </fieldset>
      </SettingsPanel>
      {requirement !== "required" && (
        <SettingsPanel>
          <p className="flex items-start gap-2 text-sm" id={warningId}>
            <span
              aria-hidden="true"
              className="bg-warning mt-1.5 size-1.5 shrink-0 rounded-full"
            />
            {requireBlocked
              ? t("settings.organization.sso.active.requiredBlocked", {
                  count: membersWithoutSsoCount,
                })
              : t("settings.organization.sso.active.requireConfirmBody")}
          </p>
        </SettingsPanel>
      )}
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
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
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
              }
            />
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
  asRow?: boolean;
  provisioningMode: OrganizationSsoProvisioningMode;
  onChanged: Refresh;
};

/**
 * What a first SSO sign-in does for someone who is not yet a member. A choice
 * saves at once; a refused save shows its error.
 */
export const SsoProvisioningModeField = ({
  asRow = false,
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
  const title = t("settings.organization.sso.active.firstSignIn");
  const picker = (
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
      <SelectTrigger variant={asRow ? "row" : "field"} aria-label={title}>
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
  );
  if (asRow) {
    return (
      <SettingsRow title={title} control="value">
        {picker}
      </SettingsRow>
    );
  }
  return (
    <Field className="max-w-sm">
      <FieldLabel>{title}</FieldLabel>
      {picker}
    </Field>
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

  const seatRow = "sso-seat-limit";
  const seatIds = settingsRowIds(seatRow);
  const changed =
    !parsedSeatLimit.valid || parsedSeatLimit.seatLimit !== seatLimit;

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
      <SsoProvisioningModeField
        asRow
        onChanged={onChanged}
        provisioningMode={provisioningMode}
      />
      <SettingsRow
        id={seatRow}
        title={t("settings.organization.sso.active.seatLimitLabel")}
        description={
          seatLimit === null
            ? t("settings.organization.sso.active.seatsActive", {
                count: activeSeatCount,
              })
            : t("settings.organization.sso.active.seatsUsed", {
                active: String(activeSeatCount),
                limit: String(seatLimit),
              })
        }
        control="value"
      >
        <Form
          density="compact"
          layout="inline"
          onSubmit={(event) => {
            event.preventDefault();
            if (changed && parsedSeatLimit.valid && !policyMutation.isPending) {
              policyMutation.mutate({ seatLimit: parsedSeatLimit.seatLimit });
            }
          }}
        >
          <Input
            aria-labelledby={seatIds.label}
            aria-describedby={seatIds.description}
            className="w-28"
            dir="ltr"
            inputMode="numeric"
            onChange={(event) => setSeatLimitInput(event.target.value)}
            placeholder={t(
              "settings.organization.sso.active.seatLimitPlaceholder",
            )}
            value={seatLimitInput}
          />
          {changed && (
            <Button
              className="ms-auto"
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
          )}
        </Form>
      </SettingsRow>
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
              <ListItemStatus
                tone={
                  pending.reason === "seat_limit_reached"
                    ? "warning"
                    : "neutral"
                }
              >
                {pending.reason === "seat_limit_reached"
                  ? t("settings.organization.sso.active.pendingReasonSeatLimit")
                  : t("settings.organization.sso.active.pendingReasonApproval")}
              </ListItemStatus>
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

  const title = t("settings.organization.sso.active.scimTitle");
  const detail = t("settings.organization.sso.active.scimDescription");
  return (
    <SettingsSection>
      <SettingsRow
        title={
          <DottedDetail title={title} detail={detail}>
            {title}
          </DottedDetail>
        }
      >
        {open ? (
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
            aria-label={t("settings.organization.sso.active.scimSetupLabel")}
            onClick={() => setOpen(true)}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("settings.organization.sso.active.scimSetUp")}
          </Button>
        )}
      </SettingsRow>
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
  const domainsTitle = t("settings.organization.sso.domains.title");
  const domainsDetail = t("settings.organization.sso.domains.description");
  return (
    <>
      <SsoConnections
        onChanged={onChanged}
        providers={settings.providers}
        providersTruncated={truncated.has("providers")}
        requirement={settings.requirement}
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
      <SettingsSection
        title={
          <DottedDetail title={domainsTitle} detail={domainsDetail}>
            {domainsTitle}
          </DottedDetail>
        }
      >
        <SettingsPanel inset="flush">
          <SsoDomains
            domains={settings.domains}
            domainsTruncated={truncated.has("domains")}
            onChanged={onChanged}
          />
        </SettingsPanel>
      </SettingsSection>
    </>
  );
};

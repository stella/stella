import { useId, useState } from "react";
import type { ChangeEvent } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { BUSINESS_REGISTRY_CONFIGURATION } from "@stll/api-contract";
import type { BusinessRegistryCredentialSlug } from "@stll/api-contract";
import { BUSINESS_REGISTRY_CREDENTIAL_MAX_LENGTH } from "@stll/api-contract/domain-schemas";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { stellaToast } from "@stll/ui/toast";

import { companySpecificationRegistryKey } from "@/components/company-specification.logic";
import { SecretInput } from "@/components/secret-input";
import { businessRegistryKeys } from "@/components/templates/registry-queries";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { resourceMutation } from "@/lib/workspace-realtime";

type RegistryCredentialSetupProps = {
  registry: BusinessRegistryCredentialSlug;
  source: "public" | "deployment" | "organization" | null;
};

type RegistrySaveDisabledReasonOptions = {
  isSaving: boolean;
  isRemoving: boolean;
  t: (
    key: "common.saving" | "common.removing" | "search.enterRegistryCredential",
  ) => string;
};

const registrySaveDisabledReason = ({
  isSaving,
  isRemoving,
  t,
}: RegistrySaveDisabledReasonOptions) => {
  if (isSaving) {
    return t("common.saving");
  }
  if (isRemoving) {
    return t("common.removing");
  }
  return t("search.enterRegistryCredential");
};

export const RegistryCredentialSetup = ({
  registry,
  source,
}: RegistryCredentialSetupProps) => {
  const t = useTranslations();
  const inputId = useId();
  const hintId = useId();
  const { activeOrganizationId } = useAuthenticatedUser();
  const canConfigure = usePermissions({ organizationSettings: ["update"] });
  const queryClient = useQueryClient();
  const [credential, setCredential] = useState("");
  const trimmedCredential = credential.trim();
  const configuration = BUSINESS_REGISTRY_CONFIGURATION[registry];
  // Answers from the registry itself, asked again with what is stored now. The
  // declared write refreshes which registries are set up.
  const refreshLookups = () =>
    detached(
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: businessRegistryKeys.scoped(activeOrganizationId),
        }),
        queryClient.invalidateQueries({
          queryKey: companySpecificationRegistryKey({
            activeOrganizationId,
            registry,
          }),
        }),
      ]),
      "registry-credential.refresh-lookups",
    );
  const refreshWhenUnconfirmed = (error: Error) => {
    if (isUnconfirmedWriteError(error)) {
      refreshLookups();
    }
  };
  const reportFailure = (error: Error) => {
    refreshWhenUnconfirmed(error);
    notifyUserError(error, t("common.somethingWentWrong"));
  };
  const saveCredential = resourceMutation({
    mutation: "saveBusinessRegistryCredential",
    queryClient,
    scope: { type: "organization" },
    // The secret never enters the mutation variables/cache or a query key.
    mutationFn: async () =>
      unwrapApiResponse(
        await api["organization-settings"][
          "business-registry-credentials"
        ].post({
          registry,
          credential: trimmedCredential,
        }),
      ),
  });
  const saveOrder = {
    id: `registry-credential:${activeOrganizationId}:${registry}`,
  };
  const save = useMutation({
    scope: saveOrder,
    mutationFn: saveCredential,
    onSuccess: () => {
      stellaToast.success(t("search.registryCredentialSaved"));
      setCredential("");
      refreshLookups();
    },
    onError: reportFailure,
    onSettled: () => {
      save.reset();
    },
    gcTime: 0,
  });
  const removeCredential = resourceMutation({
    mutation: "removeBusinessRegistryCredential",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async () =>
      unwrapApiResponse(
        await api["organization-settings"][
          "business-registry-credentials"
        ].delete(
          {},
          {
            query: { registry },
          },
        ),
      ),
  });
  const remove = useMutation({
    scope: saveOrder,
    mutationFn: removeCredential,
    onSuccess: () => {
      setCredential("");
      refreshLookups();
    },
    onError: refreshWhenUnconfirmed,
  });

  if (!canConfigure) {
    return (
      <p className="text-muted-foreground px-3 py-2 text-sm">
        {t("search.registryCredentialAskAdmin")}
      </p>
    );
  }

  const pending = save.isPending || remove.isPending;
  // Let a paste reach validation intact. A truncated credential can look valid.
  const lengthError =
    trimmedCredential.length > BUSINESS_REGISTRY_CREDENTIAL_MAX_LENGTH
      ? t("errors.apiCodes.validationTooLong", {
          limit: BUSINESS_REGISTRY_CREDENTIAL_MAX_LENGTH,
        })
      : undefined;
  const inputProps = {
    id: inputId,
    "aria-describedby": hintId,
    "aria-invalid": lengthError !== undefined,
    value: credential,
    onChange: (event: ChangeEvent<HTMLInputElement>) =>
      setCredential(event.target.value),
    autoComplete: "off",
    spellCheck: false,
    disabled: pending,
    className: "min-h-11",
  };

  return (
    <div className="space-y-3 px-3 py-2">
      <div className="space-y-1.5">
        <Label htmlFor={inputId}>
          {t(
            configuration === "api-key"
              ? "catalogue.setup.apiKey"
              : "search.registryCredentialUserAgent",
          )}
        </Label>
        {configuration === "api-key" ? (
          <SecretInput {...inputProps} />
        ) : (
          <Input {...inputProps} />
        )}
        <p className="text-muted-foreground text-xs" id={hintId}>
          {lengthError ??
            t(
              configuration === "user-agent"
                ? "search.registryCredentialUserAgentHint"
                : "search.registryCredentialSharedHint",
            )}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-11"
          disabled={
            pending || trimmedCredential === "" || lengthError !== undefined
          }
          disabledReason={
            lengthError ??
            registrySaveDisabledReason({
              isSaving: save.isPending,
              isRemoving: remove.isPending,
              t,
            })
          }
          loading={save.isPending}
          onClick={() => save.mutate()}
        >
          {t("common.save")}
        </Button>
        {source === "organization" ? (
          <DestructiveConfirm
            cancelLabel={t("common.cancel")}
            confirmLabel={t("search.registryCredentialRemove")}
            description={t("search.registryCredentialRemoveConsequence")}
            describeFailure={(error) =>
              describeUserError(error, t("common.somethingWentWrong"))
            }
            onConfirm={async () => {
              await remove.mutateAsync();
              return "done";
            }}
            title={t("search.registryCredentialRemoveTitle")}
            trigger={
              <Button
                className="min-h-11"
                variant="ghost"
                disabled={pending}
                disabledReason={
                  remove.isPending ? t("common.removing") : t("common.saving")
                }
                loading={remove.isPending}
              >
                {t("common.remove")}
              </Button>
            }
          />
        ) : null}
      </div>
    </div>
  );
};

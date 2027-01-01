import { useForm, useSelector } from "@tanstack/react-form";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  DestructiveConfirm,
  type DestructiveConfirmOutcome,
} from "@stll/ui/destructive-confirm-dialog";
import { Field, FieldError } from "@stll/ui/field";
import { openFilePicker } from "@stll/ui/file-picker";
import { Form } from "@stll/ui/form";
import { Trash2Icon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { stellaToast } from "@stll/ui/toast";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { UserIdentityAvatar } from "@/components/user-avatar";
import { usePermissions } from "@/hooks/use-permissions";
import { useAnalytics } from "@/lib/analytics/provider";
import { authClient } from "@/lib/auth-client";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { toAuthClientError } from "@/lib/errors/auth";
import { readQueryResult } from "@/lib/errors/query-result";
import {
  describeUserError,
  notifyUserError,
  notifyUserProblem,
} from "@/lib/errors/user-toast";
import {
  ORGANIZATION_LOGO_ACCEPT,
  toOrganizationLogo,
} from "@/lib/organization/logo";
import { organizationOptions } from "@/lib/organization/queries";
import { getOrganizationSchema } from "@/lib/organization/utils";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  ORGANIZATION_LOGO_CLASS,
  ORGANIZATION_NAME_LABEL_ID,
  OrganizationLogoRow,
  OrganizationNameRow,
} from "@/routes/_protected.settings/organization/-components/organization/profile-card.pending";

const getNameOnlySchema = () => v.pick(getOrganizationSchema(), ["name"]);

/** A write names its organization so a switch mid-upload cannot redirect it. */
type OrganizationProfileUpdate = {
  organizationId: string;
  fields: { name: string } | { logo: string | null };
};

export const OrganizationProfileCard = () => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  const { data } = useSuspenseQuery(organizationOptions(activeOrganizationId));
  const canChange = usePermissions({ organization: ["update"] });
  const updateFailed = t("errors.actionFailed");

  // Renames and logo changes are one organization write, so both refresh
  // every organization reader through the same resource contract.
  const updateMutation = useMutation({
    mutationFn: resourceMutation({
      mutation: "updateOrganization",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async ({
        organizationId,
        fields,
      }: OrganizationProfileUpdate) => {
        const result = await authClient.organization.update({
          organizationId,
          data: fields,
        });
        readQueryResult(
          result.error
            ? Result.err(toAuthClientError(result.error))
            : Result.ok(),
        );
      },
    }),
    onSuccess: () => {
      stellaToast.add({
        title: t("success.organizationUpdated"),
        type: "success",
      });
    },
    onError: (error, { fields }: OrganizationProfileUpdate) => {
      analytics.captureError(error, {
        fingerprintKey: "OrganizationProfileCard.update:failure",
        scope: {
          type: "handler",
          handlerId: "OrganizationProfileCard.update:failure",
        },
      });
      // The confirmation stays open and says why a removal failed.
      if ("logo" in fields && fields.logo === null) {
        return;
      }
      notifyUserError(error, updateFailed);
    },
  });

  const uploadLogo = async (file: File) => {
    // Pin the organization the file was picked for before the resize awaits.
    const organizationId = data.id;
    const logo = await toOrganizationLogo(file);
    if (logo) {
      updateMutation.mutate({ organizationId, fields: { logo } });
    } else {
      notifyUserProblem("expected", t("settings.organization.logoInvalid"));
    }
  };

  const removeLogo = async (): Promise<DestructiveConfirmOutcome> => {
    await updateMutation.mutateAsync({
      organizationId: data.id,
      fields: { logo: null },
    });
    return "done";
  };

  const form = useForm(
    schemaFormOptions({
      schema: getNameOnlySchema(),
      defaultValues: {
        name: data.name,
      },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        if (!canChange) {
          return;
        }
        const renamed = await Result.tryPromise(
          async () =>
            await updateMutation.mutateAsync({
              organizationId: data.id,
              fields: { name: value.name },
            }),
        );
        if (Result.isOk(renamed)) {
          form.reset({ name: value.name });
        }
      },
    }),
  );

  const formErrors = useSelector(form.store, (s) => toFormErrors(s.fieldMeta));
  const submission = useBlockingSubmission({
    onSubmit: async () => await form.handleSubmit(),
    // Enter on an unchanged name has nothing to save.
    validate: () => form.state.isDirty,
  });

  return (
    <>
      <OrganizationLogoRow
        actions={
          canChange ? (
            <>
              {data.logo ? (
                <DestructiveConfirm
                  cancelLabel={t("common.cancel")}
                  confirmLabel={t("billing.sellerProfiles.removeLogo")}
                  describeFailure={(error) =>
                    describeUserError(error, updateFailed)
                  }
                  description={t(
                    "billing.sellerProfiles.removeLogoConsequence",
                  )}
                  onConfirm={removeLogo}
                  title={t("settings.organization.removeLogoTitle")}
                  trigger={
                    <Button
                      aria-label={t("billing.sellerProfiles.removeLogo")}
                      disabled={updateMutation.isPending}
                      disabledReason={t("common.saving")}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <Trash2Icon />
                    </Button>
                  }
                />
              ) : null}
              <Button
                loading={updateMutation.isPending}
                onClick={() => {
                  openFilePicker({
                    accept: ORGANIZATION_LOGO_ACCEPT,
                    onPick: ([file]) => {
                      detached(uploadLogo(file), "profile-card.upload-logo");
                    },
                  });
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("settings.organization.uploadLogo")}
              </Button>
            </>
          ) : null
        }
        logo={
          <UserIdentityAvatar
            className={ORGANIZATION_LOGO_CLASS}
            image={data.logo}
            name={data.name}
          />
        }
      />
      <OrganizationNameRow>
        <Form
          density="compact"
          errors={formErrors}
          onSubmit={submission.submit}
        >
          {/* The saved name replaces what the field holds, so nothing can be
              typed until then. */}
          <BlockingFields pending={submission.pending}>
            <form.Field name="name">
              {(field) => (
                <Field name={field.name}>
                  <Input
                    aria-labelledby={ORGANIZATION_NAME_LABEL_ID}
                    disabled={!canChange}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    placeholder={t("auth.organizationNamePlaceholder")}
                    required
                    value={field.state.value}
                  />
                  <FieldError />
                </Field>
              )}
            </form.Field>
            <form.Subscribe
              selector={(s) => ({
                isSubmitting: s.isSubmitting,
                isDirty: s.isDirty,
                canSubmit: s.canSubmit,
              })}
            >
              {({ isSubmitting, isDirty, canSubmit }) =>
                isDirty && (
                  <DecisionBar
                    cancel={
                      <Button
                        disabled={isSubmitting}
                        disabledReason={t("common.saving")}
                        onClick={() => form.reset()}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        {t("common.cancel")}
                      </Button>
                    }
                    main={
                      <Button
                        disabled={!canSubmit}
                        disabledReason={
                          isSubmitting
                            ? t("common.saving")
                            : t("templates.validationErrors")
                        }
                        loading={isSubmitting}
                        size="sm"
                        type="submit"
                      >
                        {t("common.saveChanges")}
                      </Button>
                    }
                  />
                )
              }
            </form.Subscribe>
          </BlockingFields>
        </Form>
      </OrganizationNameRow>
    </>
  );
};

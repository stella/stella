import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";
import { useStore } from "zustand";

import {
  ORGANIZATION_EVALUATION_LIMIT,
  ORGANIZATION_NAME_MAX_LENGTH,
  organizationCreateOutputSchema,
} from "@stll/api-contract/organization-create";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Field, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";

import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import { settleBeforeSessionChange } from "@/hooks/settle-open-work";
import { useInvalidateSession } from "@/hooks/use-invalidate-session";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { changeActiveOrganization } from "@/lib/account/session-change";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useCapabilityMutation } from "@/lib/capabilities/use-capability-mutation";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import { transformUnknownError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import {
  getOrganizationCreationOwner,
  organizationCreationView,
} from "@/lib/organization/creation-state";
import { toSafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";

export const CreateOrganizationDialog = ({
  open,
  onOpenChange,
  userId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: string;
}) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const owner = getOrganizationCreationOwner(queryClient, toSafeId(userId));
  const state = useStore(owner.state);
  const view = organizationCreationView(state);
  const analytics = useAnalytics();
  const invalidateSession = useInvalidateSession();
  const singleFlight = useSingleFlight();
  const create = useCapabilityMutation({
    capability: "organizations.create",
    retry: false,
    target: { type: "user", id: toSafeId(userId) },
    mutationFn: async (
      intent: NonNullable<ReturnType<typeof owner.begin>>,
      request,
    ) => {
      const response = api.organizations.post(
        { name: intent.name.trim() },
        {
          ...request,
          headers: {
            "Idempotency-Key": intent.idempotencyKey,
            ...request.headers,
          },
        },
      );
      const result = await Result.tryPromise({
        try: async () =>
          v.parse(
            organizationCreateOutputSchema,
            unwrapApiResponse(await response),
          ),
        catch: transformUnknownError,
      });
      if (result.isErr()) {
        owner.failed(intent, result.error);
        analytics.captureError(result.error, {
          fingerprintKey: "CreateOrganizationDialog:create",
          scope: {
            type: "handler",
            handlerId: "CreateOrganizationDialog:create",
          },
        });
        return readQueryResult(result);
      }
      // Creation never changes the active organization. Even an offscreen
      // completion waits in the account owner for an explicit switch.
      owner.created(intent, result.value);
      return result.value;
    },
  });
  const switchOrganization = useMutation({
    retry: false,
    mutationFn: async (
      organization: NonNullable<ReturnType<typeof owner.beginSwitch>>,
    ) => {
      const location = router.state.location.href;
      const outcome = await settleBeforeSessionChange(async (left) => {
        const selected = await Result.tryPromise({
          try: async () =>
            await changeActiveOrganization(left, organization.organizationId),
          catch: transformUnknownError,
        });
        return await selected.andThenAsync(async ({ error }) => {
          if (error) {
            return Result.err(toAuthClientError(error));
          }
          return await Result.tryPromise({
            try: async () => {
              await invalidateSession.mutateAsync();
              const navigateHome = router.state.location.href === location;
              if (navigateHome) {
                await navigate({ to: "/", replace: true });
              }
              return navigateHome;
            },
            catch: transformUnknownError,
          });
        });
      });
      if (outcome.type === "stayed") {
        owner.switchCancelled();
        return false;
      }
      const { result } = outcome;
      if (result.isErr()) {
        owner.switchFailed();
        analytics.captureError(result.error, {
          fingerprintKey: "CreateOrganizationDialog:switch",
          scope: {
            type: "handler",
            handlerId: "CreateOrganizationDialog:switch",
          },
        });
        return readQueryResult(result);
      }
      owner.switched();
      if (result.value) {
        onOpenChange(false);
      }
      return result.value;
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen && owner.state.getState().status === "confirm_restart") {
          owner.cancelRestart();
          details.cancel();
          return;
        }
        if (
          !nextOpen &&
          organizationCreationView(owner.state.getState()).pending
        ) {
          details.cancel();
          return;
        }
        // The host unmounts on close, before a deferred onDiscard can run.
        if (!nextOpen) {
          owner.setName("");
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogPopup
        size="sm"
        showCloseButton={!view.pending && state.status !== "confirm_restart"}
      >
        <DialogFormState dirty={view.editable && view.name.trim().length > 0} />
        {state.status === "confirm_restart" ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("organization.startOverTitle")}</DialogTitle>
              <DialogDescription>
                {t("organization.startOverDescription")}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => owner.cancelRestart()}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => owner.confirmRestart()}
              >
                {t("organization.startOver")}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("organization.newOrganization")}</DialogTitle>
              <DialogDescription>
                {t("organization.newOrganizationDescription")}
              </DialogDescription>
            </DialogHeader>
            <Form
              onSubmit={(event) => {
                event.preventDefault();
                detached(
                  singleFlight.runSettled((onSettled) => {
                    if (view.organization !== null) {
                      const organization = owner.beginSwitch();
                      if (organization === null) {
                        onSettled();
                        return;
                      }
                      switchOrganization.mutate(organization, { onSettled });
                      return;
                    }
                    const intent = owner.begin(createUuid);
                    if (intent === null) {
                      onSettled();
                      return;
                    }
                    create.mutate(intent, { onSettled });
                  }),
                  "create-organization-dialog.submit",
                );
              }}
            >
              <DialogPanel className="space-y-4">
                <Field name="organizationName">
                  <FieldLabel htmlFor="new-organization-name">
                    {t("common.organizationName")}
                  </FieldLabel>
                  <Input
                    autoFocus
                    id="new-organization-name"
                    maxLength={ORGANIZATION_NAME_MAX_LENGTH}
                    value={view.name}
                    onChange={(event) => owner.setName(event.target.value)}
                    disabled={!view.editable}
                  />
                </Field>
                {view.organization !== null && (
                  <p className="text-muted-foreground text-sm" role="status">
                    {t.rich("organization.createdSwitchPrompt", {
                      bdi: (chunks) => <BidiText>{chunks}</BidiText>,
                      name: view.organization.name,
                    })}
                  </p>
                )}
                {view.message !== null && (
                  <RecoverableErrorStatus
                    className="text-destructive text-sm"
                    message={t(view.message, {
                      maxLength: String(ORGANIZATION_NAME_MAX_LENGTH),
                      limit: String(ORGANIZATION_EVALUATION_LIMIT),
                    })}
                    actions={null}
                  />
                )}
              </DialogPanel>
              <DialogFooter>
                {view.canRestart && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => owner.requestRestart()}
                  >
                    {t("organization.startOver")}
                  </Button>
                )}
                <Button
                  variant="outline"
                  type="button"
                  disabled={view.pending}
                  disabledReason={t("common.creating")}
                  onClick={() => {
                    if (
                      !organizationCreationView(owner.state.getState()).pending
                    ) {
                      onOpenChange(false);
                    }
                  }}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="submit"
                  loading={view.pending}
                  disabled={view.pending || !view.name.trim()}
                  disabledReason={
                    view.pending
                      ? t("common.creating")
                      : t("validation.organizationNameRequired")
                  }
                >
                  {view.organization === null
                    ? t("auth.createOrganizationButton")
                    : t("organization.switchOrganization")}
                </Button>
              </DialogFooter>
            </Form>
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
};

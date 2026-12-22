import { useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef, toResourceName } from "@stll/api-contract";
import { BILLING_CODE_MAX_LENGTH } from "@stll/api-contract/billing";
import type { BillingCodeScope } from "@stll/api-contract/billing";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { Dialog, DialogPopup } from "@stll/ui/dialog";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { PlusIcon, TrashIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Tabs, TabsList, TabsTab } from "@stll/ui/tabs";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  BlockingFields,
  BlockingSubmissionGroup,
  useBlockingSubmission,
} from "@/components/blocking-form";
import Tooltip from "@/components/tooltip";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import type { CapabilityRequest } from "@/lib/capabilities/capability-request";
import { useScreenAction } from "@/lib/capabilities/screen-actions";
import { useCapabilityMutation } from "@/lib/capabilities/use-capability-mutation";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import { toSafeId } from "@/lib/safe-id";
import {
  requiredTrimmedStringSchema,
  schemaFormOptions,
  toFormErrors,
} from "@/lib/schema";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { billingCodesManagementOptions } from "@/lib/workspaces/queries/billing-codes";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import type { BillingCodeListOwner } from "@/lib/workspaces/queries/rate-owner";

type CodeType = "task" | "activity";

type CreateCodeVars = {
  type: CodeType;
  code: string;
  label: string;
  active?: boolean;
  sortOrder?: number;
};

type UpdateCodeVars = { id: string } & NonEmptyPatch<{
  code: string;
  label: string;
  active: boolean;
  sortOrder: number;
}>;

/** A matter's own write names the matter whose readers it refreshes. */
type InMatter<TValues> = TValues & { workspaceId: string };

/** The owner's own writes; the panel renders the same list for both owners. */
type CodeWrites = {
  create: (values: CreateCodeVars) => Promise<unknown>;
  update: (values: UpdateCodeVars) => void;
  remove: (id: string) => void;
};

const CODE_DIALOG_HEADINGS = {
  matter: "billing.codes.manageCodes",
  organization: "billing.codes.teamCodes",
} as const satisfies Record<BillingCodeScope, TranslationKey>;

type BillingCodesDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A matter edits its own codes and shows the team's read-only. */
  owner: BillingCodeListOwner;
};

export const BillingCodesDialog = ({
  open,
  onOpenChange,
  owner,
}: BillingCodesDialogProps) => {
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return (
        <MatterBillingCodesDialog
          key={owner.workspaceId}
          onOpenChange={onOpenChange}
          open={open}
          workspaceId={owner.workspaceId}
        />
      );
    case RATE_OWNER_SCOPE.ORGANIZATION:
      return (
        <TeamBillingCodesDialog
          key={owner.organizationId}
          onOpenChange={onOpenChange}
          open={open}
          organizationId={owner.organizationId}
        />
      );
    default:
      owner satisfies never;
      return panic("Unknown billing code owner scope");
  }
};

const MatterBillingCodesDialog = ({
  open,
  onOpenChange,
  workspaceId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const matter = resourceRef({
    type: RESOURCE_TYPE.WORKSPACE,
    id: toSafeId<"workspace">(workspaceId),
  });
  const endpoint = api["billing-codes"]({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });

  const saveNewCode = resourceMutation({
    mutation: "createBillingCode",
    queryClient,
    mutationFn: async (
      { workspaceId: _workspaceId, ...body }: InMatter<CreateCodeVars>,
      replay: IdempotentRequest,
    ) =>
      await invokeCapability("billing-codes.create", async (request) =>
        unwrapApiResponse(
          await endpoint.put(body, {
            ...request,
            headers: {
              "Idempotency-Key": replay.headers["Idempotency-Key"],
              ...request.headers,
            },
          }),
        ),
      ),
  });
  useScreenAction({
    capability: "billing-codes.create",
    resource: toResourceName(matter),
  });
  const createCode = useIdempotentMutation({
    mutationFn: saveNewCode,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "BillingCodesDialog:failure",
        scope: { type: "handler", handlerId: "BillingCodesDialog:failure" },
      });
    },
  });
  // Quick changes to one code are sent in the order they were made.
  const editScope = { id: `billing-codes:${workspaceId}` };
  const removeCode = resourceMutation({
    mutation: "deleteBillingCode",
    queryClient,
    mutationFn: async (
      { id }: InMatter<{ id: string }>,
      request: CapabilityRequest,
    ) =>
      unwrapApiResponse(
        await endpoint.delete({ id: toSafeId<"billingCode">(id) }, request),
      ),
  });
  const deleteCode = useCapabilityMutation({
    capability: "billing-codes.delete",
    target: matter,
    scope: editScope,
    mutationFn: removeCode,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "BillingCodesDialog:failure-2",
        scope: { type: "handler", handlerId: "BillingCodesDialog:failure-2" },
      });
    },
  });
  const saveCode = resourceMutation({
    mutation: "updateBillingCode",
    queryClient,
    mutationFn: async (
      { values }: InMatter<{ values: UpdateCodeVars }>,
      request: CapabilityRequest,
    ) =>
      unwrapApiResponse(
        await endpoint.patch(
          { ...values, id: toSafeId<"billingCode">(values.id) },
          request,
        ),
      ),
  });
  const updateCode = useCapabilityMutation({
    capability: "billing-codes.update",
    target: matter,
    scope: editScope,
    mutationFn: saveCode,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "BillingCodesDialog:failure-3",
        scope: { type: "handler", handlerId: "BillingCodesDialog:failure-3" },
      });
    },
  });

  const onError = (error: Error) => {
    notifyUserError(error, t("common.somethingWentWrong"));
  };
  return (
    <BillingCodesPanel
      onOpenChange={onOpenChange}
      open={open}
      owner={{ scope: RATE_OWNER_SCOPE.MATTER, workspaceId }}
      writes={{
        create: async (values) =>
          await createCode.mutateAsync({ ...values, workspaceId }),
        update: (values) =>
          updateCode.mutate({ values, workspaceId }, { onError }),
        remove: (id) => deleteCode.mutate({ id, workspaceId }, { onError }),
      }}
    />
  );
};

const TeamBillingCodesDialog = ({
  open,
  onOpenChange,
  organizationId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string;
}) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const endpoint = api["firm-billing-codes"];
  const captureError = (error: Error) => {
    analytics.captureError(error, {
      fingerprintKey: "TeamBillingCodesDialog:failure",
      scope: { type: "handler", handlerId: "TeamBillingCodesDialog:failure" },
    });
  };

  const createCode = useIdempotentMutation({
    mutationFn: resourceMutation({
      mutation: "createTeamBillingCode",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (body: CreateCodeVars, replay: IdempotentRequest) =>
        await invokeCapability("billing-codes.firm.create", async (request) =>
          unwrapApiResponse(
            await endpoint.put(body, {
              ...request,
              headers: {
                "Idempotency-Key": replay.headers["Idempotency-Key"],
                ...request.headers,
              },
            }),
          ),
        ),
    }),
    onError: captureError,
  });
  const deleteCode = useResourceMutation({
    resource: {
      mutation: "deleteTeamBillingCode",
      scope: { type: "organization" },
    },
    mutationFn: async (id: string) =>
      await invokeCapability("billing-codes.firm.delete", async (request) =>
        unwrapApiResponse(
          await endpoint.delete({ id: toSafeId<"billingCode">(id) }, request),
        ),
      ),
    onError: captureError,
  });
  const updateCode = useResourceMutation({
    resource: {
      mutation: "updateTeamBillingCode",
      scope: { type: "organization" },
    },
    mutationFn: async (body: UpdateCodeVars) =>
      await invokeCapability("billing-codes.firm.update", async (request) =>
        unwrapApiResponse(
          await endpoint.patch(
            { ...body, id: toSafeId<"billingCode">(body.id) },
            request,
          ),
        ),
      ),
    onError: captureError,
  });

  const onError = (error: Error) => {
    notifyUserError(error, t("common.somethingWentWrong"));
  };
  return (
    <BillingCodesPanel
      onOpenChange={onOpenChange}
      open={open}
      owner={{ scope: RATE_OWNER_SCOPE.ORGANIZATION, organizationId }}
      writes={{
        create: async (values) => await createCode.mutateAsync(values),
        update: (values) => updateCode.mutate(values, { onError }),
        remove: (id) => deleteCode.mutate(id, { onError }),
      }}
    />
  );
};

const BillingCodesPanel = ({
  open,
  onOpenChange,
  owner,
  writes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  owner: BillingCodeListOwner;
  writes: CodeWrites;
}) => {
  const t = useTranslations();
  const commonT = useTranslations("common");
  const [activeTab, setActiveTab] = useState<CodeType>("task");
  const [showForm, setShowForm] = useState(false);

  const { data: codes } = useSuspenseQuery(
    billingCodesManagementOptions(owner, activeTab),
  );

  const submitCode: Parameters<typeof CreateCodeForm>[0]["onSubmit"] = async (
    values,
  ) => {
    const created = await Result.tryPromise(
      async () => await writes.create({ type: activeTab, ...values }),
    );
    if (created.isErr()) {
      notifyUserError(created.error.cause, t("common.somethingWentWrong"));
      return;
    }
    setShowForm(false);
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup className="max-w-lg">
        <BlockingSubmissionGroup>
          <div className="flex flex-col gap-4 p-4">
            <div className="flex items-center justify-between pe-6">
              <h3 className="text-sm font-medium">
                {t(CODE_DIALOG_HEADINGS[owner.scope])}
              </h3>
            </div>

            <Tabs
              onValueChange={(value: typeof activeTab) => {
                setActiveTab(value);
                setShowForm(false);
              }}
              value={activeTab}
            >
              <TabsList>
                <TabsTab value="task">{t("billing.codes.task")}</TabsTab>
                <TabsTab value="activity">
                  {t("billing.codes.activity")}
                </TabsTab>
              </TabsList>
            </Tabs>

            <Button
              className="self-end"
              onClick={() => setShowForm(!showForm)}
              size="sm"
              variant="outline"
            >
              <PlusIcon className="size-4" />
              {t("billing.codes.createCode")}
            </Button>

            {showForm && (
              <CreateCodeForm
                onCancel={() => setShowForm(false)}
                onSubmit={submitCode}
              />
            )}

            {codes.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {codes.map((code) => (
                  <div
                    className="group flex items-center gap-3 rounded-md border px-3 py-2"
                    key={code.id}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="text-muted-foreground shrink-0 font-mono text-xs">
                        {code.code}
                      </span>
                      <TruncatedText className="text-sm">
                        {code.label}
                      </TruncatedText>
                      {!code.active && (
                        <span className="bg-muted text-muted-foreground text-3xs shrink-0 rounded-sm px-1.5 py-0.5">
                          {t("billing.codes.inactive")}
                        </span>
                      )}
                      {code.scope !== owner.scope && (
                        <Tooltip
                          content={t("billing.codes.teamCodeHint")}
                          render={<span />}
                        >
                          <span className="bg-muted text-muted-foreground text-3xs shrink-0 rounded-sm px-1.5 py-0.5">
                            {t("workspaces.team")}
                          </span>
                        </Tooltip>
                      )}
                    </div>
                    {/* A matter shows the team's codes but changes only its own. */}
                    {code.scope === owner.scope && (
                      <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
                        <Tooltip
                          content={
                            code.active
                              ? t("billing.codes.inactive")
                              : commonT("active")
                          }
                          render={<span className="flex" />}
                        >
                          {/* The label forwards a press anywhere in the square
                            to its checkbox, as the button around it did. */}
                          <Label className="size-7 cursor-pointer justify-center">
                            <Checkbox
                              aria-label={commonT("active")}
                              checked={code.active}
                              onCheckedChange={(active) =>
                                writes.update({ id: code.id, active })
                              }
                            />
                          </Label>
                        </Tooltip>
                        <Button
                          aria-label={t("common.delete")}
                          className="size-7"
                          onClick={() => writes.remove(code.id)}
                          size="icon"
                          variant="destructive-ghost"
                        >
                          <TrashIcon className="size-3.5" />
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              !showForm && (
                <div className="text-muted-foreground py-6 text-center text-sm">
                  {t("billing.codes.noCodesYet")}
                </div>
              )
            )}
          </div>
        </BlockingSubmissionGroup>
      </DialogPopup>
    </Dialog>
  );
};

const CreateCodeForm = ({
  onSubmit,
  onCancel,
}: {
  onSubmit: (values: { code: string; label: string }) => Promise<void>;
  onCancel: () => void;
}) => {
  const t = useTranslations();
  const schema = v.strictObject({
    code: requiredTrimmedStringSchema(t("common.required")),
    label: requiredTrimmedStringSchema(t("common.required")),
  });

  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: { code: "", label: "" },
      onSubmit: async ({ value }) => {
        await onSubmit(value);
      },
    }),
  );
  const submission = useBlockingSubmission({
    onSubmit: async () => await form.handleSubmit(),
  });
  const { formErrors, dirty } = useSelector(form.store, (state) => ({
    formErrors: toFormErrors(state.fieldMeta),
    dirty: !state.isDefaultValue,
  }));

  return (
    <div className="rounded-md border p-3">
      <Form
        dirty={dirty}
        onDiscard={() => form.reset()}
        density="snug"
        errors={formErrors}
        aria-busy={submission.pending}
        onSubmit={submission.submit}
      >
        <BlockingFields pending={submission.pending}>
          <div className="flex gap-3">
            <form.Field name="code">
              {(field) => (
                <Field className="w-24" name={field.name}>
                  <FieldLabel>{t("billing.codes.codeLabel")}</FieldLabel>
                  <Input
                    autoFocus
                    maxLength={BILLING_CODE_MAX_LENGTH}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.currentTarget.value)}
                    placeholder={t("billing.codes.codePlaceholder")}
                    value={field.state.value}
                  />
                  <FieldError />
                </Field>
              )}
            </form.Field>
            <div className="flex-1">
              <form.Field name="label">
                {(field) => (
                  <Field name={field.name}>
                    <FieldLabel>{t("billing.codes.codeLabelField")}</FieldLabel>
                    <Input
                      maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                      onBlur={field.handleBlur}
                      onChange={(e) =>
                        field.handleChange(e.currentTarget.value)
                      }
                      placeholder={t("billing.codes.labelPlaceholder")}
                      value={field.state.value}
                    />
                    <FieldError />
                  </Field>
                )}
              </form.Field>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button
              onClick={onCancel}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("common.cancel")}
            </Button>
            <Button loading={submission.pending} size="sm" type="submit">
              {t("common.save")}
            </Button>
          </div>
        </BlockingFields>
      </Form>
    </div>
  );
};

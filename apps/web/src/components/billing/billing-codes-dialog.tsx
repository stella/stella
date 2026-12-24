import { useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef, toResourceName } from "@stll/api-contract";
import { BILLING_CODE_MAX_LENGTH } from "@stll/api-contract/billing";
import type { BillingCodeScope } from "@stll/api-contract/billing";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { RATE_CARD_READ_PERMISSION } from "@stll/permissions";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { Dialog, DialogPopup, DialogTitle } from "@stll/ui/dialog";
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
import { usePermissionGrant } from "@/hooks/use-permission-grant";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { useScreenAction } from "@/lib/capabilities/screen-actions";
import {
  deletedOrGone,
  isUnconfirmedWriteError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { toSafeId } from "@/lib/safe-id";
import {
  requiredTrimmedStringSchema,
  schemaFormOptions,
  toFormErrors,
} from "@/lib/schema";
import { resourceMutation } from "@/lib/workspace-realtime";
import { billingCodesManagementOptions } from "@/lib/workspaces/queries/billing-codes";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import type {
  BillingCodeListOwner,
  BillingCodeSource,
} from "@/lib/workspaces/queries/rate-owner";

type CodeType = "task" | "activity";

type CreateCodeVars = {
  type: CodeType;
  code: string;
  label: string;
  active?: boolean;
  sortOrder?: number;
};

/** A matter's own write names the matter whose readers it refreshes. */
type InMatter<TValues> = TValues & { workspaceId: string };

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
  const resource = toResourceName(matter);
  useScreenAction({ capability: "billing-codes.create", resource });
  useScreenAction({ capability: "billing-codes.update", resource });
  useScreenAction({ capability: "billing-codes.delete", resource });
  const createCode = useIdempotentMutation({
    mutationFn: saveNewCode,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "BillingCodesDialog:failure",
        scope: { type: "handler", handlerId: "BillingCodesDialog:failure" },
      });
    },
  });
  return (
    <BillingCodesPanel
      onOpenChange={onOpenChange}
      open={open}
      owner={{ scope: RATE_OWNER_SCOPE.MATTER, workspaceId }}
      createCode={async (values) =>
        await createCode.mutateAsync({ ...values, workspaceId })
      }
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
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const access = usePermissionGrant(RATE_CARD_READ_PERMISSION);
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
  if (access.type !== "granted") {
    return null;
  }
  return (
    <BillingCodesPanel
      onOpenChange={onOpenChange}
      open={open}
      owner={{
        scope: RATE_OWNER_SCOPE.ORGANIZATION,
        organizationId,
        grant: access.grant,
      }}
      createCode={async (values) => await createCode.mutateAsync(values)}
    />
  );
};

const BillingCodesPanel = ({
  open,
  onOpenChange,
  owner,
  createCode,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  owner: BillingCodeSource;
  createCode: (values: CreateCodeVars) => Promise<unknown>;
}) => {
  const t = useTranslations();
  const [activeTab, setActiveTab] = useState<CodeType>("task");
  const [showForm, setShowForm] = useState(false);

  const { data: codes } = useSuspenseQuery(
    billingCodesManagementOptions(owner, activeTab),
  );

  const submitCode: Parameters<typeof CreateCodeForm>[0]["onSubmit"] = async (
    values,
  ) => {
    const created = await Result.tryPromise(
      async () => await createCode({ type: activeTab, ...values }),
    );
    if (created.isErr()) {
      notifyUserError(created.error.cause, t("common.somethingWentWrong"));
      return;
    }
    setShowForm(false);
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup
        aria-label={t(CODE_DIALOG_HEADINGS[owner.scope])}
        className="max-w-lg"
      >
        <BlockingSubmissionGroup>
          <div className="flex flex-col gap-4 p-4">
            <div className="flex items-center justify-between pe-6">
              <DialogTitle size="sm">
                {t(CODE_DIALOG_HEADINGS[owner.scope])}
              </DialogTitle>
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
                  <BillingCodeRow code={code} key={code.id} owner={owner} />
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

type BillingCode = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof billingCodesManagementOptions>["queryFn"]>
  >
>[number];

type CodeEdits = {
  /** What was last chosen, until the list shows it. */
  active: boolean;
  setActive: (active: boolean) => void;
  remove: () => Promise<DestructiveConfirmOutcome>;
};

type CodeEditsOptions = {
  code: BillingCode;
  owner: BillingCodeSource;
  handlerId: `${string}:${string}`;
  save: (active: boolean) => Promise<unknown>;
  drop: () => Promise<unknown>;
};

/** One code's own changes, sent in the order they were made. */
const useCodeEdits = ({
  code,
  owner,
  handlerId,
  save,
  drop,
}: CodeEditsOptions): CodeEdits => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const lifecycle = {
    scope: { id: `billing-code:${code.id}` },
    // Pending until the list is read back, so the row keeps what was chosen.
    // The write already started that read.
    onSettled: async (_saved: unknown, error: Error | null) => {
      if (error === null || isUnconfirmedWriteError(error)) {
        await queryClient.invalidateQueries(
          {
            queryKey: billingCodesManagementOptions(owner, code.type).queryKey,
          },
          { cancelRefetch: false },
        );
      }
    },
    onError: (error: Error) => {
      analytics.captureError(error, {
        fingerprintKey: handlerId,
        scope: { type: "handler", handlerId },
      });
    },
  };
  // The choice belongs to the code: a row mounted again during a save, after a
  // tab change or a closed dialog, still shows it.
  const mutationKey = ["billing-code-active", code.id];
  const chosen = useObservedMutationState({
    filters: { mutationKey, exact: true, status: "pending" },
    select: ({ variables }) => variables,
  }).at(-1);
  const update = useMutation({
    ...lifecycle,
    mutationKey,
    mutationFn: save,
    onError: (error) => {
      lifecycle.onError(error);
      notifyUserError(error, t("common.somethingWentWrong"));
    },
  });
  const remove = useMutation({ ...lifecycle, mutationFn: drop });
  return {
    active: typeof chosen === "boolean" ? chosen : code.active,
    setActive: (active) => update.mutate(active),
    remove: async () => {
      await remove.mutateAsync();
      return "done";
    },
  };
};

const BillingCodeRow = ({
  code,
  owner,
}: {
  code: BillingCode;
  owner: BillingCodeSource;
}) => {
  // A matter shows the team's codes but changes only its own.
  if (code.scope !== owner.scope) {
    return <BillingCodeRowView code={code} edits={null} />;
  }
  return owner.scope === RATE_OWNER_SCOPE.MATTER ? (
    <MatterBillingCodeRow code={code} owner={owner} />
  ) : (
    <TeamBillingCodeRow code={code} owner={owner} />
  );
};

const MatterBillingCodeRow = ({
  code,
  owner,
}: {
  code: BillingCode;
  owner: Extract<BillingCodeSource, { scope: "matter" }>;
}) => {
  const queryClient = useQueryClient();
  const { workspaceId } = owner;
  const endpoint = api["billing-codes"]({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });
  const id = toSafeId<"billingCode">(code.id);
  const saveCode = resourceMutation({
    mutation: "updateBillingCode",
    queryClient,
    mutationFn: async ({ active }: InMatter<{ active: boolean }>) =>
      await invokeCapability("billing-codes.update", async (request) =>
        unwrapApiResponse(await endpoint.patch({ id, active }, request)),
      ),
  });
  const removeCode = resourceMutation({
    mutation: "deleteBillingCode",
    queryClient,
    mutationFn: async (_matter: { workspaceId: string }) =>
      await deletedOrGone(
        "billing_code_not_found",
        async () =>
          await invokeCapability("billing-codes.delete", async (request) =>
            unwrapApiResponse(await endpoint.delete({ id }, request)),
          ),
      ),
  });
  const edits = useCodeEdits({
    code,
    owner,
    handlerId: "BillingCodesDialog:row",
    save: async (active) => await saveCode({ active, workspaceId }),
    drop: async () => await removeCode({ workspaceId }),
  });
  return <BillingCodeRowView code={code} edits={edits} />;
};

const TeamBillingCodeRow = ({
  code,
  owner,
}: {
  code: BillingCode;
  owner: Extract<BillingCodeSource, { scope: "organization" }>;
}) => {
  const queryClient = useQueryClient();
  const endpoint = api["firm-billing-codes"];
  const id = toSafeId<"billingCode">(code.id);
  const saveCode = resourceMutation({
    mutation: "updateTeamBillingCode",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (active: boolean) =>
      await invokeCapability("billing-codes.firm.update", async (request) =>
        unwrapApiResponse(await endpoint.patch({ id, active }, request)),
      ),
  });
  const removeCode = resourceMutation({
    mutation: "deleteTeamBillingCode",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async () =>
      await deletedOrGone(
        "billing_code_not_found",
        async () =>
          await invokeCapability("billing-codes.firm.delete", async (request) =>
            unwrapApiResponse(await endpoint.delete({ id }, request)),
          ),
      ),
  });
  const edits = useCodeEdits({
    code,
    owner,
    handlerId: "TeamBillingCodesDialog:row",
    save: saveCode,
    drop: async () => await removeCode(undefined),
  });
  return <BillingCodeRowView code={code} edits={edits} />;
};

const BillingCodeRowView = ({
  code,
  edits,
}: {
  code: BillingCode;
  /** Null for a team code shown in a matter. */
  edits: CodeEdits | null;
}) => {
  const t = useTranslations();
  const commonT = useTranslations("common");
  const active = edits === null ? code.active : edits.active;
  return (
    <div className="group flex items-center gap-3 rounded-md border px-3 py-2">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span className="text-muted-foreground shrink-0 font-mono text-xs">
          {code.code}
        </span>
        <TruncatedText className="text-sm">{code.label}</TruncatedText>
        {!active && (
          <span className="bg-muted text-muted-foreground text-3xs shrink-0 rounded-sm px-1.5 py-0.5">
            {t("billing.codes.inactive")}
          </span>
        )}
        {edits === null && (
          <Tooltip content={t("billing.codes.teamCodeHint")} render={<span />}>
            <span className="bg-muted text-muted-foreground text-3xs shrink-0 rounded-sm px-1.5 py-0.5">
              {t("workspaces.team")}
            </span>
          </Tooltip>
        )}
      </div>
      {edits !== null && (
        <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          <Tooltip
            content={active ? t("billing.codes.inactive") : commonT("active")}
            render={<span className="flex" />}
          >
            {/* The label forwards a press anywhere in the square
              to its checkbox, as the button around it did. */}
            <Label className="size-7 cursor-pointer justify-center">
              <Checkbox
                aria-label={commonT("active")}
                checked={active}
                onCheckedChange={edits.setActive}
              />
            </Label>
          </Tooltip>
          <DestructiveConfirm
            cancelLabel={t("common.cancel")}
            confirmLabel={t("billing.codes.deleteCode")}
            description={t("common.cannotBeUndone")}
            describeFailure={(error) =>
              describeUserError(error, t("common.somethingWentWrong"))
            }
            onConfirm={edits.remove}
            title={t("common.deleteNamedTitle", {
              name: `${code.code} ${code.label}`,
            })}
            trigger={
              <Button
                aria-label={t("billing.codes.deleteCode")}
                className="size-7"
                size="icon"
                variant="destructive-ghost"
              >
                <TrashIcon className="size-3.5" />
              </Button>
            }
          />
        </div>
      )}
    </div>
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

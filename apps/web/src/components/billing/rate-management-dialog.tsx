import { useId, useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import type { RateTableScope } from "@stll/api-contract/billing";
import {
  CURRENCY_CODE_LENGTH,
  currencyCodeSchema,
} from "@stll/api-contract/currency-code";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import {
  EMPTY_LOCALE_INPUT_TEXT,
  localeInputText,
  parseLocaleMinorUnits,
} from "@stll/money";
import { RATE_CARD_READ_PERMISSION } from "@stll/permissions";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { Dialog, DialogPopup, DialogTitle } from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useLatestCallback } from "@stll/ui/effects";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { ArrowLeftIcon, PlusIcon, StarIcon, TrashIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import {
  BlockingFields,
  BlockingSubmissionGroup,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { MEMBER_CHOICE, MemberCombobox } from "@/components/member-combobox";
import { OrganizationTodayGate } from "@/components/organization-today-gate";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { UserIdentity } from "@/components/user-avatar";
import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import {
  deletedOrGone,
  isUnconfirmedWriteError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import {
  describeUserError,
  fieldIssueOrToast,
  notifyUserError,
} from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { roleTranslationKeys } from "@/lib/organization/consts";
import type { RateCardReadGrant } from "@/lib/organization/permissions/permission-grant";
import { organizationOptions } from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";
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
import { workspaceOptions } from "@/lib/workspaces/queries";
import { billingCodesOptions } from "@/lib/workspaces/queries/billing-codes";
import {
  activityCodeOwnerFor,
  RATE_OWNER_SCOPE,
} from "@/lib/workspaces/queries/rate-owner";
import type {
  RateCardOwner,
  RateOwner,
} from "@/lib/workspaces/queries/rate-owner";
import {
  rateEntriesOptions,
  rateTablesOptions,
} from "@/lib/workspaces/queries/rates";

import { BillingArrangementEditor } from "./billing-arrangement-editor";
import { matterRateFallback } from "./matter-rate-fallback.logic";
import type { MatterRateFallback } from "./matter-rate-fallback.logic";

type RateTableLabels = {
  heading: TranslationKey;
  create: TranslationKey;
  delete: TranslationKey;
  empty: TranslationKey;
  firstIsDefault: TranslationKey;
  onlyDefaultApplies: TranslationKey;
};

const CARD_LABELS = {
  heading: "billing.rates.rateCards",
  create: "billing.rates.createRateCard",
  delete: "billing.rates.deleteRateCard",
  empty: "billing.rates.noRateCards",
  firstIsDefault: "billing.rates.firstCardIsDefault",
  onlyDefaultApplies: "billing.rates.onlyDefaultCardApplies",
} as const satisfies RateTableLabels;

/** A matter keeps rate tables; the team and each client keep rate cards. */
const RATE_TABLE_LABELS = {
  matter: {
    heading: "billing.rates.rateTables",
    create: "billing.rates.createRateTable",
    delete: "billing.rates.deleteRateTable",
    empty: "billing.rates.noRateTables",
    firstIsDefault: "billing.rates.firstTableIsDefault",
    onlyDefaultApplies: "billing.rates.onlyDefaultApplies",
  },
  organization: CARD_LABELS,
  client: CARD_LABELS,
} as const satisfies Record<RateTableScope, RateTableLabels>;

type RateManagementDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  owner: RateOwner;
};

export const RateManagementDialog = ({
  open,
  onOpenChange,
  owner,
}: RateManagementDialogProps) => {
  const access = usePermissionGrant(RATE_CARD_READ_PERMISSION);
  if (access.type !== "granted") {
    return null;
  }
  const { grant } = access;
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return (
        <MatterRateManagementDialog
          grant={grant}
          key={owner.workspaceId}
          onOpenChange={onOpenChange}
          open={open}
          workspaceId={owner.workspaceId}
        />
      );
    case RATE_OWNER_SCOPE.ORGANIZATION:
    case RATE_OWNER_SCOPE.CLIENT:
      return (
        <RateCardManagementDialog
          grant={grant}
          key={JSON.stringify([
            owner.organizationId,
            owner.scope === RATE_OWNER_SCOPE.CLIENT ? owner.clientId : null,
          ])}
          onOpenChange={onOpenChange}
          open={open}
          owner={owner}
        />
      );
    default:
      owner satisfies never;
      return panic("Unknown rate owner scope");
  }
};

// --- Rate writes, by owner ---

type RateTableBody = { name: string; currency: string; isDefault?: boolean };

type RateEntryBody = {
  currency: string;
  userId?: string | null;
  role?: (typeof ORGANIZATION_ROLE_NAMES)[number] | null;
  activityCodeId?: string | null;
  hourlyRate: number;
  effectiveFrom: string;
  effectiveTo?: string | null;
};

type RateEntryVars = { rateTableId: string } & RateEntryBody;

/** A matter's own write names the matter whose readers it refreshes. */
type InMatter<TValues> = TValues & { workspaceId: string };

/** The owner's own writes; both editors render the same tables and lines. */
type RateWrites = {
  /** Settles once the table exists; rejects with the server's refusal. */
  createTable: (values: RateTableBody) => Promise<unknown>;
  setDefaultTable: (id: string) => void;
  /** The default just chosen, until the list shows it. */
  chosenDefaultId: string | null;
  deleteTable: (id: string) => Promise<unknown>;
  createEntry: (values: RateEntryVars) => Promise<unknown>;
  deleteEntry: (values: {
    rateTableId: string;
    id: string;
  }) => Promise<unknown>;
};

const rateEntryBody = ({ userId, activityCodeId, ...rest }: RateEntryBody) => ({
  ...rest,
  ...(activityCodeId !== undefined && {
    activityCodeId:
      activityCodeId === null ? null : toSafeId<"billingCode">(activityCodeId),
  }),
  ...(userId !== undefined && {
    userId: userId === null ? null : toSafeId<"user">(userId),
  }),
});

type EditorDialogProps = {
  grant: RateCardReadGrant;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/**
 * Keeps a chosen default pending until the owner's tables are read back; the
 * write already started that read.
 */
const useReadTablesBack = (grant: RateCardReadGrant, owner: RateOwner) => {
  const queryClient = useQueryClient();
  return async (_saved: unknown, error: Error | null) => {
    if (error === null || isUnconfirmedWriteError(error)) {
      await queryClient.invalidateQueries(
        { queryKey: rateTablesOptions(grant, { owner }).queryKey },
        { cancelRefetch: false },
      );
    }
  };
};

/** The default being saved; it outlives a dialog closed during the save. */
const useChosenDefaultId = (mutationKey: readonly string[]) => {
  const chosen = useObservedMutationState({
    filters: { mutationKey, exact: true, status: "pending" },
    select: ({ variables }) => variables,
  }).at(-1);
  return typeof chosen === "string" ? chosen : null;
};

const MatterRateManagementDialog = ({
  workspaceId,
  ...dialog
}: EditorDialogProps & { workspaceId: string }) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const capture = (handlerId: `${string}:${string}`) => (error: Error) => {
    analytics.captureError(error, {
      fingerprintKey: handlerId,
      scope: { type: "handler", handlerId },
    });
  };
  const readTablesBack = useReadTablesBack(dialog.grant, {
    scope: RATE_OWNER_SCOPE.MATTER,
    workspaceId,
  });
  const matterRates = api.rates({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });

  // A new table can be the default too, so everything that can change which
  // table applies is sent in the order it was chosen.
  const tableEditScope = { id: `rate-tables:${workspaceId}` };
  const createTable = useIdempotentMutation({
    scope: tableEditScope,
    mutationFn: resourceMutation({
      mutation: "createRateTable",
      queryClient,
      mutationFn: async (
        { workspaceId: _workspaceId, ...body }: InMatter<RateTableBody>,
        replay: IdempotentRequest,
      ) =>
        await invokeCapability("rates.create", async (request) =>
          unwrapApiResponse(
            await matterRates.put(body, {
              ...request,
              headers: {
                "Idempotency-Key": replay.headers["Idempotency-Key"],
                ...request.headers,
              },
            }),
          ),
        ),
    }),
    onError: capture("RateTablesView:failure"),
  });
  const deleteTable = useResourceMutation({
    resource: { mutation: "deleteRateTable" },
    scope: tableEditScope,
    mutationFn: async ({ id }: InMatter<{ id: string }>) =>
      await deletedOrGone(
        "rate_table_not_found",
        async () =>
          await invokeCapability("rates.delete", async (request) =>
            unwrapApiResponse(
              await matterRates.delete(
                { id: toSafeId<"rateTable">(id) },
                request,
              ),
            ),
          ),
      ),
    onError: capture("RateTablesView:failure-2"),
  });
  const saveDefaultTable = resourceMutation({
    mutation: "updateRateTable",
    queryClient,
    mutationFn: async ({ id }: InMatter<{ id: string }>) =>
      await invokeCapability("rates.update", async (request) =>
        unwrapApiResponse(
          await matterRates.patch(
            { id: toSafeId<"rateTable">(id), isDefault: true },
            request,
          ),
        ),
      ),
  });
  const defaultTableKey = ["rate-table-default", tableEditScope.id];
  const updateTable = useMutation({
    mutationKey: defaultTableKey,
    scope: tableEditScope,
    mutationFn: async (id: string) =>
      await saveDefaultTable({ id, workspaceId }),
    onSettled: readTablesBack,
    onError: capture("RateTablesView:failure-3"),
  });
  const chosenDefaultId = useChosenDefaultId(defaultTableKey);
  const createEntry = useIdempotentMutation({
    mutationFn: resourceMutation({
      mutation: "createRateEntry",
      queryClient,
      mutationFn: async (
        {
          workspaceId: _workspaceId,
          rateTableId,
          ...body
        }: InMatter<RateEntryVars>,
        replay: IdempotentRequest,
      ) =>
        await invokeCapability("rates.entries.create", async (request) =>
          unwrapApiResponse(
            await matterRates({
              rateTableId: toSafeId<"rateTable">(rateTableId),
            }).entries.put(rateEntryBody(body), {
              ...request,
              headers: {
                "Idempotency-Key": replay.headers["Idempotency-Key"],
                ...request.headers,
              },
            }),
          ),
        ),
    }),
    onError: capture("RateEntriesView:failure"),
  });
  const deleteEntry = useResourceMutation({
    resource: { mutation: "deleteRateEntry" },
    mutationFn: async ({
      rateTableId,
      id,
    }: InMatter<{ rateTableId: string; id: string }>) =>
      await deletedOrGone(
        "rate_entry_not_found",
        async () =>
          await invokeCapability("rates.entries.delete", async (request) =>
            unwrapApiResponse(
              await matterRates({
                rateTableId: toSafeId<"rateTable">(rateTableId),
              }).entries.delete({ id: toSafeId<"rateEntry">(id) }, request),
            ),
          ),
      ),
    onError: capture("RateEntriesView:failure-2"),
  });

  const onError = (error: Error) => {
    notifyUserError(error, t("common.somethingWentWrong"));
  };
  return (
    <RateEditorDialog
      {...dialog}
      owner={{ scope: RATE_OWNER_SCOPE.MATTER, workspaceId }}
      writes={{
        createTable: async (values) =>
          await createTable.mutateAsync({ ...values, workspaceId }),
        setDefaultTable: (id) => updateTable.mutate(id, { onError }),
        chosenDefaultId,
        deleteTable: async (id) =>
          await deleteTable.mutateAsync({ id, workspaceId }),
        createEntry: async (values) =>
          await createEntry.mutateAsync({ ...values, workspaceId }),
        deleteEntry: async (values) =>
          await deleteEntry.mutateAsync(
            { ...values, workspaceId },
            { onError },
          ),
      }}
    />
  );
};

const RateCardManagementDialog = ({
  owner,
  ...dialog
}: EditorDialogProps & { owner: RateCardOwner }) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const capture = (error: Error) => {
    analytics.captureError(error, {
      fingerprintKey: "RateCardManagementDialog:failure",
      scope: { type: "handler", handlerId: "RateCardManagementDialog:failure" },
    });
  };
  const readTablesBack = useReadTablesBack(dialog.grant, owner);
  const cardOwner =
    owner.scope === RATE_OWNER_SCOPE.CLIENT
      ? { scope: owner.scope, clientId: owner.clientId }
      : { scope: owner.scope };

  // The same order as a matter's tables: a new card can be the default too.
  const cardEditScope = {
    id: `rate-cards:${JSON.stringify([owner.organizationId, cardOwner])}`,
  };
  const createTable = useIdempotentMutation({
    scope: cardEditScope,
    mutationFn: resourceMutation({
      mutation: "createRateCard",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (body: RateTableBody, replay: IdempotentRequest) =>
        await invokeCapability("rates.cards.create", async (request) =>
          unwrapApiResponse(
            await api["rate-cards"].put(
              { owner: cardOwner, ...body },
              {
                ...request,
                headers: {
                  "Idempotency-Key": replay.headers["Idempotency-Key"],
                  ...request.headers,
                },
              },
            ),
          ),
        ),
    }),
    onError: capture,
  });
  const deleteTable = useResourceMutation({
    resource: { mutation: "deleteRateCard", scope: { type: "organization" } },
    scope: cardEditScope,
    mutationFn: async (id: string) =>
      await deletedOrGone(
        "rate_table_not_found",
        async () =>
          await invokeCapability("rates.cards.delete", async (request) =>
            unwrapApiResponse(
              await api["rate-cards"].delete(
                { id: toSafeId<"rateTable">(id) },
                request,
              ),
            ),
          ),
      ),
    onError: capture,
  });
  const defaultCardKey = ["rate-table-default", cardEditScope.id];
  const chosenDefaultId = useChosenDefaultId(defaultCardKey);
  const updateTable = useResourceMutation({
    resource: { mutation: "updateRateCard", scope: { type: "organization" } },
    mutationKey: defaultCardKey,
    scope: cardEditScope,
    mutationFn: async (id: string) =>
      await invokeCapability("rates.cards.update", async (request) =>
        unwrapApiResponse(
          await api["rate-cards"].patch(
            { id: toSafeId<"rateTable">(id), isDefault: true },
            request,
          ),
        ),
      ),
    onSettled: readTablesBack,
    onError: capture,
  });
  const createEntry = useIdempotentMutation({
    mutationFn: resourceMutation({
      mutation: "createRateCardEntry",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (
        { rateTableId, ...body }: RateEntryVars,
        replay: IdempotentRequest,
      ) =>
        await invokeCapability("rates.cards.entries.create", async (request) =>
          unwrapApiResponse(
            await api["rate-cards"]({
              rateTableId: toSafeId<"rateTable">(rateTableId),
            }).entries.put(rateEntryBody(body), {
              ...request,
              headers: {
                "Idempotency-Key": replay.headers["Idempotency-Key"],
                ...request.headers,
              },
            }),
          ),
        ),
    }),
    onError: capture,
  });
  const deleteEntry = useResourceMutation({
    resource: {
      mutation: "deleteRateCardEntry",
      scope: { type: "organization" },
    },
    mutationFn: async ({
      rateTableId,
      id,
    }: {
      rateTableId: string;
      id: string;
    }) =>
      await deletedOrGone(
        "rate_entry_not_found",
        async () =>
          await invokeCapability(
            "rates.cards.entries.delete",
            async (request) =>
              unwrapApiResponse(
                await api["rate-cards"]({
                  rateTableId: toSafeId<"rateTable">(rateTableId),
                }).entries.delete({ id: toSafeId<"rateEntry">(id) }, request),
              ),
          ),
      ),
    onError: capture,
  });

  const onError = (error: Error) => {
    notifyUserError(error, t("common.somethingWentWrong"));
  };
  return (
    <RateEditorDialog
      {...dialog}
      owner={owner}
      writes={{
        createTable: async (values) => await createTable.mutateAsync(values),
        setDefaultTable: (id) => updateTable.mutate(id, { onError }),
        chosenDefaultId,
        deleteTable: async (id) => await deleteTable.mutateAsync(id),
        createEntry: async (values) => await createEntry.mutateAsync(values),
        deleteEntry: async (values) => await deleteEntry.mutateAsync(values),
      }}
    />
  );
};

const RateEditorDialog = ({
  open,
  onOpenChange,
  grant,
  owner,
  writes,
}: EditorDialogProps & { owner: RateOwner; writes: RateWrites }) => {
  const [selectedTableId, setSelectedTableId] = useState<string | null>(null);

  return (
    <Dialog
      onOpenChange={(val) => {
        if (!val) {
          setSelectedTableId(null);
        }
        onOpenChange(val);
      }}
      open={open}
    >
      <DialogPopup className="max-w-lg">
        <BlockingSubmissionGroup>
          <div className="p-4">
            <RateTablesEditor
              grant={grant}
              onSelectTable={setSelectedTableId}
              owner={owner}
              selectedTableId={selectedTableId}
              writes={writes}
            />
          </div>
        </BlockingSubmissionGroup>
      </DialogPopup>
    </Dialog>
  );
};

/** The open table, or the list when none is open or the open one is gone. */
const RateTablesEditor = ({
  grant,
  owner,
  writes,
  selectedTableId,
  onSelectTable,
}: {
  grant: RateCardReadGrant;
  owner: RateOwner;
  writes: RateWrites;
  selectedTableId: string | null;
  onSelectTable: (id: string | null) => void;
}) => {
  const { data: tables } = useSuspenseQuery(
    rateTablesOptions(grant, { owner }),
  );
  const table = tables.find(({ id }) => id === selectedTableId);
  if (table === undefined) {
    return (
      <RateTablesView
        grant={grant}
        onSelectTable={onSelectTable}
        owner={owner}
        writes={writes}
      />
    );
  }
  return (
    <RateEntriesView
      grant={grant}
      onBack={() => onSelectTable(null)}
      owner={owner}
      table={table}
      writes={writes}
    />
  );
};

// --- Rate Tables List ---

const RateTablesView = ({
  grant,
  owner,
  writes,
  onSelectTable,
}: {
  grant: RateCardReadGrant;
  owner: RateOwner;
  writes: RateWrites;
  onSelectTable: (id: string) => void;
}) => {
  const t = useTranslations();
  const labels = RATE_TABLE_LABELS[owner.scope];
  const [showForm, setShowForm] = useState(false);
  const isFormOpen = useLatestCallback(() => showForm);

  const { data: savedTables } = useSuspenseQuery(
    rateTablesOptions(grant, { owner }),
  );
  const { chosenDefaultId } = writes;
  const tables =
    chosenDefaultId === null
      ? savedTables
      : savedTables.map((table) => ({
          ...table,
          isDefault: table.id === chosenDefaultId,
        }));

  // The form awaits the outcome: undefined closes it, a message marks the name
  // field. A named handler rather than an inline async callback, so the form
  // owns the promise instead of the JSX dropping it.
  const submitRateTable: Parameters<
    typeof CreateRateTableForm
  >[0]["onSubmit"] = async (values) =>
    await writes
      .createTable(values)
      .then(() => {
        setShowForm(false);
        return undefined;
      })
      .catch((error: unknown) =>
        fieldIssueOrToast(
          error,
          "name",
          t("common.somethingWentWrong"),
          isFormOpen,
        ),
      );

  const handleSetDefault = (id: string) => writes.setDefaultTable(id);

  const hasDefaultTable = tables.some((table) => table.isDefault);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between pe-6">
        <DialogTitle size="sm">{t(labels.heading)}</DialogTitle>
        <Button
          onClick={() => setShowForm(!showForm)}
          size="sm"
          variant="outline"
        >
          <PlusIcon className="size-4" />
          {t(labels.create)}
        </Button>
      </div>

      {owner.scope === RATE_OWNER_SCOPE.MATTER && (
        <BillingArrangementEditor
          grant={grant}
          workspaceId={owner.workspaceId}
        />
      )}

      {owner.scope === RATE_OWNER_SCOPE.MATTER && !hasDefaultTable && (
        <MatterRateFallbackNotice
          grant={grant}
          workspaceId={owner.workspaceId}
        />
      )}

      {showForm && (
        <CreateRateTableForm
          hasDefaultTable={hasDefaultTable}
          scope={owner.scope}
          onCancel={() => setShowForm(false)}
          onSubmit={submitRateTable}
        />
      )}

      {tables.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {tables.map((table) => (
            <div
              className="group hover:bg-muted-subtle flex items-center gap-3 rounded-md border px-3 py-2"
              key={table.id}
            >
              <Button
                className="flex min-w-0 flex-1"
                onClick={() => onSelectTable(table.id)}
                variant="plain"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex items-center gap-2">
                    <TruncatedText className="text-sm font-medium">
                      {table.name}
                    </TruncatedText>
                    <span className="text-muted-foreground shrink-0 text-xs">
                      {table.currency}
                    </span>
                    {table.isDefault && (
                      <StarIcon className="fill-warning text-warning size-3 shrink-0" />
                    )}
                  </span>
                  <span className="text-muted-foreground text-xs">
                    {t("billing.rates.rateCount", {
                      count: table.entryCount,
                    })}
                  </span>
                </span>
              </Button>

              <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
                {!table.isDefault && (
                  <Button
                    className="size-7"
                    onClick={() => handleSetDefault(table.id)}
                    size="icon"
                    title={t("billing.rates.setAsDefault")}
                    variant="ghost"
                  >
                    <StarIcon className="size-3.5" />
                  </Button>
                )}
                <DestructiveConfirm
                  cancelLabel={t("common.cancel")}
                  confirmLabel={t(labels.delete)}
                  description={t("billing.rates.deleteRateTableConsequence", {
                    count: table.entryCount,
                  })}
                  describeFailure={(error) =>
                    describeUserError(error, t("common.somethingWentWrong"))
                  }
                  onConfirm={async () => {
                    await writes.deleteTable(table.id);
                    return "done";
                  }}
                  title={t("common.deleteNamedTitle", { name: table.name })}
                  trigger={
                    <Button
                      aria-label={t(labels.delete)}
                      className="size-7"
                      size="icon"
                      variant="destructive-ghost"
                    >
                      <TrashIcon className="size-3.5" />
                    </Button>
                  }
                />
              </div>
            </div>
          ))}
        </div>
      ) : (
        !showForm && (
          <div className="text-muted-foreground py-8 text-center text-sm">
            {t(labels.empty)}
          </div>
        )
      )}
    </div>
  );
};

// --- What prices a matter without its own default table ---

const MatterRateFallbackNotice = ({
  grant,
  workspaceId,
}: {
  grant: RateCardReadGrant;
  workspaceId: string;
}) => {
  const { data: matter } = useSuspenseQuery(workspaceOptions(workspaceId));
  const organizationId = useAuthenticatedUser().activeOrganizationId;
  return matter.client === null ? (
    <TeamRateFallbackNotice
      clientCards={null}
      grant={grant}
      organizationId={organizationId}
    />
  ) : (
    <ClientRateFallbackNotice
      clientId={matter.client.id}
      grant={grant}
      organizationId={organizationId}
    />
  );
};

const ClientRateFallbackNotice = ({
  clientId,
  grant,
  organizationId,
}: {
  grant: RateCardReadGrant;
  clientId: string;
  organizationId: string;
}) => {
  const clientView = queryView(
    useQuery(
      rateTablesOptions(grant, {
        owner: { scope: RATE_OWNER_SCOPE.CLIENT, organizationId, clientId },
      }),
    ),
  );
  switch (clientView.type) {
    case "pending":
      return null;
    case "error":
      return <QueryViewFeedback view={clientView} />;
    case "empty":
      return (
        <TeamRateFallbackNotice
          clientCards={[]}
          grant={grant}
          organizationId={organizationId}
        />
      );
    case "items":
      return (
        <TeamRateFallbackNotice
          clientCards={clientView.items}
          grant={grant}
          organizationId={organizationId}
        />
      );
    default:
      clientView satisfies never;
      return panic("Unhandled query view status");
  }
};

const TeamRateFallbackNotice = ({
  clientCards,
  grant,
  organizationId,
}: {
  grant: RateCardReadGrant;
  clientCards: Parameters<typeof matterRateFallback>[0]["clientCards"];
  organizationId: string;
}) => {
  const teamView = queryView(
    useQuery(
      rateTablesOptions(grant, {
        owner: { scope: RATE_OWNER_SCOPE.ORGANIZATION, organizationId },
      }),
    ),
  );
  switch (teamView.type) {
    case "pending":
      return null;
    case "error":
      return <QueryViewFeedback view={teamView} />;
    case "empty":
      return (
        <RateFallbackLine
          fallback={matterRateFallback({ clientCards, teamCards: [] })}
        />
      );
    case "items":
      return (
        <RateFallbackLine
          fallback={matterRateFallback({
            clientCards,
            teamCards: teamView.items,
          })}
        />
      );
    default:
      teamView satisfies never;
      return panic("Unhandled query view status");
  }
};

const RateFallbackLine = ({ fallback }: { fallback: MatterRateFallback }) => (
  <p className="text-muted-foreground text-xs text-pretty">
    <RateFallbackText fallback={fallback} />
  </p>
);

const RateFallbackText = ({ fallback }: { fallback: MatterRateFallback }) => {
  const t = useTranslations("billing.rates.fallback");
  switch (fallback.type) {
    case "client-and-team":
      return t("clientAndTeam", {
        clientCard: fallback.clientCard,
        teamCard: fallback.teamCard,
      });
    case "client":
      return t("client", { clientCard: fallback.clientCard });
    case "team":
      return t("team", { teamCard: fallback.teamCard });
    case "none":
      return t("none");
    default:
      fallback satisfies never;
      return panic("Unhandled rate fallback");
  }
};

// --- Create Rate Table Form ---

export const CreateRateTableForm = ({
  hasDefaultTable,
  scope,
  onSubmit,
  onCancel,
}: {
  /**
   * Whether the owner already has a default table. Without one, the server
   * makes the new table the default, so the form shows it checked and fixed;
   * it still submits only the reader's own choice.
   */
  hasDefaultTable: boolean;
  /** Matter tables and rate cards explain the default in their own words. */
  scope: RateTableScope;
  /** Resolves with the server's message for the name when it rejected it. */
  onSubmit: (values: {
    name: string;
    currency: string;
    isDefault?: boolean;
  }) => Promise<string | undefined>;
  onCancel: () => void;
}) => {
  const t = useTranslations();
  const labels = RATE_TABLE_LABELS[scope];
  const schema = v.strictObject({
    name: requiredTrimmedStringSchema(t("common.required")),
    // One message per field: stop at the first failing currency check.
    currency: v.config(
      v.message(
        currencyCodeSchema,
        t("billing.sellerProfiles.invalidCurrency"),
      ),
      {
        abortPipeEarly: true,
      },
    ),
    isDefault: v.boolean(),
  });

  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: {
        name: "",
        currency: "USD",
        // Only the reader's own choice is sent: the server makes the table
        // the default when the owner has none, and a list page that missed
        // the default must not take it away from another table.
        isDefault: false,
      },
      onSubmit: async ({ value, formApi }) => {
        const nameIssue = await onSubmit(value);
        if (nameIssue !== undefined) {
          formApi.setErrorMap({
            onSubmit: { fields: { name: nameIssue } },
          });
        }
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
            <div className="flex flex-1 flex-col gap-1.5">
              <form.Field name="name">
                {(field) => (
                  <Field className="w-full" name={field.name}>
                    <FieldLabel>{t("common.name")}</FieldLabel>
                    <Input
                      autoFocus
                      maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                      onBlur={field.handleBlur}
                      onChange={(e) =>
                        field.handleChange(e.currentTarget.value)
                      }
                      placeholder={t("billing.rates.tableNamePlaceholder")}
                      value={field.state.value}
                    />
                    <FieldError />
                  </Field>
                )}
              </form.Field>
            </div>
            <form.Field name="currency">
              {(field) => (
                <Field className="w-24" name={field.name}>
                  <FieldLabel>{t("common.currency")}</FieldLabel>
                  <Input
                    dir="ltr"
                    maxLength={CURRENCY_CODE_LENGTH}
                    onChange={(e) =>
                      field.handleChange(e.currentTarget.value.toUpperCase())
                    }
                    value={field.state.value}
                  />
                  <FieldError />
                </Field>
              )}
            </form.Field>
          </div>

          <form.Field name="isDefault">
            {(field) => (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2">
                  <Checkbox
                    checked={!hasDefaultTable || field.state.value}
                    disabled={!hasDefaultTable}
                    id={`${field.name}-checkbox`}
                    onCheckedChange={(checked) => field.handleChange(checked)}
                  />
                  <Label htmlFor={`${field.name}-checkbox`}>
                    {t("billing.rates.setAsDefault")}
                  </Label>
                </div>
                <p className="text-muted-foreground text-xs">
                  {hasDefaultTable
                    ? t(labels.onlyDefaultApplies)
                    : t(labels.firstIsDefault)}
                </p>
              </div>
            )}
          </form.Field>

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

// --- Rate Entries View ---

const RateEntriesView = ({
  grant,
  owner,
  writes,
  table,
  onBack,
}: {
  grant: RateCardReadGrant;
  owner: RateOwner;
  writes: RateWrites;
  table: { id: string; name: string; currency: string };
  onBack: () => void;
}) => {
  const t = useTranslations();
  const rateTableId = table.id;
  const [showForm, setShowForm] = useState(false);
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;

  const entriesQuery = useQuery(
    rateEntriesOptions(grant, { owner, rateTableId }),
  );
  const entriesView = queryView(entriesQuery);
  const entries = entriesView.type === "items" ? entriesView.items : undefined;
  const { data: org } = useSuspenseQuery(
    organizationOptions(activeOrganizationId),
  );

  const members = org.members;

  const submitRateEntry = async (values: RateEntryBody) => {
    const created = await Result.tryPromise(
      async () => await writes.createEntry({ rateTableId, ...values }),
    );
    if (created.isErr()) {
      notifyUserError(created.error.cause, t("common.somethingWentWrong"));
      return;
    }
    setShowForm(false);
  };

  return (
    <div className="flex flex-col gap-4">
      <QueryViewFeedback view={entriesView} />
      <div className="flex items-center gap-2">
        <Button
          aria-label={t("common.back")}
          className="size-7"
          onClick={onBack}
          size="icon"
          variant="ghost"
        >
          <DirectionalIcon className="size-4" icon={ArrowLeftIcon} />
        </Button>
        <DialogTitle size="sm">{table.name}</DialogTitle>
        <span className="text-muted-foreground text-xs">{`(${table.currency})`}</span>
      </div>

      <Button
        className="self-end"
        onClick={() => setShowForm(!showForm)}
        size="sm"
        variant="outline"
      >
        <PlusIcon className="size-4" />
        {t("billing.rates.addRate")}
      </Button>

      {showForm && (
        <OrganizationTodayGate>
          {(today) => (
            <CreateRateEntryForm
              grant={grant}
              currency={table.currency}
              owner={owner}
              members={members}
              onCancel={() => setShowForm(false)}
              onSubmit={submitRateEntry}
              today={today}
            />
          )}
        </OrganizationTodayGate>
      )}

      {entries && entries.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {entries.map((entry) => (
            <div
              className="group flex items-center gap-3 rounded-md border px-3 py-2"
              key={entry.id}
            >
              <RateEntryDetails entry={entry} currency={table.currency} />

              <DeleteRateAction
                currency={table.currency}
                entry={entry}
                onDelete={writes.deleteEntry}
                rateTableId={rateTableId}
              />
            </div>
          ))}
        </div>
      ) : (
        !showForm &&
        (entriesView.type === "items" || entriesView.type === "empty") && (
          <div className="text-muted-foreground py-6 text-center text-sm">
            {t("billing.rates.noRateEntries")}
          </div>
        )
      )}
    </div>
  );
};

// --- Create Rate Entry Form ---

type Member = {
  id: string;
  userId: string;
  user: { email: string; image?: string | null | undefined; name: string };
};

const CreateRateEntryForm = ({
  grant,
  members,
  currency,
  owner,
  today,
  onSubmit,
  onCancel,
}: {
  grant: RateCardReadGrant;
  members: Member[];
  /** Whose rate line this is: it decides which codes the line may name. */
  owner: RateOwner;
  currency: string;
  today: string;
  onSubmit: (values: RateEntryBody) => Promise<void>;
  onCancel: () => void;
}) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const userFieldId = useId();
  const datesId = useId();
  const activityView = queryView(
    useQuery(
      billingCodesOptions(activityCodeOwnerFor(owner, grant), "activity"),
    ),
  );
  const memberOptions = members.map((member) => ({
    email: member.user.email,
    image: member.user.image ?? null,
    name: member.user.name,
    userId: member.userId,
  }));
  const schema = v.strictObject({
    userId: v.pipe(
      v.string(),
      v.transform((value) => value || null),
    ),
    role: v.nullable(v.picklist(ORGANIZATION_ROLE_NAMES)),
    activityCodeId: v.pipe(
      v.string(),
      v.transform((value) => value || null),
    ),
    hourlyRate: v.pipe(
      v.string(),
      v.rawTransform(({ addIssue, dataset, NEVER }) => {
        const hourlyRate = parseLocaleMinorUnits({
          amount: dataset.value,
          currency,
          locale,
        });
        if (hourlyRate.isErr() || hourlyRate.value < 0) {
          addIssue({ message: t("billing.hourlyRateMustBeNonNegative") });
          return NEVER;
        }
        return hourlyRate.value;
      }),
    ),
    // Null until a date is picked: the rate starts on the current day.
    effectiveFrom: v.nullable(v.string(), today),
    effectiveTo: v.pipe(
      v.string(),
      v.transform((value) => value || null),
    ),
  });

  const form = useForm(
    schemaFormOptions({
      schema,
      submitValues: "schema-output",
      defaultValues: {
        userId: "",
        role: null,
        activityCodeId: "",
        hourlyRate: EMPTY_LOCALE_INPUT_TEXT,
        effectiveFrom: null,
        effectiveTo: "",
      },
      onSubmit: async ({ value }) => {
        await onSubmit({ ...value, currency });
      },
    }),
  );
  const submission = useBlockingSubmission({
    onSubmit: async () => await form.handleSubmit(),
  });
  const effectiveFrom = useSelector(
    form.store,
    (state) => state.values.effectiveFrom ?? today,
  );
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
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={userFieldId}>{t("common.user")}</Label>
            <form.Field name="userId">
              {(field) => (
                <MemberCombobox
                  popup={submission.picker(field.name)}
                  choice={{
                    type: MEMBER_CHOICE.memberOrNone,
                    noneLabel: t("billing.rates.defaultRate"),
                  }}
                  id={userFieldId}
                  label={t("common.user")}
                  members={memberOptions}
                  onValueChange={(userId) => {
                    field.handleChange(userId ?? "");
                    if (userId) {
                      form.setFieldValue("role", null);
                    }
                  }}
                  placeholder={t("billing.rates.defaultRate")}
                  value={field.state.value || null}
                />
              )}
            </form.Field>
          </div>

          <form.Field name="role">
            {(field) => (
              <RateRoleSelect
                picker={submission.picker(field.name)}
                value={field.state.value}
                onChange={(role) => {
                  field.handleChange(role);
                  if (role) {
                    form.setFieldValue("userId", "");
                  }
                }}
              />
            )}
          </form.Field>
          <QueryViewFeedback view={activityView} />
          <form.Field name="activityCodeId">
            {(field) => (
              <RateActivitySelect
                picker={submission.picker(field.name)}
                value={field.state.value}
                onChange={field.handleChange}
                codes={
                  activityView.type === "items" ? activityView.items : undefined
                }
              />
            )}
          </form.Field>
          <div className="flex gap-3">
            <div className="flex flex-1 flex-col gap-1.5">
              <form.Field name="hourlyRate">
                {(field) => (
                  <Field className="w-full" name={field.name}>
                    <FieldLabel>{`${t("billing.rates.hourlyRate")} (${currency})`}</FieldLabel>
                    <Input
                      dir="ltr"
                      inputMode="decimal"
                      onBlur={field.handleBlur}
                      onChange={(e) =>
                        field.handleChange(localeInputText(e.currentTarget))
                      }
                      placeholder="350.00"
                      value={field.state.value}
                    />
                    <FieldError />
                  </Field>
                )}
              </form.Field>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-1 flex-col gap-1.5">
              <Label id={`${datesId}-from`} render={<span />}>
                {t("billing.rates.effectiveFrom")}
              </Label>
              <form.Field name="effectiveFrom">
                {(field) => (
                  <DatePickerPopover
                    day="organization"
                    {...submission.picker(field.name)}
                    labelledBy={`${datesId}-from`}
                    onChange={(value) => field.handleChange(value ?? "")}
                    value={field.state.value ?? today}
                    yearlessDate="nearest"
                    variant="field"
                  />
                )}
              </form.Field>
            </div>
            <div className="flex flex-1 flex-col gap-1.5">
              <Label id={`${datesId}-to`} render={<span />}>
                {t("billing.rates.effectiveTo")}
              </Label>
              <form.Field name="effectiveTo">
                {(field) => (
                  <DatePickerPopover
                    day="organization"
                    {...submission.picker(field.name)}
                    labelledBy={`${datesId}-to`}
                    onChange={(value) => field.handleChange(value ?? "")}
                    value={field.state.value}
                    yearlessDate={
                      effectiveFrom ? { onOrAfter: effectiveFrom } : "nearest"
                    }
                    variant="field"
                  />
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

type RatePicker = ReturnType<
  ReturnType<typeof useBlockingSubmission>["picker"]
>;

const RateRoleSelect = ({
  picker,
  value,
  onChange,
}: {
  picker: RatePicker;
  value: (typeof ORGANIZATION_ROLE_NAMES)[number] | null;
  onChange: (value: (typeof ORGANIZATION_ROLE_NAMES)[number] | null) => void;
}) => {
  const t = useTranslations();
  return (
    <Field name="role">
      <FieldLabel>{t("common.role")}</FieldLabel>
      <Select
        {...picker}
        value={value ?? "none"}
        onValueChange={(selected) =>
          onChange(
            ORGANIZATION_ROLE_NAMES.find(
              (candidate) => candidate === selected,
            ) ?? null,
          )
        }
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="none">{t("common.none")}</SelectItem>
          {ORGANIZATION_ROLE_NAMES.map((role) => (
            <SelectItem key={role} value={role}>
              {t(roleTranslationKeys[role].labelKey)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
};

const RateActivitySelect = ({
  picker,
  value,
  onChange,
  codes,
}: {
  value: string;
  onChange: (value: string) => void;
  picker: RatePicker;
  codes: { id: string; code: string; label: string }[] | undefined;
}) => {
  const t = useTranslations();
  return (
    <Field name="activityCodeId">
      <FieldLabel>{t("billing.codes.activityCode")}</FieldLabel>
      <Select
        {...picker}
        value={value || "none"}
        onValueChange={(selected) =>
          onChange(selected === "none" || selected === null ? "" : selected)
        }
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="none">{t("common.none")}</SelectItem>
          {codes?.map((code) => (
            <SelectItem
              key={code.id}
              value={code.id}
            >{`${code.code}: ${code.label}`}</SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
};

type RateEntryView = {
  userId: string | null;
  role: (typeof ORGANIZATION_ROLE_NAMES)[number] | null;
  userImage: string | null;
  userName: string | null;
  hourlyRate: number;
  activityCode: string | null;
  activityLabel: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
};

type DeleteRateActionProps = {
  currency: string;
  entry: RateEntryView & { id: string };
  onDelete: RateWrites["deleteEntry"];
  rateTableId: string;
};

const DeleteRateAction = ({
  currency,
  entry,
  onDelete,
  rateTableId,
}: DeleteRateActionProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const roleName = entry.role
    ? t(roleTranslationKeys[entry.role].labelKey)
    : t("billing.rates.defaultRate");
  return (
    <DestructiveConfirm
      cancelLabel={t("common.cancel")}
      confirmLabel={t("billing.rates.deleteRate")}
      description={t("billing.rates.deleteRateConsequence", {
        date: format.dateTime(plainDateEpoch(entry.effectiveFrom), MEDIUM_DATE),
        rate: `${formatCurrencyAmount(entry.hourlyRate, currency)}${t("billing.rates.perHour")}`,
      })}
      describeFailure={(error) =>
        describeUserError(error, t("common.somethingWentWrong"))
      }
      onConfirm={async () => {
        await onDelete({ rateTableId, id: entry.id });
        return "done";
      }}
      title={t("common.deleteNamedTitle", {
        name: entry.userId === null ? roleName : (entry.userName ?? roleName),
      })}
      trigger={
        <Button
          aria-label={t("billing.rates.deleteRate")}
          className="size-7 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          size="icon"
          variant="destructive-ghost"
        >
          <TrashIcon className="size-3.5" />
        </Button>
      }
    />
  );
};

const RateEntryDetails = ({
  entry,
  currency,
}: {
  entry: RateEntryView;
  currency: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      {entry.userId ? (
        <div className="flex items-center gap-2">
          <UserIdentity
            avatarClassName="size-7 shrink-0 text-3xs"
            image={entry.userImage}
            name={entry.userName}
          />
          <span className="text-sm tabular-nums">
            {formatCurrencyAmount(entry.hourlyRate, currency)}
            {t("billing.rates.perHour")}
          </span>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium">
            {entry.role
              ? t(roleTranslationKeys[entry.role].labelKey)
              : t("billing.rates.defaultRate")}
          </span>
          <span className="text-sm tabular-nums">
            {formatCurrencyAmount(entry.hourlyRate, currency)}
            {t("billing.rates.perHour")}
          </span>
        </div>
      )}
      {entry.activityCode && (
        <span className="text-muted-foreground text-xs">
          <bdi>{entry.activityCode}</bdi>: {entry.activityLabel}
        </span>
      )}
      <span className="text-muted-foreground text-xs">
        {format.dateTime(plainDateEpoch(entry.effectiveFrom), MEDIUM_DATE)}
        {entry.effectiveTo
          ? ` – ${format.dateTime(plainDateEpoch(entry.effectiveTo), MEDIUM_DATE)}`
          : ` – ${t("billing.rates.ongoing")}`}
      </span>
    </div>
  );
};

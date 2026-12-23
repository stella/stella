import {
  hashKey,
  type QueryClient,
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { InvoiceStatus } from "@stll/api-contract";
import type { InvoiceIssueBlockerCode } from "@stll/api-contract/billing";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { isInvoiceIssueBlockerCode } from "@/lib/errors/invoice-issue";
import { queryResultWithExpectedRefusal } from "@/lib/errors/query-result";
import {
  notifyUserError,
  reportUserVisibleError,
} from "@/lib/errors/user-toast";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { subscribeQueryCacheKey } from "@/lib/react-query";
import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  invoiceByIdOptions,
  invoicesKeys,
} from "@/lib/workspaces/queries/invoices";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";

type InvoiceEndpoint = ReturnType<ReturnType<typeof api.invoices>>;

export type InvoiceTransitionAction = Parameters<
  InvoiceEndpoint["transition"]["post"]
>[0]["action"];

/**
 * The statuses that show an action took effect. Issuing is the only way out of
 * a draft, and sending an invoice with nothing due settles it as paid.
 */
const REACHED_STATUSES = {
  finalize: ["finalized", "sent", "paid", "void"],
  send: ["sent", "paid"],
  void: ["void"],
  revert_to_draft: ["draft"],
} as const satisfies Record<InvoiceTransitionAction, readonly InvoiceStatus[]>;

type InvoiceTransitionTarget = {
  workspaceId: string;
  invoiceId: string;
  action: InvoiceTransitionAction;
};

export type InvoiceDetail = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoiceByIdOptions>["queryFn"]>>
>;

export type InvoiceTransitionOutcome =
  /** Read back afterwards, the invoice has the asked status. */
  | { type: "applied"; invoice: InvoiceDetail }
  /** The API confirmed the change; the invoice was not read since. */
  | {
      type: "applied_unread";
      action: InvoiceTransitionAction;
      /** When the cached invoice was last read; a later read shows the change. */
      lastReadAt: number;
    }
  /** Read back afterwards, the invoice does not have the asked status. */
  | { type: "not_applied"; error: APIError }
  /** Neither the reply nor the invoice could be read. */
  | {
      type: "unconfirmed";
      /** When the cached invoice was last read; a later read settles it. */
      lastReadAt: number;
    };

const SERVER_ERROR_STATUS = 500;

/**
 * The codes that do not say what became of the invoice: a crash at a point the
 * API cannot name, and a status the invoice may have left through an earlier
 * request.
 */
const OPEN_CODES: ReadonlySet<string> = new Set([
  "internal_server_error",
  "invoice_transition_unavailable",
] satisfies ApiRefusalCode[]);

/**
 * Whether a failed transition says nothing certain about the invoice. Every
 * other refusal is made before the write commits, so it changed nothing.
 */
const leavesStatusOpen = (error: unknown): error is APIError =>
  APIError.is(error) &&
  (error.transportKind !== undefined ||
    (error.code === undefined
      ? error.status >= SERVER_ERROR_STATUS
      : OPEN_CODES.has(error.code)));

const hasReached = (
  action: InvoiceTransitionAction,
  { status }: InvoiceDetail,
): boolean => {
  const reached: readonly InvoiceStatus[] = REACHED_STATUSES[action];
  return reached.includes(status);
};

/**
 * Waits out a read that may have left before a write and answer its old
 * status. Never cancels it: a page opening the invoice may be waiting on it.
 * A paused read has yet to leave, so it does not count.
 */
const settleInvoiceReads = async (
  queryClient: QueryClient,
  workspaceId: string,
  invoiceId: string,
) => {
  const queryKey = invoicesKeys.byId(workspaceId, invoiceId);
  const isReading = () =>
    queryClient.getQueryState(queryKey)?.fetchStatus === "fetching";
  if (!isReading()) {
    return;
  }
  const settled = Promise.withResolvers<undefined>();
  const unsubscribe = subscribeQueryCacheKey({
    queryClient,
    queryKey,
    exact: true,
    onStoreChange: () => {
      if (!isReading()) {
        settled.resolve(undefined);
      }
    },
  });
  await settled.promise;
  unsubscribe();
};

/** Reads the invoice as it is now, past the cache and any earlier read. */
export const readCurrentInvoice = async (
  queryClient: QueryClient,
  workspaceId: string,
  invoiceId: string,
): Promise<InvoiceDetail> => {
  await settleInvoiceReads(queryClient, workspaceId, invoiceId);
  return await queryClient.query({
    ...invoiceByIdOptions(workspaceId, invoiceId),
    staleTime: 0,
  });
};

/** When the cached invoice was last read; 0 when it never was. */
export const invoiceLastReadAt = (
  queryClient: QueryClient,
  workspaceId: string,
  invoiceId: string,
): number =>
  queryClient.getQueryState(invoicesKeys.byId(workspaceId, invoiceId))
    ?.dataUpdatedAt ?? 0;

type ReportWhenUndoneOptions = {
  queryClient: QueryClient;
  target: InvoiceTransitionTarget;
  report: () => void;
};

/**
 * Judges an unconfirmed transition by the next successful read of the invoice,
 * whoever asks for it. Only that read counts: a later one may show a status
 * someone changed since.
 */
const reportWhenUndone = ({
  queryClient,
  target: { workspaceId, invoiceId, action },
  report,
}: ReportWhenUndoneOptions) => {
  const { queryKey } = invoiceByIdOptions(workspaceId, invoiceId);
  const queryHash = hashKey(queryKey);
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type !== "updated" ||
      event.action.type !== "success" ||
      event.query.queryHash !== queryHash
    ) {
      return;
    }
    unsubscribe();
    const invoice = queryClient.getQueryData(queryKey);
    if (invoice !== undefined && !hasReached(action, invoice)) {
      report();
    }
  });
};

type TransitionInvoiceOptions = InvoiceTransitionTarget & {
  queryClient: QueryClient;
  /** Tells the person when an unconfirmed transition turns out not to have
   *  happened, which can be long after this call. */
  onFoundUndone: (error: APIError) => void;
};

/**
 * Moves an invoice to another status and says what became of it. The only
 * caller of the transition route: it never repeats the write, and it answers
 * an unclear reply from the invoice itself. Rejects on a refusal that names
 * its reason. Run it inside a `resourceMutation`.
 */
export const transitionInvoice = async ({
  queryClient,
  onFoundUndone,
  ...target
}: TransitionInvoiceOptions): Promise<InvoiceTransitionOutcome> => {
  const { workspaceId, invoiceId, action } = target;
  const reply = await queryResultWithExpectedRefusal({
    run: async () =>
      await invokeCapability("invoices.transition", async (request) =>
        unwrapApiResponse(
          await api
            .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })({
              invoiceId: toSafeId<"invoice">(invoiceId),
            })
            .transition.post({ action }, request),
        ),
      ),
    isExpectedRefusal: leavesStatusOpen,
  });
  if (Result.isOk(reply)) {
    await settleInvoiceReads(queryClient, workspaceId, invoiceId);
    return {
      type: "applied_unread",
      action,
      lastReadAt: invoiceLastReadAt(queryClient, workspaceId, invoiceId),
    };
  }
  const { error } = reply;
  const read = await Result.tryPromise({
    try: async () =>
      await readCurrentInvoice(queryClient, workspaceId, invoiceId),
    catch: (cause) => cause,
  });
  if (Result.isError(read)) {
    reportUserVisibleError(read.error, undefined, undefined);
    reportWhenUndone({
      queryClient,
      target,
      report: () => onFoundUndone(error),
    });
    return {
      type: "unconfirmed",
      lastReadAt: invoiceLastReadAt(queryClient, workspaceId, invoiceId),
    };
  }
  return hasReached(action, read.value)
    ? { type: "applied", invoice: read.value }
    : { type: "not_applied", error };
};

const isTransitionAction = (value: unknown): value is InvoiceTransitionAction =>
  typeof value === "string" && Object.hasOwn(REACHED_STATUSES, value);

/**
 * What the last transition left for a later read to show, or null once the
 * invoice was read after it. The mutation cache holds outcomes untyped.
 */
const unreadStateOf = (
  outcome: unknown,
  dataUpdatedAt: number,
): UnreadTransitionState | null => {
  if (
    typeof outcome !== "object" ||
    outcome === null ||
    !("type" in outcome) ||
    !("lastReadAt" in outcome) ||
    outcome.lastReadAt !== dataUpdatedAt
  ) {
    return null;
  }
  if (
    outcome.type === "unconfirmed" ||
    outcome.type === "recalculated_unread"
  ) {
    return { type: outcome.type };
  }
  return outcome.type === "applied_unread" &&
    "action" in outcome &&
    isTransitionAction(outcome.action)
    ? { type: "applied_unread", action: outcome.action }
    : null;
};

/** The invoice's own query, which the caller already observes. */
type InvoiceRead = {
  dataUpdatedAt: number;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
};

/** The shown invoice may predate the last transition. */
type UnreadTransitionState =
  | { type: "unconfirmed" }
  /** The change went through, but the shown invoice does not have it yet. */
  | { type: "applied_unread"; action: InvoiceTransitionAction }
  /** The VAT changed, but the shown total is still the one before it. */
  | { type: "recalculated_unread" };

type InvoiceTransitionState =
  | { type: "idle" }
  /** The action is null when another view or another write started it. */
  | { type: "running"; action: InvoiceTransitionAction | null }
  | UnreadTransitionState;

type InvoiceTransitionResult =
  | InvoiceTransitionOutcome
  /** The API named why it refused. */
  | { type: "refused"; error: unknown }
  /** Another change is running or the last one was not read yet. */
  | { type: "not_started" };

type InvoiceTransitionRunOptions = {
  /** Who says why a change did not happen: a toast, or the open dialog. */
  errorOwner: "toast" | "dialog";
};

export type InvoiceTransition = {
  state: InvoiceTransitionState;
  /** Never rejects: the result names a failure. */
  run: (
    action: InvoiceTransitionAction,
    options: InvoiceTransitionRunOptions,
  ) => Promise<InvoiceTransitionResult>;
  /** Why the invoice was last refused to be issued, until the next action. */
  issueRefusal: { code: InvoiceIssueBlockerCode; clear: () => void } | null;
  check: { pending: boolean; run: () => void };
};

/**
 * Every write that decides what issuing the invoice would do. While one runs,
 * no status action starts.
 */
const invoiceWriteKey = (workspaceId: string, invoiceId: string) => [
  ...invoicesKeys.byId(workspaceId, invoiceId),
  "write",
];

const invoiceTransitionKey = (workspaceId: string, invoiceId: string) => [
  ...invoiceWriteKey(workspaceId, invoiceId),
  "transition",
];

type RecalculateInvoiceVatOutcome = {
  type: "recalculated_unread" | "unconfirmed";
  /** When the cached invoice was last read; a later read shows the total. */
  lastReadAt: number;
};

type UseRecalculateInvoiceVatOptions = {
  workspaceId: string;
  invoiceId: string;
  onRecalculated: () => void;
};

/**
 * Recalculates a draft's VAT. The API answers without the new total, so the
 * outcome blocks the invoice, in every view of it, until it was read again.
 */
export const useRecalculateInvoiceVat = ({
  workspaceId,
  invoiceId,
  onRecalculated,
}: UseRecalculateInvoiceVatOptions) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const recalculate = resourceMutation({
    mutation: "recalculateInvoiceVat",
    queryClient,
    mutationFn: async (target: {
      workspaceId: string;
      invoiceId: string;
    }): Promise<RecalculateInvoiceVatOutcome> => {
      const reply = await queryResultWithExpectedRefusal({
        run: async () =>
          await invokeCapability("invoices.update", async (request) =>
            unwrapApiResponse(
              await api
                .invoices({
                  workspaceId: toSafeId<"workspace">(target.workspaceId),
                })({ invoiceId: toSafeId<"invoice">(target.invoiceId) })
                .patch({ recalculateVat: true }, request),
            ),
          ),
        isExpectedRefusal: leavesStatusOpen,
      });
      await settleInvoiceReads(
        queryClient,
        target.workspaceId,
        target.invoiceId,
      );
      return {
        type: Result.isOk(reply) ? "recalculated_unread" : "unconfirmed",
        lastReadAt: invoiceLastReadAt(
          queryClient,
          target.workspaceId,
          target.invoiceId,
        ),
      };
    },
  });
  return useMutation({
    mutationKey: [
      ...invoiceWriteKey(workspaceId, invoiceId),
      "recalculate-vat",
    ],
    mutationFn: async () => await recalculate({ workspaceId, invoiceId }),
    // As for a status change, the outcome blocks until the invoice is read.
    gcTime: Infinity,
    onSuccess: async ({ type }) => {
      await queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      });
      if (type === "recalculated_unread") {
        onRecalculated();
      }
    },
    onError: (error) => notifyUserError(error, t("common.somethingWentWrong")),
  });
};

type UseInvoiceTransitionOptions = {
  workspaceId: string;
  invoiceId: string;
  read: InvoiceRead;
  /** Where `issueRefusal` shows: `in_place` when the caller renders it. */
  issueRefusals: "in_place" | "toast";
};

const issueBlockerCodeOf = (error: unknown): InvoiceIssueBlockerCode | null =>
  APIError.is(error) && isInvoiceIssueBlockerCode(error.code)
    ? error.code
    : null;

/**
 * The status actions of one invoice. One runs at a time, across every view of
 * the invoice, and none runs until the invoice was read after the last. Buttons
 * render through `InvoiceTransitionButton`, which shows this state.
 */
export const useInvoiceTransition = ({
  workspaceId,
  invoiceId,
  read,
  issueRefusals,
}: UseInvoiceTransitionOptions): InvoiceTransition => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const writeKey = invoiceWriteKey(workspaceId, invoiceId);
  const mutationKey = invoiceTransitionKey(workspaceId, invoiceId);
  const isRunning = useIsMutating({ mutationKey: writeKey }) > 0;
  const notifyFailed = (error: unknown) => {
    notifyUserError(error, t("common.somethingWentWrong"), {
      showInPlace: () =>
        issueRefusals === "in_place" && issueBlockerCodeOf(error) !== null,
    });
  };
  const changeStatus = resourceMutation({
    mutation: "transitionInvoice",
    queryClient,
    mutationFn: async ({
      errorOwner: _errorOwner,
      ...target
    }: InvoiceTransitionTarget & InvoiceTransitionRunOptions) =>
      await transitionInvoice({
        ...target,
        queryClient,
        onFoundUndone: notifyFailed,
      }),
  });
  const mutation = useMutation({
    mutationKey,
    mutationFn: changeStatus,
    // An outcome blocks the invoice until it is read, however long the person
    // is elsewhere.
    gcTime: Infinity,
    onSuccess: (outcome, target) => {
      // Voiding returns the billed work, so its lists change with the invoice.
      for (const queryKey of [
        timeEntriesKeys.all(target.workspaceId),
        expensesQueryRoot(target.workspaceId),
      ]) {
        detached(
          queryClient.invalidateQueries({ queryKey }),
          "invoices.invalidate",
        );
      }
      if (outcome.type === "not_applied" && target.errorOwner === "toast") {
        notifyFailed(outcome.error);
      }
    },
    onError: (error, { errorOwner }) => {
      if (errorOwner === "toast") {
        notifyFailed(error);
      }
    },
  });
  // Read from the cache, so every view of the invoice sees the last outcome.
  const lastOutcome = useObservedMutationState({
    filters: { mutationKey: writeKey },
    select: ({ data }) => data,
  }).at(-1);

  const own =
    mutation.variables?.invoiceId === invoiceId ? mutation : undefined;
  const refusedCode = issueBlockerCodeOf(own?.error);
  const unread = unreadStateOf(lastOutcome, read.dataUpdatedAt);
  let state: InvoiceTransitionState = unread ?? { type: "idle" };
  if (isRunning) {
    state = {
      type: "running",
      action: own?.isPending === true ? own.variables.action : null,
    };
  }

  return {
    state,
    issueRefusal:
      refusedCode === null
        ? null
        : { code: refusedCode, clear: mutation.reset },
    run: async (action, { errorOwner }) => {
      // The rendered state trails a second press; the cache does not.
      if (
        unread !== null ||
        queryClient.isMutating({ mutationKey: writeKey }) > 0
      ) {
        return { type: "not_started" };
      }
      const settled = await Result.tryPromise({
        try: async () =>
          await mutation.mutateAsync({
            workspaceId,
            invoiceId,
            action,
            errorOwner,
          }),
        catch: (cause) => cause,
      });
      return Result.isOk(settled)
        ? settled.value
        : { type: "refused", error: settled.error };
    },
    check: {
      pending: read.isFetching,
      run: () => detached(read.refetch(), "invoices.check-status"),
    },
  };
};

import { useSyncExternalStore } from "react";

import {
  CancelledError,
  hashKey,
  type QueryClient,
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { InvoiceStatus } from "@stll/api-contract";
import type { InvoicePaymentInstruction } from "@stll/api-contract/billing";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import {
  APIError,
  isVersionConflict,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { queryResultWithExpectedRefusal } from "@/lib/errors/query-result";
import {
  notifyUserError,
  notifyUserProblem,
  reportUserVisibleError,
} from "@/lib/errors/user-toast";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { readUnlessOffline, subscribeQueryCacheKey } from "@/lib/react-query";
import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  invoiceByIdOptions,
  invoicesKeys,
} from "@/lib/workspaces/queries/invoices";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";

type InvoiceEndpoint = ReturnType<ReturnType<typeof api.invoices>>;

export type InvoiceTransitionAction = Exclude<
  Parameters<InvoiceEndpoint["transition"]["post"]>[0]["action"],
  "finalize_with_payment_instruction"
>;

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
  /** The `updatedAt` of the invoice the person decided on, once it was read. */
  seenVersion?: string | undefined;
  confirmPaymentInstruction?: InvoicePaymentInstruction | undefined;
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

type ReadCurrentInvoiceOptions = {
  queryClient: QueryClient;
  grant: BillingReadGrant;
  workspaceId: string;
  invoiceId: string;
};

/** Reads the invoice as it is now, past the cache and any earlier read. */
export const readCurrentInvoice = async ({
  queryClient,
  grant,
  workspaceId,
  invoiceId,
}: ReadCurrentInvoiceOptions): Promise<InvoiceDetail> => {
  await settleInvoiceReads(queryClient, workspaceId, invoiceId);
  return await readUnlessOffline(
    async () =>
      await queryClient.query({
        ...invoiceByIdOptions(grant, { workspaceId, invoiceId }),
        staleTime: 0,
      }),
  );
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
  grant: BillingReadGrant;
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
  grant,
  target: { workspaceId, invoiceId, action },
  report,
}: ReportWhenUndoneOptions) => {
  const { queryKey } = invoiceByIdOptions(grant, { workspaceId, invoiceId });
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
  /** An unclear reply is answered by reading the invoice. */
  grant: BillingReadGrant;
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
  grant,
  onFoundUndone,
  ...target
}: TransitionInvoiceOptions): Promise<InvoiceTransitionOutcome> => {
  const { workspaceId, invoiceId, action, seenVersion } = target;
  const reply = await queryResultWithExpectedRefusal({
    run: async () =>
      await invokeCapability("invoices.transition", async (request) =>
        unwrapApiResponse(
          await api
            .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })({
              invoiceId: toSafeId<"invoice">(invoiceId),
            })
            .transition.post(
              {
                action:
                  target.confirmPaymentInstruction === undefined
                    ? action
                    : "finalize_with_payment_instruction",
                expectedUpdatedAt: seenVersion,
                ...(target.confirmPaymentInstruction === undefined
                  ? {}
                  : {
                      confirmPaymentInstruction: {
                        method: target.confirmPaymentInstruction,
                        xml: "unavailable",
                      },
                    }),
              },
              request,
            ),
        ),
      ),
    // A changed invoice is read again, so the next decision is on what it is.
    isExpectedRefusal: (error): error is APIError =>
      leavesStatusOpen(error) || isVersionConflict(error),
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
  await settleInvoiceReads(queryClient, workspaceId, invoiceId);
  const { queryKey } = invoiceByIdOptions(grant, { workspaceId, invoiceId });
  const answers = () => queryClient.getQueryState(queryKey)?.dataUpdateCount;
  const answersBefore = answers();
  const read = await Result.tryPromise({
    try: async () =>
      await readCurrentInvoice({
        queryClient,
        grant,
        workspaceId,
        invoiceId,
      }),
    catch: (cause) => cause,
  });
  // The answer can arrive just as the connection goes: it counts, and
  // `reportWhenUndone` would wait for another.
  const arrived =
    answers() === answersBefore
      ? undefined
      : queryClient.getQueryData(queryKey);
  const invoice = Result.isOk(read) ? read.value : arrived;
  if (invoice === undefined) {
    if (Result.isError(read)) {
      reportUserVisibleError(read.error, undefined, undefined);
    }
    reportWhenUndone({
      queryClient,
      grant,
      target,
      report: () => onFoundUndone(error),
    });
    return {
      type: "unconfirmed",
      lastReadAt: invoiceLastReadAt(queryClient, workspaceId, invoiceId),
    };
  }
  return hasReached(action, invoice)
    ? { type: "applied", invoice }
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
  if (outcome.type === "unconfirmed") {
    return { type: "unconfirmed" };
  }
  return outcome.type === "applied_unread" &&
    "action" in outcome &&
    isTransitionAction(outcome.action)
    ? { type: "applied_unread", action: outcome.action }
    : null;
};

/** The invoice's own query, which the caller already observes. */
type InvoiceRead = {
  data:
    | Pick<
        InvoiceDetail,
        | "updatedAt"
        | "paymentInstruction"
        | "buyerName"
        | "totalAmount"
        | "currency"
      >
    | undefined;
  dataUpdatedAt: number;
  error: unknown;
  isFetching: boolean;
  isRefetchError: boolean;
  refetch: () => Promise<unknown>;
};

/** A cancelled read ended early; it says nothing about the invoice. */
const isReadFailed = ({ error, isRefetchError }: InvoiceRead): boolean =>
  isRefetchError && !(error instanceof CancelledError);

/** The shown invoice may predate the last transition. */
type UnreadTransitionState =
  | { type: "unconfirmed" }
  /** The change went through, but the shown invoice does not have it yet. */
  | { type: "applied_unread"; action: InvoiceTransitionAction };

type InvoiceTransitionState =
  | { type: "idle" }
  /** The action is null when another view of the invoice started it. */
  | { type: "running"; action: InvoiceTransitionAction | null }
  /** The last read failed, so the shown amounts and status may be old. */
  | { type: "read_failed" }
  | UnreadTransitionState;

type InvoiceTransitionResult =
  | InvoiceTransitionOutcome
  /** The API named why it refused. */
  | { type: "refused"; error: unknown }
  /** Another change is running, or the invoice as it is now was not read. */
  | { type: "not_started" };

type InvoiceTransitionRunOptions = {
  /** Who says why a change did not happen: a toast, or the open dialog. */
  errorOwner: "toast" | "dialog";
  /** The version the person decided on, where it was shown earlier. */
  seenVersion?: string | undefined;
  confirmPaymentInstruction?: InvoicePaymentInstruction | undefined;
};

export type InvoiceTransition = {
  paymentReview:
    | (Pick<
        InvoiceDetail,
        "buyerName" | "totalAmount" | "currency" | "updatedAt"
      > & {
        method: InvoicePaymentInstruction;
      })
    | null;
  state: InvoiceTransitionState;
  /** The version of the shown invoice; undefined before it was read. */
  version: string | undefined;
  /** Whether the shown invoice is known to be old and is being read again. */
  isOutdated: boolean;
  /** Never rejects: the result names a failure. */
  run: (
    action: InvoiceTransitionAction,
    options: InvoiceTransitionRunOptions,
  ) => Promise<InvoiceTransitionResult>;
  check: { pending: boolean; run: () => void };
};

type UseInvoiceTransitionOptions = {
  grant: BillingReadGrant;
  workspaceId: string;
  invoiceId: string;
  read: InvoiceRead;
};

/**
 * The status actions of one invoice. One runs at a time, across every view of
 * the invoice, and none runs until the invoice was read after the last, or
 * while its last read failed. Buttons
 * render through `InvoiceTransitionButton`, which shows this state.
 */
export const useInvoiceTransition = ({
  grant,
  workspaceId,
  invoiceId,
  read,
}: UseInvoiceTransitionOptions): InvoiceTransition => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const mutationKey = [
    ...invoicesKeys.byId(workspaceId, invoiceId),
    "transition",
  ];
  const isRunning = useIsMutating({ mutationKey }) > 0;
  const notifyFailed = (error: unknown) => {
    if (isVersionConflict(error)) {
      notifyUserProblem("expected", t("billing.invoices.changedMeanwhile"));
      return;
    }
    notifyUserError(error, t("common.somethingWentWrong"));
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
        grant,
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
    filters: { mutationKey },
    select: ({ data }) => data,
  }).at(-1);

  const own =
    mutation.variables?.invoiceId === invoiceId ? mutation : undefined;
  const unread = unreadStateOf(lastOutcome, read.dataUpdatedAt);
  const readFailed = isReadFailed(read);
  const detailKey = invoicesKeys.byId(workspaceId, invoiceId);
  // A write here or elsewhere marks the invoice as old until it is read again.
  const isInvalidated = useSyncExternalStore(
    (onStoreChange) =>
      subscribeQueryCacheKey({
        queryClient,
        queryKey: detailKey,
        exact: true,
        onStoreChange,
      }),
    () => queryClient.getQueryState(detailKey)?.isInvalidated === true,
  );
  const version = read.data?.updatedAt;
  let state: InvoiceTransitionState =
    unread ?? (readFailed ? { type: "read_failed" } : { type: "idle" });
  if (isRunning) {
    state = {
      type: "running",
      action: own?.isPending === true ? own.variables.action : null,
    };
  }

  return {
    state,
    version,
    paymentReview: read.data?.paymentInstruction
      ? {
          method: read.data.paymentInstruction,
          updatedAt: read.data.updatedAt,
          buyerName: read.data.buyerName,
          totalAmount: read.data.totalAmount,
          currency: read.data.currency,
        }
      : null,
    isOutdated: isInvalidated && read.isFetching,
    run: async (
      action,
      { errorOwner, seenVersion = version, confirmPaymentInstruction },
    ) => {
      // The rendered state trails a second press; the cache does not.
      if (
        unread !== null ||
        readFailed ||
        queryClient.isMutating({ mutationKey }) > 0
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
            seenVersion,
            confirmPaymentInstruction,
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

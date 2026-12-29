import { useRef, useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { Result } from "better-result";

import { Temporal } from "@stll/time";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import type { ClauseParagraph } from "@/components/templates/clause-editor-types";
import { useTimedSave } from "@/hooks/use-timed-save";
import { getAnalytics } from "@/lib/analytics/provider";
import { APIError } from "@/lib/errors/api";

import {
  bodyKey,
  type ClauseEditorReviewStatus,
} from "./clause-ai-tracked-changes";
import {
  clauseFieldsScopeId,
  type ClauseRevision,
  type ClauseVersion,
} from "./use-clause-mutations";

const ERROR_CAPTURE = {
  report: {
    fingerprintKey: "useClauseBodySave:cause",
    scope: { type: "handler", handlerId: "useClauseBodySave:cause" },
  },
  ack: {
    fingerprintKey: "useClauseBodySave.acknowledged:cause",
    scope: {
      type: "handler",
      handlerId: "useClauseBodySave.acknowledged:cause",
    },
  },
} as const;

export type ClauseBodyWrite = {
  body: ClauseParagraph[];
  expectedBody: ClauseParagraph[];
  expectedUpdatedAt: string;
  snapshotVersion?: boolean;
};

type BodyConflict =
  | { status: "none" }
  | {
      status: "choice";
      head: ClauseRevision;
      latest?: ClauseRevision;
      busy?: boolean;
    };
type ClauseBodySaveOptions = {
  clauseId: string;
  initialHead: ClauseRevision;
  version: ClauseVersion;
  persist: (write: ClauseBodyWrite) => Promise<ClauseRevision>;
  readHead?: (() => Promise<ClauseRevision>) | undefined;
  onError: (error: unknown) => void;
  onPersisted?: ((body: ClauseParagraph[]) => void) | undefined;
};

const useClauseReviewGate = (getBodyKey: () => string) => {
  const [reviewStatus, setReviewStatus] =
    useState<ClauseEditorReviewStatus>("resolved");
  const reviewActivity = useRef<"pending" | "resolved">("resolved");
  const requiredReviewKey = useRef<string | null>(null);
  const syncReview = () => {
    if (reviewActivity.current === "pending") {
      setReviewStatus("pending");
      return;
    }
    setReviewStatus(
      requiredReviewKey.current === null ? "resolved" : "persisting",
    );
  };
  const onReviewStatusChange = (status: ClauseEditorReviewStatus) => {
    reviewActivity.current = status === "pending" ? "pending" : "resolved";
    if (status === "persisting" && requiredReviewKey.current === null) {
      requiredReviewKey.current = getBodyKey();
    }
    syncReview();
  };
  return {
    reviewStatus,
    onReviewStatusChange,
    isBlocked: () =>
      reviewActivity.current === "pending" ||
      requiredReviewKey.current !== null,
    adopt: () => {
      requiredReviewKey.current = null;
      syncReview();
    },
    acknowledge: (next: ClauseParagraph[]) => {
      if (requiredReviewKey.current !== bodyKey(next)) {
        return;
      }
      requiredReviewKey.current = null;
      syncReview();
    },
    change: (next: ClauseParagraph[]) => {
      if (requiredReviewKey.current !== null) {
        requiredReviewKey.current = bodyKey(next);
      }
    },
    resolve: (next: ClauseParagraph[]) => {
      reviewActivity.current = "resolved";
      requiredReviewKey.current = bodyKey(next);
      syncReview();
    },
  };
};

type ClauseBodyQueueOptions = {
  clauseId: string;
  initialHead: ClauseRevision;
  reconcile: (head: ClauseRevision) => void;
  report: (error: unknown) => void;
};
const useClauseBodyQueue = ({
  clauseId,
  initialHead,
  reconcile,
  report,
}: ClauseBodyQueueOptions) => {
  // Take the revision inside the same mutation scope as a rename or field
  // save, and hold the turn until acknowledgement or conflict recovery.
  const { mutateAsync: run } = useMutation({
    scope: { id: clauseFieldsScopeId(clauseId) },
    networkMode: "always",
    retry: false,
    mutationFn: async (operation: () => Promise<boolean>) => await operation(),
  });
  const lastBodySucceeded = useRef(true);
  const pending = useRef(0);
  const observedKey = useRef(bodyKey(initialHead.body));
  const deferredHead = useRef<ClauseRevision | null>(null);
  const queuedAcknowledgements = useRef(new Set<string>());
  // Query deliveries feed the imperative save owner; an active write retains
  // its precondition until acknowledgement before reconciling that delivery.
  useExternalSyncEffect(() => {
    const key = bodyKey(initialHead.body);
    if (key === observedKey.current) {
      return;
    }
    observedKey.current = key;
    if (pending.current > 0) {
      if (queuedAcknowledgements.current.has(key)) {
        return;
      }
      deferredHead.current = initialHead;
      return;
    }
    reconcile(initialHead);
  }, [initialHead, reconcile]);

  const enqueue = async (
    operation: (previousSucceeded: boolean) => Promise<boolean>,
  ) => {
    pending.current += 1;
    return run(async () => {
      const result = await Result.tryPromise(async () =>
        operation(lastBodySucceeded.current),
      );
      pending.current -= 1;
      if (pending.current === 0 && deferredHead.current !== null) {
        const head = deferredHead.current;
        deferredHead.current = null;
        if (!queuedAcknowledgements.current.has(bodyKey(head.body))) {
          reconcile(head);
        }
      }
      if (pending.current === 0) {
        queuedAcknowledgements.current.clear();
      }
      lastBodySucceeded.current = result.isOk() && result.value;
      if (result.isErr()) {
        report(result.error.cause);
        return false;
      }
      return result.value;
    });
  };
  return {
    enqueue,
    hasPending: () => pending.current > 0,
    // A successful conflict read supersedes earlier queued deliveries. A
    // fresher delivery may also have arrived while that read was in flight.
    recovered: (head: ClauseRevision) => {
      const delivery = deferredHead.current;
      deferredHead.current = null;
      return delivery &&
        Temporal.Instant.compare(delivery.updatedAt, head.updatedAt) > 0
        ? delivery
        : head;
    },
    acknowledge: (next: ClauseParagraph[]) => {
      if (pending.current > 0) {
        queuedAcknowledgements.current.add(bodyKey(next));
      }
    },
  };
};

type ClauseBodyTransportOptions = Pick<
  ClauseBodySaveOptions,
  "persist" | "readHead"
> & {
  getLive: () => ClauseParagraph[];
  getPersisted: () => ClauseRevision;
  hasConflict: () => boolean;
  acknowledged: (head: ClauseRevision, external?: boolean) => void;
  clearConflict: () => void;
  choose: (head: ClauseRevision) => void;
  reconcile: (head: ClauseRevision) => void;
  report: (error: unknown) => void;
};
const useClauseBodyTransport = ({
  persist,
  readHead,
  getLive,
  getPersisted,
  hasConflict,
  acknowledged,
  clearConflict,
  choose,
  reconcile,
  report,
}: ClauseBodyTransportOptions) => {
  const recoverConflict = useLatestCallback(async () => {
    if (!readHead) {
      return;
    }
    const fetched = await Result.tryPromise(readHead);
    if (fetched.isErr()) {
      report(fetched.error.cause);
      return;
    }
    const head = fetched.value;
    if (bodyKey(head.body) === bodyKey(getLive())) {
      acknowledged(head, true);
      clearConflict();
      return;
    }
    if (hasConflict()) {
      choose(head);
      return;
    }
    reconcile(head);
  });
  const write = useLatestCallback(
    async (
      next: ClauseParagraph[],
      snapshotVersion?: boolean,
      pinned?: ClauseRevision,
    ) => {
      if (hasConflict() && pinned === undefined) {
        return false;
      }
      const base = pinned ?? getPersisted();
      const result = await Result.tryPromise(async () =>
        persist({
          body: next,
          expectedBody: base.body,
          expectedUpdatedAt: base.updatedAt,
          ...(snapshotVersion ? { snapshotVersion: true } : {}),
        }),
      );
      if (result.isErr()) {
        const error = result.error.cause;
        const isConflict = APIError.is(error) && error.status === 409;
        if (isConflict && readHead !== undefined) {
          await recoverConflict();
          return false;
        }
        report(error);
        return false;
      }
      if (pinned) {
        clearConflict();
      }
      acknowledged(result.value, pinned !== undefined);
      return true;
    },
  );
  const storeIfChanged = useLatestCallback(async (body: ClauseParagraph[]) => {
    if (hasConflict()) {
      return false;
    }
    const head = getPersisted();
    if (bodyKey(head.body) === bodyKey(body)) {
      acknowledged(head);
      return true;
    }
    return await write(body);
  });
  return { write, storeIfChanged, recoverConflict };
};

const useClauseReconciliation = (
  version: ClauseVersion,
  getLive: () => ClauseParagraph[],
) => {
  const [conflict, setConflict] = useState<BodyConflict>({ status: "none" });
  const conflictRef = useRef<BodyConflict>({ status: "none" });
  const update = (next: BodyConflict) => {
    conflictRef.current = next;
    setConflict(next);
  };
  const clearConflict = () => update({ status: "none" });
  const receive = (
    head: ClauseRevision,
    adopt: (head: ClauseRevision) => void,
  ) => {
    // Keep a pending choice bound to the revision that raised it.
    if (conflictRef.current.status === "choice") {
      update({ ...conflictRef.current, latest: head });
      return;
    }
    const base = version.read();
    if (
      head.updatedAt === base.updatedAt &&
      bodyKey(head.body) === bodyKey(base.body)
    ) {
      return;
    }
    if (bodyKey(getLive()) === bodyKey(base.body)) {
      adopt(head);
      return;
    }
    update({ status: "choice", head });
  };
  const choose = (head: ClauseRevision) => update({ status: "choice", head });
  const keep = async (save: (revision: ClauseRevision) => Promise<boolean>) => {
    const current = conflictRef.current;
    if (current.status !== "choice" || current.busy) {
      return false;
    }
    update({ ...current, busy: true });
    return save(current.head).finally(() => {
      const pending = conflictRef.current;
      if (pending.status === "choice" && pending.busy) {
        update({ ...pending, busy: false });
      }
    });
  };
  const take = (adopt: (head: ClauseRevision) => void) => {
    if (conflictRef.current.status !== "choice" || conflictRef.current.busy) {
      return;
    }
    const { head, latest } = conflictRef.current;
    if (
      latest &&
      (latest.updatedAt !== head.updatedAt ||
        bodyKey(latest.body) !== bodyKey(head.body))
    ) {
      update({ status: "choice", head: latest });
      return;
    }
    adopt(head);
  };
  return { conflict, conflictRef, clearConflict, receive, take, choose, keep };
};

const notifyObserver = (
  kind: keyof typeof ERROR_CAPTURE,
  notify: () => void,
) => {
  const notified = Result.try(notify);
  if (notified.isErr()) {
    getAnalytics().captureError(notified.error.cause, ERROR_CAPTURE[kind]);
  }
};

/** Head acknowledgements, version publication and review persistence share
 * one FIFO. External editor reseeds never count as local edits. */
export const useClauseBodySave = ({
  clauseId,
  initialHead,
  version,
  persist,
  readHead,
  onError,
  onPersisted,
}: ClauseBodySaveOptions) => {
  const [body, setBody] = useState(initialHead.body);
  const [dirty, setDirty] = useState(false);
  const live = useRef({ body: initialHead.body, revision: 0 });
  const versionKey = useRef(bodyKey(initialHead.body));
  const review = useClauseReviewGate(() => bodyKey(live.current.body));
  const { conflict, conflictRef, clearConflict, receive, take, choose, keep } =
    useClauseReconciliation(version, () => live.current.body);
  const adopt = (head: ClauseRevision, published = false) => {
    const wasDirty = bodyKey(live.current.body) !== versionKey.current;
    version.acknowledge(head, true);
    live.current = { body: head.body, revision: live.current.revision + 1 };
    setBody(head.body);
    if (published || !wasDirty) {
      versionKey.current = bodyKey(head.body);
    }
    setDirty(bodyKey(head.body) !== versionKey.current);
    review.adopt();
    clearConflict();
  };
  const reconcile = useLatestCallback((head: ClauseRevision) =>
    receive(head, adopt),
  );
  const report = useLatestCallback((error: unknown) => {
    notifyObserver("report", () => onError(error));
  });
  const queue = useClauseBodyQueue({
    clauseId,
    initialHead,
    reconcile,
    report,
  });
  const { enqueue } = queue;
  const acknowledged = (head: ClauseRevision, external = false) => {
    version.acknowledge(head, external);
    const next = head.body;
    queue.acknowledge(next);
    review.acknowledge(next);
    notifyObserver("ack", () => onPersisted?.(next));
  };
  const { write, storeIfChanged, recoverConflict } = useClauseBodyTransport({
    persist,
    readHead: readHead
      ? async () => queue.recovered(await readHead())
      : undefined,
    getLive: () => live.current.body,
    getPersisted: version.read,
    hasConflict: () => conflictRef.current.status === "choice",
    acknowledged,
    clearConflict,
    choose,
    reconcile,
    report,
  });
  const storeBody = useLatestCallback(
    async (captured: typeof live.current) =>
      await enqueue(
        async () =>
          // A restore or a later edit may have replaced this body while waiting.
          captured.revision !== live.current.revision ||
          (await storeIfChanged(captured.body)),
      ),
  );
  const flush = useLatestCallback(async () => {
    const captured = live.current;
    return (
      (await storeBody(captured)) && live.current.revision === captured.revision
    );
  });
  const debouncedSave = useTimedSave({
    save: async () => await storeBody(live.current),
    waitMs: 1200,
    // Publication and conflict choices can cancel the timer and settle separately.
    stillUnsaved: () =>
      bodyKey(live.current.body) !== bodyKey(version.read().body),
  });
  const change = (next: ClauseParagraph[]) => {
    if (bodyKey(next) === bodyKey(live.current.body)) {
      return;
    }
    live.current = { body: next, revision: live.current.revision + 1 };
    setBody(next);
    setDirty(bodyKey(next) !== versionKey.current);
    review.change(next);
    if (conflictRef.current.status === "none") {
      debouncedSave();
    }
  };
  const snapshot = async () => {
    if (review.isBlocked()) {
      return false;
    }
    debouncedSave.cancel();
    const captured = live.current;
    const joinsPending = queue.hasPending();
    return enqueue(async (previousSucceeded) => {
      if (joinsPending && !previousSucceeded) {
        return false;
      }
      if (!(await write(captured.body, true))) {
        return false;
      }
      versionKey.current = bodyKey(captured.body);
      setDirty(bodyKey(live.current.body) !== versionKey.current);
      return true;
    }).then(
      (saved) => saved && bodyKey(live.current.body) === bodyKey(captured.body),
    );
  };
  const sequenceHead = async (
    operation: (base: ClauseRevision) => Promise<ClauseRevision>,
    source: "restore" | "promotion" = "restore",
  ) => {
    debouncedSave.cancel();
    const captured = live.current;
    const joinsPending = queue.hasPending();
    return enqueue(async (previousSucceeded) => {
      if (
        (joinsPending && !previousSucceeded) ||
        conflictRef.current.status === "choice"
      ) {
        return false;
      }
      if (
        bodyKey(version.read().body) !== bodyKey(captured.body) &&
        !(await write(captured.body))
      ) {
        return false;
      }
      const result = await Result.tryPromise(async () =>
        operation(version.read()),
      );
      if (result.isErr()) {
        const error = result.error.cause;
        const isConflict = APIError.is(error) && error.status === 409;
        if (isConflict && readHead !== undefined) {
          await recoverConflict();
        } else {
          report(error);
        }
        return false;
      }
      acknowledged(result.value, source === "restore");
      versionKey.current = bodyKey(result.value.body);
      if (live.current.revision === captured.revision) {
        adopt(result.value, true);
      } else {
        setDirty(bodyKey(live.current.body) !== versionKey.current);
      }
      return true;
    });
  };
  const resolveReview = async (next: ClauseParagraph[]) => {
    review.resolve(next);
    change(next);
    debouncedSave.cancel();
    return flush();
  };
  const keepMine = async () =>
    keep(async (pinned) => {
      debouncedSave.cancel();
      const captured = live.current;
      const saved = await enqueue(async () =>
        write(captured.body, false, pinned),
      );
      if (saved && captured.revision !== live.current.revision) {
        debouncedSave();
      }
      return saved;
    });
  const takeTheirs = () =>
    take((head) => {
      debouncedSave.cancel();
      adopt(head, true);
    });
  return {
    body,
    dirty,
    conflict,
    reviewStatus: review.reviewStatus,
    change,
    flush,
    snapshot,
    sequenceHead,
    onReviewStatusChange: review.onReviewStatusChange,
    resolveReview,
    keepMine,
    takeTheirs,
  };
};

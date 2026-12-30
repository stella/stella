import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import type {
  CreateAnnotationInput,
  UpdateAnnotationInput,
} from "@/components/legal-reader/annotations/annotation-types";
import {
  claimGuestAnnotations,
  createGuestAnnotation,
  deleteGuestAnnotation,
  EMPTY_GUEST_ANNOTATION_STORE,
  GUEST_ANNOTATIONS_MAX_ITEMS,
  guestAnnotationRows,
  guestAnnotationsOnTarget,
  readGuestAnnotationStore,
  updateGuestAnnotation,
  uploadClaimedGuestAnnotations,
  writeGuestAnnotationStore,
} from "@/components/legal-reader/annotations/guest-annotation-store.logic";
import type { GuestAnnotation } from "@/components/legal-reader/annotations/guest-annotation-store.logic";
import type { ReaderAnnotationWrites } from "@/components/legal-reader/annotations/reader-annotation-history.logic";
import { readerAnnotationTargetKey } from "@/components/legal-reader/annotations/reader-annotation-target";
import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import {
  isUnavailableReaderAnnotation,
  readableReaderAnnotations,
  readerAnnotationKeys,
  readerAnnotationsOptions,
} from "@/components/legal-reader/annotations/reader-annotations-query";
import type {
  ListedReaderAnnotation,
  ReaderAnnotation,
  UnavailableReaderAnnotation,
} from "@/components/legal-reader/annotations/reader-annotations-query";
import {
  pendingReaderAnnotationRows,
  useOptimisticMarkMutations,
} from "@/components/legal-reader/annotations/use-optimistic-annotation-mutations";
import { useReaderAnnotationHistory } from "@/components/legal-reader/annotations/use-reader-annotation-history";
import type { ReaderAnnotationController } from "@/components/legal-reader/annotations/use-reader-annotation-history";
import { useSessionStorage } from "@/hooks/use-session-storage";
import { SIGNED_OUT_QUERY_OWNER } from "@/lib/account/auth-query-owner";
import {
  isCurrentStorageOwner,
  storageOwner,
} from "@/lib/account/user-scoped-storage";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { createUuid } from "@/lib/uuid";

/** Guest migration is bounded so signing in never opens a request flood. */
const GUEST_ANNOTATION_MIGRATION_CONCURRENCY = 4;

/** Posts one guest mark to the signed-in account under its own request id. */
const uploadGuestAnnotation = async (
  item: GuestAnnotation,
  request: IdempotentRequest,
): Promise<Result<void, Error>> =>
  await Result.tryPromise(async () => {
    const response = await api.reader.annotations.post(
      {
        ...item.input,
        requestId: toSafeId<"legalReaderAnnotation">(item.requestId),
        targetId: item.targetId,
        targetType: item.targetType,
      },
      request,
    );
    unwrapApiResponse(response);
  });

const useGuestAnnotationUpload = () => {
  const submitIntent = useIdempotentSubmit();
  return useLatestCallback(
    async (item: GuestAnnotation) =>
      await submitIntent.run({
        operation: "reader.annotations.migrate",
        body: item,
        send: uploadGuestAnnotation,
      }),
  );
};

/** One failure per mark, grouped by the kind of document it was made on. */
const captureGuestMigrationFailure = (
  item: GuestAnnotation,
  error: Error,
): void => {
  getAnalytics().captureError(error, {
    fingerprintKey: "useReaderAnnotations.operation:failure",
    scope: {
      type: "handler",
      handlerId: `reader-annotations.guest.${item.targetType}.migrate`,
    },
    context: {
      operation: "legal-reader.guest-annotation.migrate",
      type: "detached",
    },
  });
};

/** The tab could not claim the guest marks for the signed-in account. */
const captureGuestClaimFailure = (error: Error): void => {
  getAnalytics().captureError(error, {
    fingerprintKey: "useReaderAnnotations.claim:failure",
    scope: { type: "handler", handlerId: "reader-annotations.guest.claim" },
    context: {
      operation: "legal-reader.guest-annotation.migrate",
      type: "detached",
    },
  });
};

type ReaderAnnotations = {
  annotations: readonly ReaderAnnotation[];
  controller: ReaderAnnotationController;
  /** Marks this tab holds that no account owns yet. */
  guestCount: number;
  mode: "authenticated" | "guest";
  /** Marks whose words the server could not give just now. */
  unavailable: readonly UnavailableReaderAnnotation[];
};

const listedMarks = (listed: readonly ListedReaderAnnotation[]) => ({
  annotations: readableReaderAnnotations(listed),
  unavailable: listed.filter(isUnavailableReaderAnnotation),
});

const annotationRoute = (id: string) =>
  api.reader.annotations({
    annotationId: toSafeId<"legalReaderAnnotation">(id),
  });

/**
 * The reader's marks on the document on screen, with the three ways to change
 * them. One hook for both corpora and both kinds of reader: with an account
 * every change lands in the cache at once so the text answers the reader's
 * hand and is then refetched, because the server is the one that knows what a
 * colleague shared meanwhile; without one the marks live in this tab until
 * the reader creates an account, when they are posted and cleared.
 */
export const useReaderAnnotations = (
  target: ReaderAnnotationTarget,
): ReaderAnnotations => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useMaybeAuthenticatedUser();
  const storage = useSessionStorage();
  const [localStore, setStore] = useState(EMPTY_GUEST_ANNOTATION_STORE);
  const submitIntent = useIdempotentSubmit();
  const migrateAnnotation = useGuestAnnotationUpload();
  const targetKey = readerAnnotationTargetKey(target);

  const annotationsQuery = readerAnnotationsOptions({
    activeOrganizationId: user?.activeOrganizationId ?? "",
    userId: user?.id ?? SIGNED_OUT_QUERY_OWNER,
    ...targetKey,
  });
  const queryKey = annotationsQuery.queryKey;
  const dataQuery = useQuery({ ...annotationsQuery, enabled: user !== null });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, `useReaderAnnotations.${target.type}:query`);
  const data = dataView.type === "items" ? dataView.items : undefined;

  const listed = optionalArray(data);

  const { create, remove, update } = useOptimisticMarkMutations({
    deleteErrorOwner: "toast",
    handlerId: `reader-annotations.${target.type}`,
    create: async (input: CreateAnnotationInput) => {
      const response = await submitIntent.run({
        operation: "reader.annotations.create",
        body: { ...input, ...targetKey },
        send: api.reader.annotations.post,
      });
      return unwrapApiResponse(response);
    },
    pendingRows: pendingReaderAnnotationRows,
    queryKey,
    remove: async (id: string) =>
      unwrapApiResponse(await annotationRoute(id).delete()),
    update: async ({
      id,
      ...change
    }: UpdateAnnotationInput & { expectedUpdatedAt: string }) =>
      unwrapApiResponse(await annotationRoute(id).patch(change)),
  });

  // Whatever this tab still holds from before the reader had an account.
  const guestStore =
    storage !== null && localStore === EMPTY_GUEST_ANNOTATION_STORE
      ? readGuestAnnotationStore(storage)
      : localStore;

  const signedIn = user !== null;
  useExternalSyncEffect(() => {
    if (!signedIn || storage === null) {
      return;
    }
    const migrationOwner = storageOwner();
    if (migrationOwner.kind !== "user") {
      return;
    }
    // Claimed under this account first: a sign-out mid-upload then leaves the
    // rest waiting for its next sign-in in this tab.
    const claimed = claimGuestAnnotations(storage, migrationOwner);
    if (Result.isError(claimed)) {
      captureGuestClaimFailure(claimed.error);

      notifyUserError(
        claimed.error,
        t("legalReader.annotations.guestMigrationFailed"),
      );
      return;
    }
    const { items } = claimed.value;
    if (items.length === 0) {
      return;
    }
    detached(
      (async () => {
        const results = await uploadClaimedGuestAnnotations({
          isCurrentOwner: () => isCurrentStorageOwner(migrationOwner),
          items,
          limit: GUEST_ANNOTATION_MIGRATION_CONCURRENCY,
          owner: migrationOwner,
          storage,
          upload: migrateAnnotation,
        });
        for (const [index, result] of results.entries()) {
          const item = items[index];
          if (Result.isError(result) && item !== undefined) {
            captureGuestMigrationFailure(item, result.error);
          }
        }
        if (!isCurrentStorageOwner(migrationOwner)) {
          return;
        }
        setStore(readGuestAnnotationStore(storage));
        await queryClient.invalidateQueries({
          queryKey: readerAnnotationKeys.all,
        });
        const failed = results.find((result) => result.status === "error");
        if (failed) {
          notifyUserError(
            failed.error,
            t("legalReader.annotations.guestMigrationFailed"),
          );
          return;
        }
        stellaToast.add({
          title: t("legalReader.annotations.guestMigrationComplete"),
          type: "success",
        });
      })(),
      "legal-reader.migrate-guest-annotations",
    );
  }, [migrateAnnotation, queryClient, signedIn, storage, t]);

  // The tab's marks as they are now, not as this render saw them: a step
  // taken right after another reads what that one left.
  const currentGuestStore = () =>
    storage === null ? guestStore : readGuestAnnotationStore(storage);

  const commit = (
    next: typeof guestStore,
    action: GuestAnnotationAction,
  ): Result<void, Error> => {
    const persisted = persistGuestAnnotationStore({
      action,
      next,
      storage,
      unavailableMessage: t("legalReader.annotations.guestStorageUnavailable"),
      targetType: target.type,
    });
    if (Result.isOk(persisted)) {
      setStore(next);
    }
    return persisted;
  };

  const guestWrites: ReaderAnnotationWrites = {
    // This tab holds the words of its own marks.
    unavailableIds: () => [],
    create: async (input: CreateAnnotationInput) => {
      const before = currentGuestStore();
      if (before.items.length >= GUEST_ANNOTATIONS_MAX_ITEMS) {
        notifyUserProblem(
          "expected",
          t("legalReader.annotations.guestLimitReached", {
            count: GUEST_ANNOTATIONS_MAX_ITEMS,
          }),
        );
        return Result.err(
          new ClientOperationError({
            action: "create-guest-reader-annotation",
            message: "Guest annotation limit reached",
          }),
        );
      }
      const next = createGuestAnnotation({
        input,
        newId: createUuid,
        now: new Date(Temporal.Now.instant().epochMilliseconds),
        store: before,
        target: targetKey,
      });
      const created = optionalArray(next.items.at(-1)?.rowIds);
      return await Promise.resolve(commit(next, "create").map(() => created));
    },
    remove: async (id: string) =>
      await Promise.resolve(
        commit(deleteGuestAnnotation(currentGuestStore(), id), "delete"),
      ),
    rows: () =>
      guestAnnotationRows({
        authorName: t("common.you"),
        store: currentGuestStore(),
        target: targetKey,
      }),
    update: async (input: UpdateAnnotationInput) =>
      await Promise.resolve(
        commit(updateGuestAnnotation(currentGuestStore(), input), "update"),
      ),
  };

  const controller = useReaderAnnotationHistory({
    scope: readerAnnotationHistoryScope(user, targetKey),
    writes:
      user === null
        ? guestWrites
        : accountAnnotationWrites({
            mutations: { create, remove, update },
            openedRows: listed,
            // The cache, not this render: it already holds what a write just
            // stored.
            listed: () => optionalArray(queryClient.getQueryData(queryKey)),
          }),
  });

  if (user !== null) {
    return {
      ...listedMarks(listed),
      controller,
      guestCount: 0,
      mode: "authenticated",
    };
  }

  return {
    annotations: guestAnnotationRows({
      authorName: t("common.you"),
      store: guestStore,
      target: targetKey,
    }),
    controller,
    guestCount: guestAnnotationsOnTarget(guestStore, targetKey).length,
    mode: "guest",
    unavailable: [],
  };
};

type HistoryScopeUser = {
  id: string;
  activeOrganizationId?: string | null | undefined;
};

/** Steps belong to one document under one account: signing in, switching
 * organization or opening another document starts a fresh history. */
function readerAnnotationHistoryScope(
  user: HistoryScopeUser | null,
  targetKey: { targetId: string; targetType: string },
): string {
  return [
    user?.id ?? "guest",
    user?.activeOrganizationId ?? "",
    targetKey.targetType,
    targetKey.targetId,
  ].join(":");
}

type AccountAnnotationWritesOptions = {
  mutations: {
    create: (
      input: CreateAnnotationInput,
    ) => Promise<{ ids: readonly string[] }>;
    remove: (id: string) => Promise<unknown>;
    update: (
      input: UpdateAnnotationInput & { expectedUpdatedAt: string },
    ) => Promise<unknown>;
  };
  openedRows: readonly ListedReaderAnnotation[];
  listed: () => readonly ListedReaderAnnotation[];
};

/** A failed write has already rolled the cache back and told the reader why
 * (the mutations' error handler); the result only says whether it held. */
function accountAnnotationWrites({
  mutations: { create, remove, update },
  openedRows,
  listed,
}: AccountAnnotationWritesOptions): ReaderAnnotationWrites {
  return {
    create: async (input) =>
      (await Result.tryPromise(async () => create(input))).map(
        (created) => created.ids,
      ),
    remove: async (id) =>
      (await Result.tryPromise(async () => remove(id))).map(() => undefined),
    rows: () => readableReaderAnnotations(listed()),
    unavailableIds: () =>
      listed()
        .filter(isUnavailableReaderAnnotation)
        .map(({ id }) => id),
    update: async (input) => {
      const opened = openedRows.find((row) => row.id === input.id);
      if (!opened) {
        return Result.err(
          new ClientOperationError({
            action: "edit-reader-annotation",
            message: "Reopen the annotation before editing.",
          }),
        );
      }
      return (
        await Result.tryPromise(async () =>
          update({ ...input, expectedUpdatedAt: opened.updatedAt }),
        )
      ).map(() => undefined);
    },
  };
}

type GuestAnnotationAction = "create" | "delete" | "update";

type PersistGuestAnnotationStoreOptions = {
  action: GuestAnnotationAction;
  targetType: ReaderAnnotationTarget["type"];
  next: Parameters<typeof writeGuestAnnotationStore>[1];
  storage: Parameters<typeof writeGuestAnnotationStore>[0] | null;
  unavailableMessage: string;
};

/** Writes the tab's marks, telling the reader when the tab cannot keep them. */
function persistGuestAnnotationStore({
  action,
  targetType,
  next,
  storage,
  unavailableMessage,
}: PersistGuestAnnotationStoreOptions): Result<void, Error> {
  if (storage === null) {
    notifyUserProblem("reader-annotations", unavailableMessage);
    return Result.err(
      new ClientOperationError({
        action: `${action}-guest-reader-annotation`,
        message: "Guest annotation storage is unavailable",
      }),
    );
  }
  const stored = writeGuestAnnotationStore(storage, next);
  if (Result.isError(stored)) {
    getAnalytics().captureError(stored.error, {
      fingerprintKey: "useReaderAnnotations.commit:failure",
      scope: {
        type: "handler",
        handlerId: `reader-annotations.guest.${targetType}.${action}`,
      },
      context: {
        operation: `legal-reader.guest-annotation.${action}`,
        type: "detached",
      },
    });
    notifyUserError(stored.error, unavailableMessage);
    return Result.err(stored.error);
  }
  return Result.ok(undefined);
}

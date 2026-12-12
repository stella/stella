/**
 * useEditSession — manages the lifecycle of a browser DOCX editing session.
 *
 * Wraps the existing desktop-edit-session API endpoints:
 * open (acquire lock + presigned URL) → checkpoint (auto-save) → finalize / cancel.
 */

import { useCallback, useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import type { UnhandledException } from "better-result";
import { useDebouncedCallback } from "use-debounce";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { fetchWithTimeout } from "@stll/fetch";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { useLatest } from "@stll/ui/use-latest";

import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import type { APIError } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { selectStableArrayBuffer } from "@/lib/files/array-buffer-utils";
import { filesKeys } from "@/lib/files/queries";
import { toSafeId } from "@/lib/safe-id";
import { entitiesKeys } from "@/lib/workspaces/queries/entities";

import {
  resolveEditSessionFailure,
  resolveTakenOverSession,
} from "./use-edit-session.logic";
import type {
  CheckpointOutcome,
  EditSessionState,
} from "./use-edit-session.logic";

type FinalizeEditSessionResult =
  | {
      outcome: "finalized";
      entityId: string;
      fieldId: string;
      versionId: string;
      versionNumber: number;
    }
  | { outcome: "no_changes" };

type UseEditSessionOptions = {
  workspaceId: string;
  entityId: string;
  fieldId: string;
  propertyId: string;
  /** Already-rendered preview buffer, reused when the edit download matches it. */
  initialBuffer?: ArrayBuffer | undefined;
  /** Called after finalize succeeds (new version created). */
  onFinalized?: (result: FinalizeEditSessionResult) => void;
  /** Called after cancel/discard. */
  onCancelled?: () => void;
};

const CHECKPOINT_DEBOUNCE_MS = 5000;

type EditSessionReleaseContext = {
  workspaceId: string;
  entityId: string;
  propertyId: string;
};

/**
 * Releases the edit lock. A failure comes back as itself, so whoever tells the
 * person about it also decides how it is reported: a refused session asks them
 * to sign in, a dropped connection is a transient, nothing is reported twice.
 */
const releaseEditSession = async ({
  workspaceId,
  entityId,
  propertyId,
}: EditSessionReleaseContext): Promise<
  Result<void, APIError | UnhandledException>
> => {
  const result = await Result.tryPromise(async () => {
    const entitiesApi = api.entities({
      workspaceId: toSafeId<"workspace">(workspaceId),
    });

    const response = await entitiesApi["desktop-edit-sessions"].release.post({
      entityId: toSafeId<"entity">(entityId),
      propertyId: toSafeId<"property">(propertyId),
    });
    return response.error
      ? Result.err(toAPIError(response.error))
      : Result.ok();
  });

  return Result.flatten(result);
};

/**
 * Releases a lock nobody holds any more (the editor went away, or the file
 * never downloaded). Nobody waits on the answer, so a failure is reported here.
 */
const releaseAbandonedEditSession = async (
  context: EditSessionReleaseContext,
): Promise<void> => {
  const released = await releaseEditSession(context);
  if (Result.isError(released)) {
    getAnalytics().captureError(released.error, {
      fingerprintKey: "releaseEditSession:failure",
      scope: { type: "handler", handlerId: "releaseEditSession:failure" },
    });
  }
};

export const useEditSession = ({
  workspaceId,
  entityId,
  fieldId,
  propertyId,
  initialBuffer,
  onFinalized,
  onCancelled,
}: UseEditSessionOptions) => {
  const queryClient = useQueryClient();
  const [state, setState] = useState<EditSessionState>({ status: "idle" });
  const [isDirty, setIsDirty] = useState(false);
  const sessionRef = useRef<{
    fileName: string;
    sessionId: string;
    sessionToken: string;
  } | null>(null);
  const checkpointQueueRef = useRef<Promise<void> | null>(null);
  checkpointQueueRef.current ??= Promise.resolve();
  const releaseContextRef = useLatest({ workspaceId, entityId, propertyId });
  const isMountedRef = useRef(true);
  const isMounted = () => isMountedRef.current;

  useUnsavedWork({ surface: "docx-edit-session", guard: "unload", isDirty });

  const open = async (force?: boolean) => {
    const releaseContext: EditSessionReleaseContext = {
      workspaceId,
      entityId,
      propertyId,
    };
    setState({ status: "opening" });
    const entitiesApi = api.entities({
      workspaceId: toSafeId<"workspace">(workspaceId),
    });

    const response = await entitiesApi["desktop-edit-sessions"].open.post({
      entityId: toSafeId<"entity">(entityId),
      propertyId: toSafeId<"property">(propertyId),
      ...(force && { force }),
    });

    if (response.error) {
      if (!isMounted()) {
        return false;
      }
      setState(
        resolveEditSessionFailure({
          detail: userErrorMessage(response.error, "Failed to open DOCX."),
          hasUnsavedChanges: isDirty,
          source: "open",
          status: response.error.status,
        }),
      );
      return false;
    }

    const { sessionId, sessionToken, downloadUrl, fileName } = response.data;
    sessionRef.current = { fileName, sessionId, sessionToken };
    if (!isMounted()) {
      sessionRef.current = null;
      await releaseAbandonedEditSession(releaseContext);
      return false;
    }

    const fileResponse = await fetchWithTimeout(downloadUrl, {
      timeoutMs: 30_000,
    }).catch((error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "useEditSession.open:failure",
        scope: { type: "handler", handlerId: "useEditSession.open:failure" },
      });
      return null;
    });
    if (!fileResponse?.ok) {
      sessionRef.current = null;
      await releaseAbandonedEditSession(releaseContext);
      if (!isMounted()) {
        return false;
      }
      setState({
        status: "error",
        reason: "downloadFailed",
        source: "download",
      });
      return false;
    }

    if (!isMounted()) {
      sessionRef.current = null;
      await releaseAbandonedEditSession(releaseContext);
      return false;
    }

    const downloadedBuffer = await fileResponse.arrayBuffer();
    if (!isMounted()) {
      sessionRef.current = null;
      await releaseAbandonedEditSession(releaseContext);
      return false;
    }

    setState({
      status: "editing",
      sessionId,
      sessionToken,
      buffer: selectStableArrayBuffer({
        incomingBuffer: downloadedBuffer,
        stableBuffer: initialBuffer,
      }),
      fileName,
    });
    await queryClient.invalidateQueries({
      queryKey: entitiesKeys.all(workspaceId),
    });
    return true;
  };

  const saveCheckpointNow = async (
    docxBuffer: ArrayBuffer,
  ): Promise<CheckpointOutcome> => {
    const session = sessionRef.current;
    if (!session) {
      return { type: "noSession" };
    }

    const file = new File([docxBuffer], session.fileName, {
      type: DOCX_MIME_TYPE,
    });

    // A request that never gets an answer still has a cause to report.
    const sent = await Result.tryPromise(async () => {
      const answered = await api["desktop-edit-sessions"]({
        sessionId: session.sessionId,
      }).checkpoint.post({
        file,
        sessionToken: session.sessionToken,
      });
      return answered.error
        ? ({ error: answered.error, data: null } as const)
        : ({ error: null, data: answered.data } as const);
    });
    if (Result.isError(sent)) {
      return { type: "unreachable", error: sent.error };
    }
    const response = sent.value;

    if (response.error) {
      // The checkpoint that lost the race holds the only copy of the user's
      // latest work, so the released state says the changes are unsaved. Any
      // other checkpoint failure is transient and the autosave status reports
      // it without ending the session.
      const takenOver = resolveTakenOverSession({
        hasUnsavedChanges: true,
        status: response.error.status,
      });
      if (takenOver === null) {
        return { type: "refused", error: toAPIError(response.error) };
      }

      sessionRef.current = null;
      setIsDirty(false);
      setState(takenOver);
      return { type: "released" };
    }

    if (response.data.rotatedSessionToken) {
      sessionRef.current = {
        fileName: session.fileName,
        sessionId: session.sessionId,
        sessionToken: response.data.rotatedSessionToken,
      };
    }
    setIsDirty(false);
    return { type: "saved" };
  };

  const saveCheckpoint = async (docxBuffer: ArrayBuffer) => {
    const queue = checkpointQueueRef.current ?? Promise.resolve();
    const checkpoint = queue.then(
      async () => await saveCheckpointNow(docxBuffer),
    );
    checkpointQueueRef.current = checkpoint.then(
      () => undefined,
      () => undefined,
    );
    return await checkpoint;
  };

  const debouncedCheckpoint = useDebouncedCallback((buffer: ArrayBuffer) => {
    detached(saveCheckpoint(buffer), "use-edit-session.save-checkpoint");
  }, CHECKPOINT_DEBOUNCE_MS);
  const cancelDebouncedCheckpoint = useLatestCallback(() => {
    debouncedCheckpoint.cancel();
  });

  useMountEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cancelDebouncedCheckpoint();
      const session = sessionRef.current;
      if (!session) {
        return;
      }

      sessionRef.current = null;
      const context = releaseContextRef.current;
      detached(
        releaseAbandonedEditSession(context),
        "use-edit-session.release-edit-session",
      );
    };
  });

  const markDirtyAndCheckpoint = (buffer: ArrayBuffer) => {
    setIsDirty(true);
    debouncedCheckpoint(buffer);
  };

  const markDirty = useCallback(() => {
    setIsDirty(true);
  }, []);

  const finalize = async () => {
    debouncedCheckpoint.cancel();
    // A checkpoint still in flight rotates the session token when it lands;
    // a finalize sent beside it would carry the old token and be refused as
    // a take-over. Join the checkpoint queue, then read the session.
    await (checkpointQueueRef.current ?? Promise.resolve());
    const session = sessionRef.current;
    if (!session) {
      return true;
    }

    setState({ status: "saving" });

    const response = await api["desktop-edit-sessions"]({
      sessionId: session.sessionId,
    }).finalize.post({
      sessionToken: session.sessionToken,
    });

    if (response.error) {
      const failure = resolveEditSessionFailure({
        detail: userErrorMessage(response.error, "Failed to save DOCX."),
        hasUnsavedChanges: isDirty,
        source: "finalize",
        status: response.error.status,
      });
      // A released session is gone server-side: keeping the local handle would
      // let unmount cleanup release whatever session replaced it, and keeping
      // the dirty flag would leave the unload warning armed.
      if (failure.status === "released") {
        sessionRef.current = null;
        setIsDirty(false);
      }
      setState(failure);
      return false;
    }

    sessionRef.current = null;
    setIsDirty(false);

    const finalizedFieldId =
      response.data.outcome === "finalized" ? response.data.fieldId : fieldId;
    await Promise.all(
      [
        queryClient.invalidateQueries({
          queryKey: entitiesKeys.all(workspaceId),
        }),
        queryClient.invalidateQueries({
          queryKey: filesKeys.byFieldId({
            workspaceId,
            fieldId,
            purpose: "native-display",
          }),
        }),
        queryClient.invalidateQueries({
          queryKey: filesKeys.metadataByFieldId({
            workspaceId,
            fieldId,
            purpose: "native-display",
          }),
        }),
        finalizedFieldId !== fieldId
          ? queryClient.invalidateQueries({
              queryKey: filesKeys.byFieldId({
                workspaceId,
                fieldId: finalizedFieldId,
                purpose: "native-display",
              }),
            })
          : null,
        finalizedFieldId !== fieldId
          ? queryClient.invalidateQueries({
              queryKey: filesKeys.metadataByFieldId({
                workspaceId,
                fieldId: finalizedFieldId,
                purpose: "native-display",
              }),
            })
          : null,
      ].filter((promise) => promise !== null),
    );

    setState({ status: "idle" });
    onFinalized?.(response.data);
    return true;
  };

  const cancel = async (): Promise<
    Result<void, APIError | UnhandledException>
  > => {
    const session = sessionRef.current;
    if (!session) {
      setState({ status: "idle" });
      onCancelled?.();
      return Result.ok();
    }

    debouncedCheckpoint.cancel();

    const context = releaseContextRef.current;
    const released = await releaseEditSession(context);
    if (Result.isError(released)) {
      return released;
    }

    sessionRef.current = null;
    setIsDirty(false);
    setState({ status: "idle" });
    await queryClient.invalidateQueries({
      queryKey: entitiesKeys.all(context.workspaceId),
    });
    onCancelled?.();
    return Result.ok();
  };

  const resetError = () => {
    setState((current) => {
      if (current.status !== "error") {
        return current;
      }
      return { status: "idle" };
    });
  };

  return {
    state,
    /** Whether the current edit session has user-visible changes. */
    isDirty,
    /** Acquire lock and load the DOCX. */
    open,
    /** Mark the document dirty without serializing a checkpoint yet. */
    markDirty,
    /** Mark the document dirty and queue a debounced checkpoint (auto-save). */
    checkpoint: markDirtyAndCheckpoint,
    /** Save the current document immediately. */
    saveCheckpoint,
    /** Finalize: flush checkpoint, create new version, release lock. */
    finalize,
    /** Discard: cancel checkpoint, release lock, no new version. */
    cancel,
    /** Return to preview after a recoverable open/download failure. */
    resetError,
  };
};

export type EditSession = ReturnType<typeof useEditSession>;

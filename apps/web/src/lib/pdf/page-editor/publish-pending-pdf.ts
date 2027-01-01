import { useRef, useState } from "react";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";

import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";

import { getTranslator } from "@/i18n/i18n-store";
import { notifyUserProblem } from "@/lib/errors/user-toast";

import type { InlinePdfReceipt, InlinePdfSource } from "./use-inline-pdf-save";

type Publication = { receipt: InlinePdfReceipt | undefined };
type PendingPdf = {
  source: InlinePdfSource;
  fieldId: () => string;
  acquire: () => {
    owner: Publication;
    flush: () => Promise<boolean>;
    release: () => void;
  } | null;
};

const byClient = new WeakMap<QueryClient, Set<PendingPdf>>();

type Target = { fieldId: string } | { workspaceId: string; entityId: string };

// Keep the originating composer mounted until it has bound the saved field.
// Both the route and the inspector replace their viewer on publication.
export const withPublishedPdf = async <T>(
  client: QueryClient,
  target: Target,
  consume: (receipt: InlinePdfReceipt | undefined) => T | Promise<T>,
): Promise<T | null> => {
  const pending = byClient.get(client);
  if (!pending) {
    return await consume(undefined);
  }
  const matches = [...pending].filter((editor) =>
    "fieldId" in target
      ? editor.fieldId() === target.fieldId ||
        editor.source.fieldId === target.fieldId
      : editor.source.workspaceId === target.workspaceId &&
        editor.source.entityId === target.entityId,
  );
  const editor = matches.at(0);
  if (!editor) {
    return await consume(undefined);
  }
  if (matches.length > 1) {
    notifyUserProblem(
      "expected",
      getTranslator()("errors.apiCodes.versionConflict"),
    );
    return null;
  }
  const saved = editor.acquire();
  if (!saved) {
    return null;
  }
  try {
    if (!(await saved.flush())) {
      return null;
    }
    // Undo back to the original closes the session without a new field.
    return await consume(saved.owner.receipt);
  } finally {
    saved.release();
  }
};

export const publishPendingPdf = async (client: QueryClient, target: Target) =>
  await withPublishedPdf(client, target, (receipt) => receipt);

export const usePdfPublication = ({
  source,
  onSaved,
}: {
  source: InlinePdfSource;
  onSaved: (receipt: InlinePdfReceipt) => void;
}) => {
  const [held, setHeld] = useState(false);
  const handoff = useRef<Publication | null>(null);
  const receive = (receipt: InlinePdfReceipt) => {
    if (handoff.current) {
      handoff.current.receipt = receipt;
    } else {
      onSaved(receipt);
    }
  };
  const acquire = (flush: () => Promise<boolean>) => {
    if (handoff.current) {
      return null;
    }
    const owner: Publication = { receipt: undefined };
    handoff.current = owner;
    setHeld(true);
    const release = () => {
      if (handoff.current !== owner) {
        return;
      }
      handoff.current = null;
      if (owner.receipt) {
        onSaved(owner.receipt);
      }
      setHeld(false);
    };
    return { owner, flush, release };
  };
  return { held, receive, acquire, source };
};

export const usePendingPdf = ({
  publication,
  dirty,
  flush,
  savedFieldId,
}: {
  publication: ReturnType<typeof usePdfPublication>;
  dirty: boolean;
  flush: () => Promise<boolean>;
  savedFieldId: { current: string };
}) => {
  const client = useQueryClient();
  const acquire = useLatestCallback(() => publication.acquire(flush));
  const { source } = publication;
  useLayoutSyncEffect(() => {
    if (!dirty) {
      return undefined;
    }
    const entry = { source, fieldId: () => savedFieldId.current, acquire };
    const pending = byClient.get(client) ?? new Set<PendingPdf>();
    pending.add(entry);
    byClient.set(client, pending);
    return () => {
      pending.delete(entry);
    };
  }, [client, dirty, acquire, savedFieldId, source]);
};

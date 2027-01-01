import { useRef, useState } from "react";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";

import { useLatestCallback, useLayoutSyncEffect } from "@stll/ui/effects";

import { getTranslator } from "@/i18n/i18n-store";
import { notifyUserProblem } from "@/lib/errors/user-toast";

import type { InlinePdfReceipt, InlinePdfSource } from "./use-inline-pdf-save";

type PendingPdf = {
  source: InlinePdfSource;
  fieldId: () => string;
  publish: () => Promise<{
    receipt: InlinePdfReceipt;
    release: () => void;
  } | null>;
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
  const saved = await editor.publish();
  if (!saved) {
    return null;
  }
  try {
    return await consume(saved.receipt);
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
  const handoff = useRef<{ receipt: InlinePdfReceipt | null } | null>(null);
  const receive = (receipt: InlinePdfReceipt) => {
    if (handoff.current) {
      handoff.current.receipt = receipt;
    } else {
      onSaved(receipt);
    }
  };
  const acquire = async (flush: () => Promise<boolean>) => {
    if (handoff.current) {
      return null;
    }
    const owner: { receipt: InlinePdfReceipt | null } = { receipt: null };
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
    let ready = false;
    try {
      if (!(await flush()) || !owner.receipt) {
        return null;
      }
      ready = true;
      return { receipt: owner.receipt, release };
    } finally {
      if (!ready) {
        release();
      }
    }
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
  const publish = useLatestCallback(
    async () => await publication.acquire(flush),
  );
  const { source } = publication;
  useLayoutSyncEffect(() => {
    if (!dirty) {
      return undefined;
    }
    const entry = { source, fieldId: () => savedFieldId.current, publish };
    const pending = byClient.get(client) ?? new Set<PendingPdf>();
    pending.add(entry);
    byClient.set(client, pending);
    return () => {
      pending.delete(entry);
    };
  }, [client, dirty, publish, savedFieldId, source]);
};

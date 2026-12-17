import type { QueryClient } from "@tanstack/react-query";

import { createUuid } from "@/lib/uuid";

type Attempt = {
  generation: number;
  sha256Hex: string;
  key: ReturnType<typeof createUuid>;
};

// A committed publication can remount the field before its receipt arrives.
// Keep at most one unresolved cut per room, without retaining editor data.
const bySession = new WeakMap<QueryClient, Map<string, Attempt>>();

type PublicationScope = {
  queryClient: QueryClient;
  userId: string;
  workspaceId: string;
  roomId: string;
  generation: number;
  sha256Hex: string;
};

export const publicationAttempt = ({
  queryClient,
  userId,
  workspaceId,
  roomId,
  generation,
  sha256Hex,
}: PublicationScope) => {
  const scope = JSON.stringify([userId, workspaceId, roomId]);
  let attempts = bySession.get(queryClient);
  if (!attempts) {
    attempts = new Map<string, Attempt>();
    bySession.set(queryClient, attempts);
  }
  const current = attempts.get(scope);
  const attempt =
    current?.generation === generation && current.sha256Hex === sha256Hex
      ? current
      : { generation, sha256Hex, key: createUuid() };
  attempts.set(scope, attempt);
  return {
    key: attempt.key,
    settle: () => {
      if (attempts.get(scope) === attempt) {
        attempts.delete(scope);
      }
    },
  };
};

import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import { publicationAttempt } from "./folio-publication-attempt";

test("only the same unresolved publication survives a field remount", () => {
  const scope = {
    queryClient: new QueryClient(),
    userId: "member",
    workspaceId: "matter",
    roomId: "room",
    generation: 1,
    sha256Hex: "a".repeat(64),
  };
  const initial = publicationAttempt(scope);
  for (const other of [
    { queryClient: new QueryClient() },
    { userId: "owner" },
    { workspaceId: "other-matter" },
    { roomId: "another-room" },
  ]) {
    expect(publicationAttempt({ ...scope, ...other }).key).not.toBe(
      initial.key,
    );
    expect(publicationAttempt({ ...scope }).key).toBe(initial.key);
  }
  const edited = { ...scope, sha256Hex: "b".repeat(64) };
  const next = publicationAttempt(edited);
  expect(next.key).not.toBe(initial.key);
  initial.settle();
  expect(publicationAttempt(edited).key).toBe(next.key);
  const replaced = { ...edited, generation: 2 };
  const latest = publicationAttempt(replaced);
  expect(latest.key).not.toBe(next.key);
  latest.settle();
  expect(publicationAttempt(replaced).key).not.toBe(latest.key);
});

import { useMutation, useQueryClient } from "@tanstack/react-query";

import type { ClauseParagraph } from "@/components/templates/clause-editor-types";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { resourceMutation } from "@/lib/workspace-realtime";
import { INLINE_FIELD_SAVE } from "@/routes/knowledge/-components/use-last-field-save";

export type ClauseRevision = {
  body: ClauseParagraph[];
  updatedAt: string;
};

/** Shared by the fields and text of one mounted clause editor. */
export const createClauseVersion = (opened: ClauseRevision) => {
  // A queued field edit may follow confirmations of our own writes, but
  // never inherit a revision fetched after the edit was submitted.
  let line = { head: opened };
  return {
    read: () => line.head,
    pin: () => line,
    acknowledge: (head: ClauseRevision, external = false) => {
      if (external && head !== line.head) {
        line = { head };
      } else {
        line.head = head;
      }
    },
  };
};
export type ClauseVersion = ReturnType<typeof createClauseVersion>;

type ClausePost = Parameters<ReturnType<typeof api.clauses>["post"]>[0];

/** The clause's fields around its text; the text has its own save. */
export type ClauseFieldsPatch = Omit<
  NonNullable<ClausePost>,
  "body" | "expectedBody" | "snapshotVersion" | "expectedUpdatedAt"
>;

/** The one queue of a clause's field saves, from every view. */
export const clauseFieldsScopeId = (clauseId: string) =>
  `clause-fields:${clauseId}`;

/**
 * Saves a clause's category, language, description or usage notes, or its
 * title, which templates also show beside the slots they fill from it. One
 * clause's saves reach the server in the order they were made.
 */
export const useUpdateClause = (clauseId: string, version: ClauseVersion) => {
  const queryClient = useQueryClient();
  type Submission = ClauseFieldsPatch & {
    revision: { head: ClauseRevision };
    draftRevision?: string | undefined;
  };
  const postFields = async ({
    revision,
    draftRevision,
    ...patch
  }: Submission) => {
    const base = revision.head;
    const expectedUpdatedAt = draftRevision ?? base.updatedAt;
    const saved = unwrapApiResponse(
      await invokeCapability("clauses.update", async (request) =>
        api
          .clauses({ clauseId })
          .post({ ...patch, expectedUpdatedAt }, request),
      ),
    );
    // A field-only write keeps the body it was conditional on.
    if (version.read() === base && expectedUpdatedAt === base.updatedAt) {
      version.acknowledge({ body: base.body, updatedAt: saved.updatedAt });
    }
    return saved;
  };
  const updateClause = resourceMutation({
    mutation: "updateClause",
    queryClient,
    scope: { type: "organization" },
    mutationFn: postFields,
  });
  const renameClause = resourceMutation({
    mutation: "renameClause",
    queryClient,
    scope: { type: "organization" },
    mutationFn: postFields,
  });
  const { mutateAsync } = useMutation({
    scope: { id: clauseFieldsScopeId(clauseId) },
    // The title's field closes before the answer; see offline-writes.test.ts.
    networkMode: "online",
    meta: INLINE_FIELD_SAVE,
    mutationFn: async (patch: Submission) => {
      // Pin the actual attempt after earlier queued saves advanced the head.
      patch.draftRevision ??= patch.revision.head.updatedAt;
      return await (patch.title === undefined ? updateClause : renameClause)(
        patch,
      );
    },
  });
  return {
    mutateAsync: async (patch: ClauseFieldsPatch, draftRevision?: string) =>
      await mutateAsync({ ...patch, revision: version.pin(), draftRevision }),
  };
};

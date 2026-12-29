import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { MarkdownHybridEditorHandle } from "@stll/markdown-editor";
import { roleGrantsAction } from "@stll/permissions/role-grants";

import { useAIKeyGate } from "@/components/require-ai-key";
import { toEditorMarkdown } from "@/components/skill-body-markdown";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  skillCommentsOptions,
  skillDetailOptions,
  skillProposalsOptions,
  skillRevisionOptions,
  skillRevisionsOptions,
} from "@/lib/knowledge/queries";
import { organizationOptions } from "@/lib/organization/queries";
import { type QueryView, queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import type { SkillProposalNavigation } from "./skill-history.logic";
import {
  canCommentOnSkill,
  countOpenProposals,
  createMemberNameLookup,
  hasDraftInstructions,
  isProposableOrigin,
} from "./skill-history.logic";
import type { SkillNoteActions } from "./skill-note-list";
import {
  findPassage,
  isOpenNote,
  placeNotes,
  type SkillNote,
} from "./skill-notes.logic";
import { useSkillHistoryActions } from "./use-skill-history-actions";

/**
 * What the editor pane is showing. Comparing against a revision applies to the
 * live body; opening a proposal replaces it entirely.
 */
type BodyMode =
  | { type: "live"; compareRevisionId: string | null }
  | { type: "proposal"; proposalId: string };

const LIVE_MODE: BodyMode = { type: "live", compareRevisionId: null };

// Stable empty list while a query has no data yet: a fresh `[]` per render
// would defeat memoized children.
const NO_ROWS: readonly never[] = [];

const rowsOf = <TRow>(
  view: QueryView<{ items: readonly TRow[] }, unknown>,
): readonly TRow[] => (view.type === "items" ? view.items.items : NO_ROWS);

type UseSkillBodyReviewOptions = {
  /** The instructions on screen, which the notes are placed in. */
  body: string;
  /** Brings on screen the text, or the proposal, the review turns to. */
  onShow?: ((shown: BodyMode["type"]) => void) | undefined;
  /** Puts the given text in place of the live body. */
  onRestoreBody: (editorMarkdown: string) => void;
  proposalNavigation?: SkillProposalNavigation | undefined;
  skillId: string;
};

export type SkillBodyReview = ReturnType<typeof useSkillBodyReview>;

const useEditorHistory = (
  organizationId: string,
  userId: string,
  skillId: string,
  canManage: boolean,
) => {
  const revisions = useQuery({
    ...skillRevisionsOptions(organizationId, userId, skillId),
    enabled: canManage,
  });
  const revisionsView = queryView(revisions);
  useQueryViewError(revisionsView, "useSkillBodyReview:query-4");
  const comments = useQuery({
    ...skillCommentsOptions(organizationId, userId, skillId),
    enabled: canManage,
  });
  const commentsView = queryView(comments);
  useQueryViewError(commentsView, "useSkillBodyReview:query-6");

  return { revisions, revisionsView, commentsView };
};

const noteWrites = ({
  deleteComment,
  setCommentResolved,
}: Pick<
  ReturnType<typeof useSkillHistoryActions>,
  "deleteComment" | "setCommentResolved"
>): Pick<SkillNoteActions, "onDelete" | "onToggleResolved"> => ({
  onDelete: async ({ id }) => await deleteComment(id),
  onToggleResolved: (note) =>
    detached(
      setCommentResolved(note.id, isOpenNote(note)),
      "skill-history.resolve-comment",
    ),
});

/**
 * The review of a skill's instructions: revisions, notes and change
 * proposals. The page holds it above the text, because its controls stand in
 * the header while the text shows what they chose.
 */
export const useSkillBodyReview = ({
  body,
  onShow,
  onRestoreBody,
  proposalNavigation,
  skillId,
}: UseSkillBodyReviewOptions) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const organizationId = user.activeOrganizationId;
  const proposing = useAIKeyGate("skills.propose-from-comments");
  const suggesting = useAIKeyGate("skills.suggest-improvements");
  // The full-page editor keeps the selection in the URL. Inspector tabs
  // have no skill route and keep their selection local to the tab.
  const [localMode, setLocalMode] = useState<BodyMode>(LIVE_MODE);
  const mode: BodyMode =
    proposalNavigation?.proposalId !== undefined
      ? { type: "proposal", proposalId: proposalNavigation.proposalId }
      : localMode;
  const setMode = (next: BodyMode) => {
    if (proposalNavigation !== undefined && next.type === "proposal") {
      setLocalMode(LIVE_MODE);
      proposalNavigation.select(next.proposalId);
      return;
    }
    if (proposalNavigation?.proposalId !== undefined) {
      proposalNavigation.select(undefined);
    }
    setLocalMode(next);
  };
  const [openNoteId, setOpenNoteId] = useState<SkillNote["id"] | null>(null);
  const show = (next: BodyMode) => {
    setOpenNoteId(null);
    onShow?.(next.type);
    setMode(next);
  };
  const detail = useQuery(skillDetailOptions(organizationId, user.id, skillId));
  const detailView = queryView(detail);
  useQueryViewError(detailView, "useSkillBodyReview:query");
  const role = useQuery(roleOptions);
  const roleView = queryView(role);
  useQueryViewError(roleView, "useSkillBodyReview:query-2");
  const organization = useQuery(organizationOptions(organizationId));
  const organizationView = queryView(organization);
  useQueryViewError(organizationView, "useSkillBodyReview:query-3");
  const canManage =
    detail.status === "success" && detail.data.editAccess !== "none";
  const { revisions, revisionsView, commentsView } = useEditorHistory(
    organizationId,
    user.id,
    skillId,
    canManage,
  );
  const proposals = useQuery(
    skillProposalsOptions(organizationId, user.id, skillId),
  );
  const proposalsView = queryView(proposals);
  useQueryViewError(proposalsView, "useSkillBodyReview:query-5");

  const compareRevisionId =
    canManage && mode.type === "live" ? mode.compareRevisionId : null;
  const comparedRevision = useQuery(
    skillRevisionOptions(organizationId, user.id, skillId, compareRevisionId),
  );
  const comparedRevisionView = queryView(comparedRevision);

  const actions = useSkillHistoryActions({
    organizationId,
    skillId,
    userId: user.id,
  });

  const isProposable =
    detail.data !== undefined && isProposableOrigin(detail.data.origin);

  const memberRole = roleView.type === "items" ? roleView.items : undefined;

  const commentRows = canManage ? rowsOf(commentsView) : NO_ROWS;
  const visibleRevisions = canManage ? rowsOf(revisionsView) : NO_ROWS;
  const notes = placeNotes(commentRows, body);

  // The editor reads its text once it stands, so a note opened from another
  // view waits for it.
  const editor = useRef<MarkdownHybridEditorHandle>(null);
  const awaited = useRef<string | null>(null);
  const revealAwaited = () => {
    const passage = awaited.current;
    if (editor.current === null || passage === null) {
      return;
    }
    awaited.current = null;
    const match = findPassage(editor.current.currentMarkdown(), passage);
    if (match.type === "once") {
      editor.current.revealRange(match);
    }
  };

  const authorName = createMemberNameLookup({
    members:
      organizationView.type === "items"
        ? organizationView.items.members
        : undefined,
    fallback: t("common.unknownUser"),
  });
  const canComment = canManage && canCommentOnSkill(memberRole);
  return {
    actions,
    authorName,
    canComment,
    canManage,
    canPropose:
      isProposable &&
      memberRole !== undefined &&
      roleGrantsAction(memberRole, "agentSkill", "propose"),
    comments: commentRows,
    compareRevisionId,
    comparedRevisionView,
    /** The skill as last read, with its unpublished changes. */
    detail: detail.data,
    isPending: detail.isPending || role.isPending,
    isProposable,
    /** The published instructions differ from the ones in the draft. */
    draftInstructions: hasDraftInstructions(detail.data),
    editor,
    // Every published body records a revision: the newest is what notes are
    // written on.
    latestRevisionId: visibleRevisions.at(0)?.id ?? null,
    /** What may be done with a note, wherever it is shown. */
    noteActions: {
      authorName,
      canDelete: ({ authorId }: SkillNote) => canManage || authorId === user.id,
      canResolve: canComment,
      ...noteWrites(actions),
    } satisfies SkillNoteActions,
    notes,
    /** The note shown beside its passage, while the text still has it. */
    shownNote:
      notes.find(({ id, place }) => id === openNoteId && place === "text") ??
      null,
    closeNote: () => setOpenNoteId(null),
    /** Proposals waiting for a decision, and notes nobody has resolved. */
    openCount:
      countOpenProposals(rowsOf(proposalsView)) +
      notes.filter(isOpenNote).length,
    openProposalId: mode.type === "proposal" ? mode.proposalId : null,
    proposals: rowsOf(proposalsView),
    revisions: visibleRevisions,
    revisionsPending: canManage && revisions.isPending,
    role: memberRole,
    views: {
      comments: commentsView,
      detail: detailView,
      organization: organizationView,
      proposals: proposalsView,
      revisions: revisionsView,
      role: roleView,
    },
    compare: (revisionId: string | null) =>
      show({
        type: "live",
        compareRevisionId: revisionId,
      }),
    /** Goes to a note's passage, or to the proposal it was written on. */
    openNote: ({ anchorText, id, proposalId }: SkillNote) => {
      if (proposalId !== null) {
        show({ type: "proposal", proposalId });
        return;
      }
      awaited.current = anchorText;
      show(LIVE_MODE);
      setOpenNoteId(id);
      revealAwaited();
    },
    onEditorReady: revealAwaited,
    openProposal: (proposalId: string) =>
      show({ type: "proposal", proposalId }),
    propose: async () => {
      const proposalId = await actions.createProposal();
      if (proposalId !== null) {
        show({ type: "proposal", proposalId });
      }
    },
    restore: (revisionId: string) => {
      if (
        comparedRevisionView.type !== "items" ||
        comparedRevisionView.items.id !== revisionId
      ) {
        return;
      }
      onRestoreBody(toEditorMarkdown(comparedRevisionView.items.body));
      setMode(LIVE_MODE);
    },
    returnToText: () => setMode(LIVE_MODE),
    /** Turns notes into a proposal; nothing is published by it. */
    proposeFromNotes: async (chosen: readonly SkillNote[]) => {
      if (!(await proposing.ensureAIAvailable())) {
        return;
      }
      const proposalId = await actions.proposeFromNotes(
        chosen.map(({ id }) => id),
      );
      if (proposalId !== null) {
        show({ type: "proposal", proposalId });
      }
    },
    suggestImprovements: async () => {
      if (!(await suggesting.ensureAIAvailable())) {
        return;
      }
      const proposalId = await actions.suggestImprovements();
      if (proposalId !== null) {
        show({ type: "proposal", proposalId });
      }
    },
  };
};

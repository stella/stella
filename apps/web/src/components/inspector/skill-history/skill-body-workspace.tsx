import { useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { SKILL_FILE_NAME } from "@stll/skills/format";

import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";
import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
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
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { organizationOptions } from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import { CommentList } from "./comment-list";
import type { SkillFullScreen } from "./full-screen-toggle";
import { ProposalReview } from "./proposal-review";
import { SettledSkillBody } from "./settled-skill-body";
import { SkillBodyToolbar } from "./skill-body-toolbar";
import { SkillCommentEditor } from "./skill-comment-editor";
import { SkillCommentTarget } from "./skill-comment-target";
import { useSkillFileBuffer } from "./skill-file-buffers";
import type {
  SkillCommentRow,
  SkillProposalNavigation,
} from "./skill-history.logic";
import {
  canManageSkill,
  createMemberNameLookup,
  hasDraftInstructions,
  isProposableOrigin,
  showsUnpublished,
} from "./skill-history.logic";
import { SkillRevisionComparison } from "./skill-revision-comparison";
import { useSkillHistoryActions } from "./use-skill-history-actions";

/**
 * What the editor pane is showing. Comparing against a revision and commenting
 * both apply to the live body; opening a proposal replaces it entirely.
 */
type BodyMode =
  | { type: "live"; compareRevisionId: string | null; commenting: boolean }
  | { type: "proposal"; proposalId: string };

const LIVE_MODE: BodyMode = {
  type: "live",
  compareRevisionId: null,
  commenting: false,
};

// Stable empty list while a query has no data yet: a fresh `[]` per render
// would defeat memoized children.
const NO_ROWS: readonly never[] = [];

type SkillBodyWorkspaceProps = {
  fullScreen?: SkillFullScreen | undefined;
  proposalNavigation?: SkillProposalNavigation | undefined;
  title?: string | undefined;
  /**
   * The skill's description. It is stored in the frontmatter the editor
   * hides, but readers meet it as the opening of the instructions, so it
   * sits above the body, and above a proposal under review.
   */
  description?: ReactNode;
  /**
   * Length of the frontmatter block the editor never shows. Comment offsets
   * are stored against the full stored body (what the server validates), so
   * every editor offset is shifted by this on the way out and back.
   */
  frontmatterLength: number;
  skillId: string;
  /** The copy of the skill `liveMarkdown` comes from. */
  state: SkillState;
  /** The live body in editor form (frontmatter already stripped). */
  liveMarkdown: string;
  /** Debounced autosave of the live body. Only reachable for managers. */
  onPersistBody: (editorMarkdown: string) => void;
  /** Writes the given text over the live body and syncs the open tab. */
  onRestoreBody: (editorMarkdown: string) => void;
  /** Syncs the open tab with a body the server already holds. */
  onAdoptBody: (editorMarkdown: string, updatedAt?: string) => void;
};

/**
 * The SKILL.md body with its review surface: revision history and diffing,
 * range comments, and change proposals.
 *
 * Only the people who may edit the skill get the live autosaving editor. For
 * everyone else the live body is read-only and a proposal is the way to change
 * it, which keeps the client's affordances in step with what the API allows.
 */
export const SkillBodyWorkspace = ({
  fullScreen,
  proposalNavigation,
  title,
  description,
  skillId,
  state,
  frontmatterLength,
  liveMarkdown,
  onPersistBody,
  onRestoreBody,
  onAdoptBody,
}: SkillBodyWorkspaceProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const organizationId = user.activeOrganizationId;
  const { ensureAIAvailable } = useAIKeyGate();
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
  // The engine reads its text once per mount, so a body replaced underneath it
  // (a restore, an accepted proposal) needs a fresh instance.
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [editorStands, setEditorStands] = useState(false);

  const bodyEditor = useSkillFileBuffer(
    skillId,
    SKILL_FILE_NAME,
    liveMarkdown,
    (text, updatedAt) => {
      onAdoptBody(text, updatedAt);
      setEditorGeneration((value) => value + 1);
    },
  );
  const detail = useQuery(skillDetailOptions(organizationId, user.id, skillId));
  const detailView = queryView(detail);
  useQueryViewError(detailView, "SkillBodyWorkspace:query");
  const role = useQuery(roleOptions);
  const roleView = queryView(role);
  useQueryViewError(roleView, "SkillBodyWorkspace:query-2");
  const organization = useQuery(organizationOptions(organizationId));
  const organizationView = queryView(organization);
  useQueryViewError(organizationView, "SkillBodyWorkspace:query-3");
  const revisions = useQuery(
    skillRevisionsOptions(organizationId, user.id, skillId),
  );
  const revisionsView = queryView(revisions);
  useQueryViewError(revisionsView, "SkillBodyWorkspace:query-4");
  const proposals = useQuery(
    skillProposalsOptions(organizationId, user.id, skillId),
  );
  const proposalsView = queryView(proposals);
  useQueryViewError(proposalsView, "SkillBodyWorkspace:query-5");

  const compareRevisionId =
    mode.type === "live" ? mode.compareRevisionId : null;
  const comparedRevision = useQuery(
    skillRevisionOptions(organizationId, user.id, skillId, compareRevisionId),
  );

  const comparedRevisionView = queryView(comparedRevision);

  const openProposalId = mode.type === "proposal" ? mode.proposalId : null;

  const commenting = mode.type === "live" && mode.commenting;
  const comments = useQuery({
    ...skillCommentsOptions(organizationId, user.id, skillId),
    enabled: commenting,
  });
  const commentsView = queryView(comments);
  useQueryViewError(commentsView, "SkillBodyWorkspace:query-6");

  const actions = useSkillHistoryActions({
    organizationId,
    skillId,
    userId: user.id,
  });

  const authorName = createMemberNameLookup({
    members: organization.data?.members,
    fallback: t("common.unknownUser"),
  });
  const isProposable =
    detail.data !== undefined && isProposableOrigin(detail.data.origin);
  const canManage =
    detail.status === "success" &&
    role.status === "success" &&
    canManageSkill({
      scope: detail.data.scope,
      ownerUserId: detail.data.userId,
      memberRole: role.data,
      userId: user.id,
    });

  // A reader looking at the draft reads it; proposals start from what is
  // published.
  const canCompose =
    isProposable && (canManage || !showsUnpublished(detail.data, state));

  // The text, whether it can be edited, and the composer arrive as one.
  const settled =
    editorStands && ![detail, role].some(({ isPending }) => isPending);

  // Every published body records a revision, so the newest one is what the live
  // text corresponds to; comment mode is read-only, so the text cannot drift
  // while a comment is being written.
  const latestRevisionId = revisions.data?.items.at(0)?.id ?? null;
  const draftInstructions = hasDraftInstructions(detail.data);
  const bodyComments = (comments.data?.items ?? NO_ROWS).filter(
    (comment) => comment.proposalId === null,
  );
  const restoreRevision = (revisionId: string) => {
    const revision = comparedRevision.data;
    if (revision === undefined || revision.id !== revisionId) {
      return;
    }
    onRestoreBody(toEditorMarkdown(revision.body));
    setMode(LIVE_MODE);
    setEditorGeneration((generation) => generation + 1);
  };

  const toggleResolved = (comment: SkillCommentRow) => {
    detached(
      actions.setCommentResolved(comment.id, comment.resolvedAt === null),
      "skill-history.resolve-comment",
    );
  };

  const deleteComment = (commentId: string) => {
    detached(actions.deleteComment(commentId), "skill-history.delete-comment");
  };

  const proposeChange = async () => {
    const proposalId = await actions.createProposal();
    if (proposalId !== null) {
      setMode({ type: "proposal", proposalId });
    }
  };

  const suggestImprovements = async () => {
    if (!(await ensureAIAvailable())) {
      return;
    }
    const proposalId = await actions.suggestImprovements();
    if (proposalId !== null) {
      setMode({ type: "proposal", proposalId });
    }
  };

  // An accepted proposal is published at once; instructions changed in the
  // draft stay beside it until someone decides between the two.
  const closeProposal = (adoptedBody: string | null) => {
    if (adoptedBody !== null) {
      onAdoptBody(draftInstructions ? liveMarkdown : adoptedBody);
      setEditorGeneration((generation) => generation + 1);
    }
    setMode(LIVE_MODE);
  };

  const renderLiveEditor = (baseline: string | undefined) => {
    const editor = {
      allowsImageSource: isSafeMarkdownPreviewImageSrc,
      label: t("markdownEditor.rawLabel"),
      onOpenLink: openIsolatedWindow,
      baseline,
      markdown: liveMarkdown,
      onMarkdownChange: onPersistBody,
    };
    return commenting ? (
      <SkillCommentTarget
        open={{ frontmatterLength, markdown: liveMarkdown }}
        publishedRevisionId={draftInstructions ? latestRevisionId : null}
        skillId={skillId}
      >
        {({ frontmatterLength: hiddenLength, markdown }) => (
          <SkillCommentEditor
            key={latestRevisionId}
            editor={{ ...editor, markdown }}
            role={role.data}
            comments={bodyComments}
            revisionId={latestRevisionId}
            frontmatterLength={hiddenLength}
            onSave={actions.addComment}
          />
        )}
      </SkillCommentTarget>
    ) : (
      <MarkdownHybridEditor
        ref={bodyEditor}
        key={editorGeneration}
        {...editor}
        onReady={() => setEditorStands(true)}
        readOnly={!canManage || !isProposable}
      />
    );
  };

  const liveBody = (
    <SkillRevisionComparison
      view={compareRevisionId === null ? null : comparedRevisionView}
    >
      {renderLiveEditor}
    </SkillRevisionComparison>
  );

  return (
    <>
      <QueryViewFeedback view={detailView} />
      <QueryViewFeedback view={roleView} />
      <QueryViewFeedback view={organizationView} />
      <QueryViewFeedback view={revisionsView} />
      <QueryViewFeedback view={proposalsView} />
      {commenting && <QueryViewFeedback view={commentsView} />}
      <SkillBodyToolbar
        title={title}
        authorName={authorName}
        canManage={canManage}
        commenting={commenting}
        fullScreen={fullScreen}
        comparedRevisionId={compareRevisionId}
        isProposable={isProposable}
        onCompare={(revisionId) => {
          setMode({
            type: "live",
            compareRevisionId: revisionId,
            commenting: false,
          });
        }}
        onOpenProposal={(proposalId) => {
          setMode({ type: "proposal", proposalId });
        }}
        onPropose={() => {
          detached(proposeChange(), "skill-history.propose");
        }}
        onRestore={restoreRevision}
        onSuggestImprovements={() => {
          detached(suggestImprovements(), "skill-history.suggest-improvements");
        }}
        suggestingImprovements={actions.suggestingImprovements}
        onToggleComments={() => {
          setMode({
            type: "live",
            compareRevisionId,
            commenting: !commenting,
          });
        }}
        openProposalId={openProposalId}
        proposals={proposals.data?.items ?? NO_ROWS}
        revisions={revisions.data?.items ?? NO_ROWS}
      />
      {commenting ? (
        <CommentList
          role={role.data}
          authorName={authorName}
          canManage={canManage}
          comments={bodyComments}
          currentRevisionId={latestRevisionId}
          onDelete={deleteComment}
          onToggleResolved={toggleResolved}
          userId={user.id}
        />
      ) : null}
      {/* Mounted in both modes: the description saves on blur, so a proposal
          opening must not unmount it mid-edit. */}
      {description}
      {mode.type === "proposal" ? (
        <ProposalReview
          key={mode.proposalId}
          onClose={closeProposal}
          organizationId={organizationId}
          proposalId={mode.proposalId}
          skillId={skillId}
          userId={user.id}
        />
      ) : (
        <FileViewerWithAI
          className="flex min-h-0 flex-1 flex-col"
          overlayActivation={
            settled && canCompose && !commenting && !compareRevisionId
              ? FILE_CHAT_OVERLAY_ACTIVATION.active
              : FILE_CHAT_OVERLAY_ACTIVATION.deferred
          }
          activeSkillFile={{
            skillId,
            path: SKILL_FILE_NAME,
            content: liveMarkdown,
            state,
          }}
        >
          <div
            className="flex min-h-0 flex-1 flex-col"
            {...DOCKED_COMPOSER_CLEARANCE}
          >
            <SettledSkillBody settled={settled} text={liveMarkdown}>
              {liveBody}
            </SettledSkillBody>
          </div>
        </FileViewerWithAI>
      )}
    </>
  );
};

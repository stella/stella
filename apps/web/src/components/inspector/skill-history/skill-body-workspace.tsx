import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { SKILL_FILE_NAME } from "@stll/skills/format";

import { DOCKED_COMPOSER_CLEARANCE } from "@/components/ai-suggestions/composer-geometry";
import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import type { QueryView } from "@/lib/query-view.logic";

import { CommentList } from "./comment-list";
import { ProposalReview } from "./proposal-review";
import { SettledSkillBody } from "./settled-skill-body";
import { SkillCommentEditor } from "./skill-comment-editor";
import { SkillCommentTarget } from "./skill-comment-target";
import type { SkillCommentRow } from "./skill-history.logic";
import { showsUnpublished } from "./skill-history.logic";
import { SkillRevisionComparison } from "./skill-revision-comparison";
import { useReadSkillAgain } from "./use-read-skill-again";
import type { SkillBodyReview } from "./use-skill-body-review";

type SkillBodyWorkspaceProps = {
  /** Changes when the editor has to start from the text anew. */
  editorKey: string;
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
  review: SkillBodyReview;
  skillId: string;
  /** The copy of the skill `liveMarkdown` comes from. */
  state: SkillState;
  /** The live body in editor form (frontmatter already stripped). */
  liveMarkdown: string;
  /** Every change to the live body, as typed. Only reachable for managers. */
  onPersistBody: (editorMarkdown: string) => void;
};

/** The text holds its place while it is read, so only an outcome is told. */
const SettledFeedback = <TData, TError>({
  view,
}: {
  view: QueryView<TData, TError>;
}) => (view.type === "pending" ? null : <QueryViewFeedback view={view} />);

/**
 * The SKILL.md body as its review shows it: the text itself, compared with a
 * revision, with its range comments, or a change proposal in its place.
 *
 * Only the people who may edit the skill get the live autosaving editor. For
 * everyone else the live body is read-only and a proposal is the way to change
 * it, which keeps the client's affordances in step with what the API allows.
 */
export const SkillBodyWorkspace = ({
  description,
  editorKey,
  skillId,
  state,
  frontmatterLength,
  liveMarkdown,
  onPersistBody,
  review,
}: SkillBodyWorkspaceProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const [editorStands, setEditorStands] = useState(false);
  const {
    actions,
    canManage,
    commenting,
    compareRevisionId,
    draftInstructions,
    isProposable,
    latestRevisionId,
    openProposalId,
    views,
  } = review;

  const readAgain = useReadSkillAgain(skillId);

  // A reader looking at the draft reads it; proposals start from what is
  // published.
  const canCompose =
    isProposable && (canManage || !showsUnpublished(review.detail, state));

  // The text, whether it can be edited, and the composer arrive as one. Only
  // the text's own editor reports that it stands; the comments stand as soon
  // as they are on screen.
  const settled = (editorStands || commenting) && !review.isPending;

  const toggleResolved = (comment: SkillCommentRow) => {
    detached(
      actions.setCommentResolved(comment.id, comment.resolvedAt === null),
      "skill-history.resolve-comment",
    );
  };

  const deleteComment = (commentId: string) => {
    detached(actions.deleteComment(commentId), "skill-history.delete-comment");
  };

  // An accepted proposal is published at once; instructions changed in the
  // draft stay beside it until someone decides between the two. Either way
  // the skill is another copy now, and its text comes back with its version.
  const closeProposal = async (accepted: boolean) => {
    if (accepted) {
      await readAgain();
    }
    review.returnToText();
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
            role={review.role}
            comments={review.comments}
            revisionId={latestRevisionId}
            frontmatterLength={hiddenLength}
            onSave={actions.addComment}
          />
        )}
      </SkillCommentTarget>
    ) : (
      <MarkdownHybridEditor
        // The host saves after a pause; it learns of the text at once.
        changeEmission="immediate"
        key={editorKey}
        {...editor}
        onReady={() => setEditorStands(true)}
        readOnly={!canManage || !isProposable}
      />
    );
  };

  const liveBody = (
    <SkillRevisionComparison
      view={compareRevisionId === null ? null : review.comparedRevisionView}
    >
      {renderLiveEditor}
    </SkillRevisionComparison>
  );

  return (
    <>
      <SettledFeedback view={views.detail} />
      <SettledFeedback view={views.role} />
      <SettledFeedback view={views.organization} />
      <SettledFeedback view={views.revisions} />
      <SettledFeedback view={views.proposals} />
      {commenting && <QueryViewFeedback view={views.comments} />}
      {commenting ? (
        <CommentList
          role={review.role}
          authorName={review.authorName}
          canManage={canManage}
          comments={review.comments}
          currentRevisionId={latestRevisionId}
          onDelete={deleteComment}
          onToggleResolved={toggleResolved}
          userId={user.id}
        />
      ) : null}
      {/* Mounted in both modes: the description saves on blur, so a proposal
          opening must not unmount it mid-edit. */}
      {description}
      {openProposalId === null ? (
        <FileViewerWithAI
          className="flex h-auto min-h-0 flex-1 flex-col"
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
            suggestion: {
              label: t("skillHistory.suggestImprovements"),
              pending: actions.suggestingImprovements,
              pendingLabel: t("skillHistory.suggestingImprovements"),
              run: () => {
                detached(
                  review.suggestImprovements(),
                  "skill-history.suggest-improvements",
                );
              },
            },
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
      ) : (
        <ProposalReview
          key={openProposalId}
          onClose={(adoptedBody) =>
            detached(
              closeProposal(adoptedBody !== null),
              "skill-history.close-proposal",
            )
          }
          organizationId={user.activeOrganizationId}
          proposalId={openProposalId}
          skillId={skillId}
          userId={user.id}
        />
      )}
    </>
  );
};

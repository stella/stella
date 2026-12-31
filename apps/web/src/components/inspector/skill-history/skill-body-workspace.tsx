import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
import { SKILL_FILE_NAME } from "@stll/skills/format";

import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { SkillFileScroll } from "@/components/inspector/skill-history/skill-file-scroll";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import type { QueryView } from "@/lib/query-view.logic";

import { ProposalReview } from "./proposal-review";
import { SettledSkillBody } from "./settled-skill-body";
import { showsUnpublished } from "./skill-history.logic";
import { SkillNoteEditor } from "./skill-note-editor";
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
  review: SkillBodyReview;
  skillId: string;
  /** The copy of the skill `liveMarkdown` comes from. */
  state: SkillState;
  /** The live body in editor form (frontmatter already stripped). */
  liveMarkdown: string;
  /** Every change to the live body, as typed. Only reachable for managers. */
  onPersistBody: (editorMarkdown: string) => void;
};

// Notes point into the text itself, not into a comparison of two.
const NO_COMMENTS: readonly never[] = [];

/** The text holds its place while it is read, so only an outcome is told. */
const SettledFeedback = <TData, TError>({
  view,
}: {
  view: QueryView<TData, TError>;
}) => (view.type === "pending" ? null : <QueryViewFeedback view={view} />);

/**
 * The SKILL.md body as its review shows it: the text itself, compared with a
 * revision, or a change proposal in its place. Notes are written on the text
 * by everyone who may comment on the skill.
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
  liveMarkdown,
  onPersistBody,
  review,
}: SkillBodyWorkspaceProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  // Opening a proposal temporarily removes the bar, not its unsent instruction.
  const instruction = useState("");
  const [editorStands, setEditorStands] = useState(false);
  const {
    actions,
    canManage,
    compareRevisionId,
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

  // The text, whether it can be edited, and the composer arrive as one.
  const settled = editorStands && !review.isPending;

  // An accepted proposal is published at once; instructions changed in the
  // draft stay beside it until someone decides between the two. Either way
  // the skill is another copy now, and its text comes back with its version.
  const closeProposal = async (accepted: boolean) => {
    if (accepted) {
      await readAgain();
    }
    review.returnToText();
  };

  const renderLiveEditor = (baseline: string | undefined) => (
    <SkillNoteEditor
      key={editorKey}
      comments={compareRevisionId === null ? review.comments : NO_COMMENTS}
      editor={{
        allowsImageSource: isSafeMarkdownPreviewImageSrc,
        baseline,
        // The host saves after a pause; it learns of the text at once.
        changeEmission: "immediate",
        label: t("markdownEditor.rawLabel"),
        markdown: liveMarkdown,
        onMarkdownChange: onPersistBody,
        onOpenLink: openIsolatedWindow,
        onReady: () => {
          setEditorStands(true);
          review.onEditorReady();
        },
        readOnly: !canManage || !isProposable,
        ref: review.editor,
      }}
      onSave={actions.addComment}
      publishedRevisionId={latestRevisionId}
      opened={
        review.shownNote === null
          ? null
          : {
              actions: review.noteActions,
              note: review.shownNote,
              onClose: review.closeNote,
            }
      }
      skillId={skillId}
      writable={
        review.canComment &&
        compareRevisionId === null &&
        // What ships with the product has no published text of its own.
        (isProposable || latestRevisionId !== null)
      }
    />
  );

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
      <FileViewerWithAI
        className="flex h-auto min-h-0 flex-1 flex-col"
        overlayActivation={
          openProposalId === null && settled && canCompose && !compareRevisionId
            ? FILE_CHAT_OVERLAY_ACTIVATION.active
            : FILE_CHAT_OVERLAY_ACTIVATION.deferred
        }
        activeSkillFile={{
          skillId,
          path: SKILL_FILE_NAME,
          instruction,
          content: liveMarkdown,
          state,
        }}
      >
        <SkillFileScroll>
          {/* Mounted in both modes: the description saves on blur, so a proposal
          opening must not unmount it mid-edit. */}
          {description}
          {openProposalId === null ? (
            <SettledSkillBody settled={settled} text={liveMarkdown}>
              {liveBody}
            </SettledSkillBody>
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
        </SkillFileScroll>
      </FileViewerWithAI>
    </>
  );
};

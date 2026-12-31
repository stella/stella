import type { ReactNode, Ref } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { MoveToSideIcon } from "@stll/ui/icons";

import { ReaderTextSizePending } from "@/components/legal-reader/reader-text-size.pending";
import { DecisionWorkspacePending } from "@/features/case-law/components/case-viewer/decision-workspace.pending";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import { framePendingView } from "@/routes/-pending-view.logic";
import { OpenOriginalButtonPending } from "@/routes/law/-components/open-original-button.pending";

// The decision page's frame, drawn by both phases: the page and the row the
// reader fills. The page fills it with the decision the route read; the pending phase with the reader's
// layout and the text still to come, so the decision lands where its
// placeholders stood.

/** The header actions a phone leaves out. */
export const WIDE_HEADER_ACTION_CLASS = "hidden md:inline-flex";

/** The decision's page; find attaches its highlights to it. */
export const DecisionReaderFrame = ({
  children,
  panelRef,
}: {
  children: ReactNode;
  panelRef?: Ref<HTMLDivElement> | undefined;
}) => (
  <div className="flex min-h-0 flex-1 flex-col overflow-hidden" ref={panelRef}>
    {children}
  </div>
);

/** The row the reader, or the notice that there is no text, fills. */
export const DecisionReaderContent = ({
  children,
  contentRef,
}: {
  children: ReactNode;
  contentRef?: Ref<HTMLDivElement> | undefined;
}) => (
  <div className="flex min-h-0 flex-1 overflow-hidden" ref={contentRef}>
    {children}
  </div>
);

/** The reader's column, a visitor's and a member's alike. */
export const DecisionReaderColumn = ({ children }: { children: ReactNode }) => (
  <div className="flex min-w-0 flex-1 flex-col overflow-hidden">{children}</div>
);

/**
 * The decision page before its decision is read. Appeal reviews, which arrive
 * with the decision, sit in the top row's actions, so nothing is reserved for
 * them here.
 */
const DecisionReaderPendingView = () => (
  <DecisionReaderFrame>
    <ChromeHeaderActions>
      <ReaderTextSizePending />
      <OpenOriginalButtonPending className={WIDE_HEADER_ACTION_CLASS} />
      <ButtonFace
        className={WIDE_HEADER_ACTION_CLASS}
        size="icon-sm"
        variant="ghost"
      >
        <DirectionalIcon className="size-4" icon={MoveToSideIcon} />
      </ButtonFace>
    </ChromeHeaderActions>
    <DecisionReaderContent>
      <DecisionReaderColumn>
        <DecisionWorkspacePending />
      </DecisionReaderColumn>
    </DecisionReaderContent>
  </DecisionReaderFrame>
);

export const DecisionReaderPending = framePendingView(
  DecisionReaderPendingView,
);

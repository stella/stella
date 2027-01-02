import { useNavigate, useRouter } from "@tanstack/react-router";
import type { RouterHistory } from "@tanstack/react-router";

import type { FileTab } from "@/components/inspector/file-tab";
import {
  hasUnsavedPdfEdits,
  holdInlinePdf,
  releaseInlinePdfTab,
  useInlinePdfTabs,
} from "@/components/inspector/inline-pdf-tabs";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { detached } from "@/lib/detached";
import {
  getCurrentWorkspaceDocument,
  useCurrentWorkspaceView,
} from "@/lib/workspaces/use-workspace-view-params";
import { resolveWorkspaceViewParams } from "@/lib/workspaces/view-params.logic";

/** The field the tab's edits are published as; null when they stay unsaved. */
const publishedFieldId = async (tab: FileTab): Promise<string | null> => {
  const session = useInlinePdfTabs.getState()[tab.id];
  const release = holdInlinePdf(tab.id);
  try {
    if (session && !(await session.editorRef.current?.flush())) {
      return null;
    }
    return useInlinePdfTabs.getState()[tab.id]?.receipt?.fieldId ?? tab.id;
  } finally {
    release();
  }
};

/**
 * What `work` answers, or null when the person went to another page or tab
 * meanwhile, also when they are back by now: what they asked for is over.
 */
const whileStaying = async <T>(
  history: RouterHistory,
  tabId: string,
  work: () => Promise<T>,
): Promise<T | null> => {
  const { href } = history.location;
  const person = { hasLeft: false };
  const look = () => {
    person.hasLeft ||=
      history.location.href !== href ||
      useInspectorTabsStore.getState().activeId !== tabId;
  };
  const stopHistory = history.subscribe(look);
  const stopTabs = useInspectorTabsStore.subscribe(look);
  try {
    const answer = await work();
    look();
    return person.hasLeft ? null : answer;
  } finally {
    stopHistory();
    stopTabs();
  }
};

/**
 * Runs the navigation that moves the tab's file. The side viewer starts over
 * once its tab follows, so it takes no edits while the page loads. Held only
 * after the navigation was let through: nothing reports a refused one.
 */
const holdOnceNavigating = async (
  history: RouterHistory,
  tabId: string,
  run: () => Promise<boolean>,
): Promise<boolean> => {
  let release: (() => void) | undefined;
  const unsubscribe = history.subscribe(() => {
    unsubscribe();
    release = holdInlinePdf(tabId);
  });
  try {
    return await run();
  } finally {
    unsubscribe();
    release?.();
  }
};

type OpenFullViewOptions = {
  carryEditing: boolean;
  /** Runs once the edits are saved, right before the document opens. */
  beforeOpen?: () => Promise<void>;
};

/** Moves an inspector file tab into the full document view and back. The
 * document route is opened under the view it was expanded from, so leaving
 * it returns there even without a history entry (a reload or a shared
 * link); with one, leaving is a history back, the same as the browser's. */
export const useFileFullViewNavigation = () => {
  const router = useRouter();
  const navigate = useNavigate();
  const currentView = useCurrentWorkspaceView();

  const resolveOriginView = (tab: FileTab) =>
    resolveWorkspaceViewParams(tab.workspaceId, currentView);

  /**
   * Publishes the edits made in the tab's PDF and opens the document on the
   * field they were saved as, where its tab follows. Returns false, with the
   * tab as it was, when the save was refused or the person went elsewhere.
   * A refused navigation settles with the next one: the router leaves its
   * promise open until then.
   */
  const openFullView = async (
    tab: FileTab,
    { carryEditing, beforeOpen }: OpenFullViewOptions,
  ): Promise<boolean> => {
    const fieldId = await whileStaying(
      router.history,
      tab.id,
      async () => await publishedFieldId(tab),
    );
    if (fieldId === null) {
      return false;
    }
    if (beforeOpen) {
      const isReady = await whileStaying(router.history, tab.id, async () => {
        await beforeOpen();
        return true;
      });
      if (isReady === null) {
        return false;
      }
    }
    return await holdOnceNavigating(router.history, tab.id, async () => {
      await navigate({
        to: "/workspaces/$workspaceId/$viewId/document",
        params: resolveOriginView(tab),
        search: {
          entity: tab.entityId,
          field: fieldId,
          justification: undefined,
          justificationPage: undefined,
          ...(carryEditing && { editing: true }),
        },
      });
      const opened = getCurrentWorkspaceDocument(router.state.matches);
      if (
        opened?.workspaceId !== tab.workspaceId ||
        opened.fieldId !== fieldId
      ) {
        return false;
      }
      // An edit made while the navigation waited for an answer keeps its tab.
      if (hasUnsavedPdfEdits(tab.id)) {
        return true;
      }
      const receipt = releaseInlinePdfTab(tab.id);
      const inspector = useInspectorTabsStore.getState();
      if (receipt) {
        inspector.replaceFileFieldId(tab.id, fieldId);
      }
      // The document shows the file now, so its tab shows the metadata.
      inspector.setFileMetadataLane(fieldId, "expanded");
      return true;
    });
  };

  const leaveFullView = (tab: FileTab) => {
    useInspectorTabsStore.getState().setFileMetadataLane(tab.id, "closed");
    // Full-view file switches replace their entry, so the previous one is
    // the screen the file was expanded from, scroll and selection intact.
    if (router.history.canGoBack()) {
      router.history.back();
      return;
    }
    detached(
      navigate({
        to: "/workspaces/$workspaceId/$viewId",
        params: resolveOriginView(tab),
      }),
      "file-full-view.leave",
    );
  };

  return { leaveFullView, openFullView };
};

import { useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BRAND_CLAIM } from "@stll/brand/claim";
import { BrandOpening } from "@stll/ui/brand-opening";
import { Skeleton } from "@stll/ui/components/skeleton";

import { AppHeader } from "@/components/app-header";
import { AssistSection } from "@/components/assist-section";
import { FilingSection } from "@/components/filing-section";
import { MailContext } from "@/components/mail-context";
import { Notice } from "@/components/notice";
import type { Translate } from "@/components/panel";
import { SignInPanel } from "@/components/sign-in-panel";
import { assistRequestName } from "@/hooks/assist-turns.logic";
import { createMessageActions } from "@/hooks/message-actions.logic";
import type {
  RunOnMessage,
  SelectionReport,
} from "@/hooks/message-actions.logic";
import { useAssist } from "@/hooks/use-assist";
import { useFileEmail } from "@/hooks/use-file-email";
import { useMailSnapshot } from "@/hooks/use-mail-snapshot";
import { useOutlookAuth } from "@/hooks/use-outlook-auth";
import { useWorkspaceSelection } from "@/hooks/use-workspace-selection";
import { useWorkspaces } from "@/hooks/use-workspaces";
import type { WorkspacesState } from "@/hooks/use-workspaces";
import type { PaneStart } from "@/lib/first-start";
import { compareSelectedMessage, selectedItemId } from "@/outlook";
import type { SelectedItem } from "@/outlook";
import type { MailSnapshot, WorkspaceSummary } from "@/types";

/** `leaving` once the sign-in screen is on view, for as long as the pane is
 *  open: signing out later is not a first start. */
type PaneOpening = "leaving" | "none" | "shown";

export const App = ({ start }: { start: PaneStart }) => {
  const t = useTranslations("outlook");
  const { signIn, signInState, signInUnsupported, signOut, status } =
    useOutlookAuth();

  // Someone signed in has seen stella, and what this Outlook cannot do is said
  // at once.
  const [opening, setOpening] = useState<PaneOpening>(() =>
    start === "first" && status === "signed-out" && !signInUnsupported
      ? "shown"
      : "none",
  );

  let pane: ReactNode;
  if (opening === "shown") {
    // Nobody can reach a screen they cannot see: it comes as the opening
    // leaves.
    pane = null;
  } else if (status === "signed-out") {
    pane = (
      <SignInPanel
        onSignIn={signIn}
        signInState={signInState}
        signInUnsupported={signInUnsupported}
        t={t}
      />
    );
  } else {
    pane = <AuthedApp onSignOut={signOut} t={t} />;
  }

  return (
    <>
      {pane}
      {opening === "none" ? null : (
        // What the person sees, not the page, which can be taller.
        <div className="pointer-events-none fixed inset-0 overflow-hidden">
          <BrandOpening
            claim={BRAND_CLAIM.en}
            leaving={opening === "leaving"}
            onOpened={() => setOpening("leaving")}
          />
        </div>
      )}
    </>
  );
};

/** A press on an email Outlook no longer had as shown: it did nothing, and the
 *  pane says so on the email it then read. */
type MissedPress =
  | { itemInstanceKey: string; type: "edited" | "unreadable" }
  | { itemId: string | null; itemInstanceKey: string; type: "moved" };

const missedPressMessage = (
  missedPress: MissedPress | null,
  snapshot: MailSnapshot,
): "draftChanged" | "itemMovedOn" | "outlookSilent" | null => {
  if (missedPress === null) {
    return null;
  }
  const isSameInstance =
    missedPress.itemInstanceKey === snapshot.itemInstanceKey;
  switch (missedPress.type) {
    case "edited":
      return isSameInstance ? "draftChanged" : null;
    case "unreadable":
      return isSameInstance ? "outlookSilent" : null;
    case "moved":
      // Outlook's own report of the switch gives the message a new instance.
      return isSameInstance ||
        (missedPress.itemId !== null && missedPress.itemId === snapshot.itemId)
        ? "itemMovedOn"
        : null;
    default:
      missedPress satisfies never;
      return panic("Unknown missed press");
  }
};

const AuthedApp = ({
  onSignOut,
  t,
}: {
  onSignOut: () => void;
  t: Translate;
}) => {
  const {
    isShown,
    loadLatest,
    refresh,
    reread,
    state: loadState,
  } = useMailSnapshot({ errorFallback: t("loadError") });
  const matters = useWorkspaces();
  const [missedPress, setMissedPress] = useState<MissedPress | null>(null);

  const [messageActions] = useState(createMessageActions);

  const reportSelection = (
    selection: SelectionReport,
    { itemInstanceKey }: MailSnapshot,
  ) => {
    switch (selection) {
      case "same":
        setMissedPress(null);
        return;
      case "edited":
        // Most likely the same draft, edited: its answers and drafts stay.
        setMissedPress({ itemInstanceKey, type: "edited" });
        reread();
        return;
      case "unreadable":
        setMissedPress({ itemInstanceKey, type: "unreadable" });
        return;
      case "other":
        setMissedPress({
          itemId: selectedItemId(),
          itemInstanceKey: refresh(),
          type: "moved",
        });
        return;
      default:
        selection satisfies never;
        panic("Unknown selection report");
    }
  };

  const snapshot = loadState.type === "ready" ? loadState.snapshot : null;
  const missedMessage =
    snapshot === null ? null : missedPressMessage(missedPress, snapshot);

  return (
    <div className="min-h-dvh">
      <AppHeader
        onRefresh={() => {
          refresh();
          matters.reload();
        }}
        onSignOut={onSignOut}
      />
      <div className="flex flex-col gap-6 px-3 pt-1 pb-6">
        {loadState.type === "loading" ? <PaneSkeleton t={t} /> : null}
        {loadState.type === "error" ? (
          <Notice role="alert" title={t("loadError")} tone="risk">
            {loadState.message}
          </Notice>
        ) : null}
        {missedMessage === null ? null : (
          <p
            className="text-muted-foreground px-1 text-xs text-pretty"
            role="status"
          >
            {t(missedMessage)}
          </p>
        )}
        {snapshot ? (
          <MessageApp
            key={snapshot.itemInstanceKey}
            loadLatest={loadLatest}
            matters={matters.state}
            onReloadMatters={matters.reload}
            runOnMessage={async (name, action) =>
              await messageActions.run({
                action,
                compare: compareSelectedMessage,
                isShown,
                name,
                report: (selection) => reportSelection(selection, snapshot),
                snapshot,
              })
            }
            snapshot={snapshot}
            t={t}
          />
        ) : null}
      </div>
    </div>
  );
};

/** The signed-in pane's shape while the email loads: context, then a matter row. */
const PaneSkeleton = ({ t }: { t: Translate }) => (
  <div aria-label={t("loading")} className="flex flex-col gap-6" role="status">
    <div className="flex flex-col gap-1.5 px-1">
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-3 w-1/2" />
    </div>
    <div className="flex flex-col gap-2">
      <Skeleton className="mx-1 h-3.5 w-16" />
      <Skeleton className="h-15 w-full rounded-xl" />
      <Skeleton className="h-10 w-full rounded-lg" />
    </div>
  </div>
);

const NO_WORKSPACES: WorkspaceSummary[] = [];

const MessageApp = ({
  loadLatest,
  matters,
  onReloadMatters,
  runOnMessage,
  snapshot,
  t,
}: {
  loadLatest: (selected: SelectedItem) => Promise<MailSnapshot>;
  matters: WorkspacesState;
  onReloadMatters: () => void;
  runOnMessage: RunOnMessage;
  snapshot: MailSnapshot;
  t: Translate;
}) => {
  const workspaces =
    matters.type === "ready" ? matters.workspaces : NO_WORKSPACES;
  const {
    filteredWorkspaces,
    query,
    selectedWorkspace,
    setQuery,
    setSelectedWorkspaceId,
    suggestedWorkspaceId,
  } = useWorkspaceSelection({ snapshot, workspaces });
  const suggestedWorkspace =
    workspaces.find((workspace) => workspace.id === suggestedWorkspaceId) ??
    null;
  // The matter in view: the one chosen, else the one the email points to.
  // Filing still waits for the user's click on it.
  const target = selectedWorkspace ?? suggestedWorkspace;

  const assist = useAssist(t("aiErrorFallback"));
  const fileEmail = useFileEmail({
    attachmentError: t("attachmentReadError"),
    attachmentRequirement: t("fileNeedsNewerOutlook"),
    errorFallback: t("saveErrorFallback"),
    noFileColumn: t("noFileColumn"),
    notFinalized: t("saveNotFinalized"),
    tooLarge: t("emailTooLarge"),
  });

  const workspaceId = target?.id ?? null;

  return (
    <>
      <MailContext snapshot={snapshot} t={t} />
      <FilingSection
        fileSupport={snapshot.fileSupport}
        matches={filteredWorkspaces}
        matters={matters}
        onChoose={setSelectedWorkspaceId}
        onFile={(workspace) =>
          fileEmail.save({ loadLatest, runOnMessage, workspace })
        }
        onQueryChange={setQuery}
        onReloadMatters={onReloadMatters}
        query={query}
        saveState={fileEmail.state}
        t={t}
        target={target}
        targetIsSuggestion={
          selectedWorkspace === null && suggestedWorkspace !== null
        }
      />
      <AssistSection
        isBusy={assist.isBusy}
        matter={target}
        onAsk={async ({ onAsked, ...request }) => {
          await runOnMessage(
            assistRequestName({ ...request, workspaceId }),
            async () => {
              onAsked();
              await assist.ask({ ...request, snapshot, workspaceId });
            },
          );
        }}
        onRetry={async (turn) => {
          await runOnMessage(
            assistRequestName({ ...turn, workspaceId }),
            async () => await assist.retry(turn.id, { snapshot, workspaceId }),
          );
        }}
        runOnMessage={runOnMessage}
        snapshot={snapshot}
        t={t}
        turns={assist.turns}
      />
    </>
  );
};

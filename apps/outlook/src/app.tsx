import { useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import { BRAND_CLAIM } from "@stll/brand/claim";
import { BrandOpening } from "@stll/ui/brand-opening";
import { Button } from "@stll/ui/components/button";
import { Skeleton } from "@stll/ui/components/skeleton";
import { Heading } from "@stll/ui/heading";
import { MailIcon } from "@stll/ui/icons";
import { List, ListGroup } from "@stll/ui/list";
import { StatusMark } from "@stll/ui/status-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import { AppHeader } from "@/components/app-header";
import { AssistSection } from "@/components/assist-section";
import { FilingSection, matterInView } from "@/components/filing-section";
import type { MatterView } from "@/components/filing-section";
import { PaneRow, RowMark } from "@/components/panel";
import type { Translate } from "@/components/panel";
import { SignInPanel } from "@/components/sign-in-panel";
import {
  assistRequestName,
  type AssistSkill,
} from "@/hooks/assist-turns.logic";
import { createMessageActions } from "@/hooks/message-actions.logic";
import type {
  RunOnMessage,
  SelectionReport,
} from "@/hooks/message-actions.logic";
import { useAssist } from "@/hooks/use-assist";
import { useFileEmail } from "@/hooks/use-file-email";
import { useMailSnapshot } from "@/hooks/use-mail-snapshot";
import type { MailSnapshotState } from "@/hooks/use-mail-snapshot";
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
  const locale = useLocale();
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
            claim={BRAND_CLAIM[locale]}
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
  } = useMailSnapshot();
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

  // Until the next email is read the former one stays, out of reach.
  const isCatchingUp = loadState.type === "loading";
  const snapshot = shownSnapshot(loadState);
  const missedMessage =
    snapshot === null || isCatchingUp
      ? null
      : missedPressMessage(missedPress, snapshot);

  return (
    <div className="flex min-h-dvh flex-col">
      <AppHeader
        onRefresh={() => {
          refresh();
          matters.reload();
        }}
        onSignOut={onSignOut}
      />
      {snapshot === null ? (
        <NothingToShow
          onRefresh={() => {
            refresh();
          }}
          state={loadState}
          t={t}
        />
      ) : (
        <MessageApp
          isCatchingUp={isCatchingUp}
          key={snapshot.itemInstanceKey}
          loadLatest={loadLatest}
          matters={matters.state}
          missedMessage={missedMessage === null ? null : t(missedMessage)}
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
      )}
    </div>
  );
};

const shownSnapshot = (state: MailSnapshotState): MailSnapshot | null => {
  switch (state.type) {
    case "ready":
      return state.snapshot;
    case "loading":
      return state.former;
    case "error":
    case "none":
      return null;
    default:
      state satisfies never;
      return panic("Unknown email state");
  }
};

/** The signed-in pane without an email: none yet, none open, or none read. */
const NothingToShow = ({
  onRefresh,
  state,
  t,
}: {
  onRefresh: () => void;
  state: MailSnapshotState;
  t: Translate;
}) => {
  switch (state.type) {
    case "loading":
    case "ready":
      return <PaneSkeleton t={t} />;
    case "none":
      return (
        <div className="px-4 pt-5">
          <Heading level={1} variant="title">
            {t("noEmail")}
          </Heading>
        </div>
      );
    case "error":
      return (
        <div className="px-3 pt-4">
          <List>
            <PaneRow
              action={
                <Button onClick={onRefresh} size="sm">
                  {t("tryAgain")}
                </Button>
              }
              mark={<StatusMark status="failed" />}
              note={state.message}
              role="alert"
            >
              {t("emailLoadError")}
            </PaneRow>
          </List>
        </div>
      );
    default:
      state satisfies never;
      return panic("Unknown email state");
  }
};

/** The matter's card while the email loads. */
const PaneSkeleton = ({ t }: { t: Translate }) => (
  <div className="px-3 pt-4">
    <div aria-label={t("loading")} role="status">
      <ListGroup>
        <div className="flex min-h-7 items-center px-1">
          <Skeleton className="h-3.5 w-28" />
        </div>
        <List>
          <li className="flex items-start gap-3 px-3 py-3.5">
            <Skeleton className="mt-1 size-6 rounded-md" />
            <div className="flex flex-1 flex-col gap-2 pt-1">
              <Skeleton className="h-6 w-4/5" />
              <Skeleton className="h-6 w-1/2" />
              <Skeleton className="h-3 w-3/5" />
            </div>
          </li>
          <li className="flex min-h-14 items-center gap-3 px-3">
            <RowMark>
              <MailIcon className="size-4" />
            </RowMark>
            <Skeleton className="h-3.5 w-40" />
          </li>
        </List>
      </ListGroup>
    </div>
  </div>
);

const NO_WORKSPACES: WorkspaceSummary[] = [];

const MessageApp = ({
  isCatchingUp,
  loadLatest,
  matters,
  missedMessage,
  onReloadMatters,
  runOnMessage,
  snapshot,
  t,
}: {
  isCatchingUp: boolean;
  loadLatest: (selected: SelectedItem) => Promise<MailSnapshot>;
  matters: WorkspacesState;
  /** Why the last press did nothing, when it did nothing. */
  missedMessage: string | null;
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

  const assist = useAssist({
    fallback: t("aiErrorFallback"),
    skillNeedsChat: t("skillNeedsChat"),
    skillNotFound: t("skillNotFound"),
  });
  const fileEmail = useFileEmail({
    attachmentError: t("attachmentReadError"),
    attachmentRequirement: t("fileNeedsNewerOutlook"),
    noFileColumn: t("noFileColumn"),
    tooLarge: t("emailTooLarge"),
  });

  const [pickedSkill, setSkill] = useState<AssistSkill | null>(null);
  const [matterView, setMatterView] = useState<MatterView>("card");
  const [placedDrafts, setPlacedDrafts] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const newest = assist.turns.at(-1);
  const hasOpenDraft =
    newest?.kind === "draft" &&
    newest.state.type === "ready" &&
    !placedDrafts.has(newest.id);

  // Questions draw on the matter the pane shows, wherever its subject points.
  const matter = matterInView(fileEmail.state, target);
  const workspaceId = matter?.id ?? null;

  return (
    <AssistSection
      pickedSkill={pickedSkill}
      setSkill={setSkill}
      isBusy={assist.isBusy}
      isCatchingUp={isCatchingUp}
      onAsk={async ({ onAsked, ...request }) => {
        await runOnMessage(
          assistRequestName({ ...request, workspaceId }),
          async () => {
            onAsked();
            setMatterView("line");
            await assist.ask({ ...request, snapshot, workspaceId });
          },
        );
      }}
      onPlacedChange={(turnId, isPlaced) =>
        setPlacedDrafts((current) => {
          if (current.has(turnId) === isPlaced) {
            return current;
          }
          const next = new Set(current);
          if (isPlaced) {
            next.add(turnId);
          } else {
            next.delete(turnId);
          }
          return next;
        })
      }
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
      workspaceId={workspaceId}
    >
      {isCatchingUp ? (
        <p className="text-muted-foreground -mb-2 flex items-center gap-1.5 px-1 text-xs">
          <MailIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <TruncatedText>
            <bdi>{snapshot.subject || t("subjectFallback")}</bdi>
          </TruncatedText>
        </p>
      ) : null}
      {missedMessage === null ? null : (
        <p
          className="text-muted-foreground -mb-2 px-1 text-xs text-pretty"
          role="status"
        >
          {missedMessage}
        </p>
      )}
      <FilingSection
        isCatchingUp={isCatchingUp}
        isQuiet={hasOpenDraft || snapshot.mode === "compose"}
        matches={filteredWorkspaces}
        matters={matters}
        onChoose={(id) => {
          if (id !== workspaceId) {
            setSkill(null);
          }
          setSelectedWorkspaceId(id);
          setQuery("");
          setMatterView(assist.turns.length === 0 ? "card" : "line");
        }}
        onFile={(workspace) =>
          fileEmail.save({ loadLatest, runOnMessage, workspace })
        }
        onQueryChange={setQuery}
        onReloadMatters={onReloadMatters}
        onReread={() => {
          // Only the email shown is read again under its own conversation.
          void runOnMessage("reread", loadLatest).catch(() => undefined);
        }}
        onViewChange={setMatterView}
        query={query}
        saveState={fileEmail.state}
        snapshot={snapshot}
        t={t}
        target={target}
        targetIsSuggestion={
          selectedWorkspace === null && suggestedWorkspace !== null
        }
        view={matterView}
      />
    </AssistSection>
  );
};

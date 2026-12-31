import type { ReactNode } from "react";

import { panic } from "better-result";

import { CappedItems } from "@stll/ui/capped-items";
import { Button } from "@stll/ui/components/button";
import { Skeleton } from "@stll/ui/components/skeleton";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { Heading } from "@stll/ui/heading";
import { AlertTriangleIcon, ChevronDownIcon, MailIcon } from "@stll/ui/icons";
import {
  List,
  ListEmpty,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import { MatterIcon } from "@stll/ui/matter-icon";
import { SearchField } from "@stll/ui/search-field";
import { StatusMark } from "@stll/ui/status-mark";

import { Panel, PaneRow } from "@/components/panel";
import type { Translate } from "@/components/panel";
import { StellaLink } from "@/components/stella-link";
import { env } from "@/env";
import {
  type FileEmailState,
  pendingFinalizeWorkspace,
} from "@/hooks/use-file-email";
import type { WorkspacesState } from "@/hooks/use-workspaces";
import { keepKeyboardPlace } from "@/lib/keyboard-place";
import { listedAttachments } from "@/lib/mail-snapshot";
import { buildMatterUrl, buildSavedEmailUrl } from "@/lib/saved-email-url";
import type { MailSnapshot, WorkspaceSummary } from "@/types";

/** Matters shown before "Show more": about what one look at the pane holds. */
const VISIBLE_MATTERS = 5;

type FiledState = Extract<FileEmailState, { type: "complete" }>;

/** Where filing this email stands: one fact and, at most, one thing to do. */
type Filing =
  | { type: "ready" }
  | { type: "running" }
  | { filed: FiledState; type: "filed" }
  | { reason: string | null; type: "failed" }
  /** Uploaded; stella has not confirmed it. Filing again finishes it. */
  | { type: "unconfirmed" }
  /** This Outlook has no way to hand over the attachments (before 1.8). */
  | { type: "too-old" }
  /** Outlook has the way, and it failed. */
  | { type: "unreadable" };

const filingOf = (
  saveState: FileEmailState,
  fileSupport: MailSnapshot["fileSupport"],
): Filing => {
  switch (saveState.type) {
    case "complete":
      return { filed: saveState, type: "filed" };
    case "finalizing":
    case "reading":
    case "uploading":
      return { type: "running" };
    case "error":
      return saveState.retry === null
        ? { reason: saveState.reason, type: "failed" }
        : { type: "unconfirmed" };
    case "idle":
      break;
    default:
      saveState satisfies never;
      return panic("Unknown filing state");
  }
  if (fileSupport.status === "available") {
    return { type: "ready" };
  }
  switch (fileSupport.reason) {
    case "requirement-unsupported":
      return { type: "too-old" };
    case "api-unavailable":
    case "read-failed":
      return { type: "unreadable" };
    default:
      fileSupport.reason satisfies never;
      return panic("Unknown filing support reason");
  }
};

/** The matter is settled while the email is on its way there or arrived. */
const canChangeMatter = ({ type }: Filing): boolean =>
  type !== "filed" && type !== "running" && type !== "unconfirmed";

/**
 * How the matter is shown: `card` with everything about it, `line` once the
 * conversation has the pane, `picker` while another one is chosen.
 */
export type MatterView = "card" | "line" | "picker";

type FilingSectionProps = {
  /** The pane still shows the former email: nothing here can be pressed. */
  isCatchingUp: boolean;
  /** Something else in the pane is the next step, so filing steps back. */
  isQuiet: boolean;
  /** The matters the search leaves, all of them without one. */
  matches: WorkspaceSummary[];
  matters: WorkspacesState;
  onChoose: (workspaceId: string) => void;
  onFile: (workspace: WorkspaceSummary) => void;
  onQueryChange: (value: string) => void;
  onReloadMatters: () => void;
  /** Reads the email again, after Outlook kept its attachments back. */
  onReread: () => void;
  onViewChange: (view: MatterView) => void;
  query: string;
  saveState: FileEmailState;
  snapshot: MailSnapshot;
  /** The matter the email goes to: the one chosen, else the suggestion. */
  target: WorkspaceSummary | null;
  targetIsSuggestion: boolean;
  t: Translate;
  view: MatterView;
};

/**
 * The matter the pane shows, which questions draw on too. An upload awaiting
 * confirmation keeps its matter until it is finished; filing it elsewhere
 * could leave the email in two matters. A filed email stays where it went.
 */
export const matterInView = (
  saveState: FileEmailState,
  target: WorkspaceSummary | null,
): WorkspaceSummary | null =>
  saveState.type === "complete"
    ? saveState.workspace
    : (pendingFinalizeWorkspace(saveState) ?? target);

/** The matter this email belongs to, and filing it there. */
export const FilingSection = (props: FilingSectionProps) => {
  const { onViewChange, saveState, snapshot, t, target, view } = props;
  const filing = filingOf(saveState, snapshot.fileSupport);
  const matter = matterInView(saveState, target);

  if (matter === null) {
    return view === "line" ? (
      <List>
        <PaneRow
          action={
            <Button
              onClick={() => onViewChange("picker")}
              size="sm"
              variant="outline"
            >
              {t("chooseMatter")}
            </Button>
          }
          mark={<MatterIcon className="size-4" variant="none" />}
        >
          {t("noMatter")}
        </PaneRow>
      </List>
    ) : (
      <MatterPicker {...props} current={null} />
    );
  }
  if (view === "picker" && canChangeMatter(filing)) {
    return <MatterPicker {...props} current={matter} />;
  }
  return view === "line" ? (
    <MatterLine {...props} filing={filing} matter={matter} />
  ) : (
    <MatterCard {...props} filing={filing} matter={matter} />
  );
};

type MatterProps = FilingSectionProps & {
  filing: Filing;
  matter: WorkspaceSummary;
};

const matterMeta = ({ clientName, reference }: WorkspaceSummary): string =>
  [clientName, reference].filter(Boolean).join(" · ");

const cardTitle = ({
  filing,
  t,
  targetIsSuggestion,
}: Pick<MatterProps, "filing" | "t" | "targetIsSuggestion">): string => {
  if (filing.type === "running") {
    return t("filing");
  }
  if (filing.type === "filed") {
    return t("filed");
  }
  return targetIsSuggestion && filing.type !== "unconfirmed"
    ? t("suggestedMatter")
    : t("matter");
};

const MatterCard = (props: MatterProps) => {
  const { filing, isCatchingUp, matter, onViewChange, t } = props;
  const meta = matterMeta(matter);
  return (
    <Panel
      action={
        canChangeMatter(filing) ? (
          <Button
            disabled={isCatchingUp}
            disabledReason={t("loading")}
            onClick={() => onViewChange("picker")}
            size="xs"
            variant="ghost"
          >
            {t("changeMatter")}
          </Button>
        ) : undefined
      }
      title={cardTitle(props)}
    >
      <List>
        <li className="flex items-start gap-3 px-3 py-3.5">
          <MatterIcon className="mt-1 size-6 shrink-0" matter={matter} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <Heading
              className="text-start wrap-anywhere"
              level={1}
              variant="title"
            >
              <bdi>{matter.name}</bdi>
            </Heading>
            {meta === "" ? null : (
              <span className="text-muted-foreground text-xs">
                <bdi>{meta}</bdi>
              </span>
            )}
            <span className="text-muted-foreground text-xs">
              {t("answersUse")}
            </span>
          </div>
        </li>
        <FileRow {...props} />
      </List>
    </Panel>
  );
};

/** What goes to the matter, in the words of the email in view. */
const emailText = (
  snapshot: MailSnapshot,
  attachedFiles: number | null,
  t: Translate,
): string =>
  snapshot.mode === "compose"
    ? t("thisDraft")
    : t("emailWithAttachments", {
        count:
          attachedFiles ??
          listedAttachments(snapshot).filter(({ isInline }) => !isInline)
            .length,
      });

const FileRow = (props: MatterProps) => {
  const { filing, snapshot, t } = props;
  const action = <FileAction {...props} />;
  switch (filing.type) {
    case "ready":
      return (
        <PaneRow action={action} mark={<MailIcon className="size-4" />}>
          {emailText(snapshot, null, t)}
        </PaneRow>
      );
    case "running":
      return (
        <PaneRow
          action={action}
          mark={<StatusMark status="running" />}
          role="status"
        >
          {emailText(snapshot, null, t)}
        </PaneRow>
      );
    case "filed":
      return (
        <PaneRow
          action={action}
          mark={
            <StatusMark
              className="text-success-foreground"
              label={t("filed")}
              status="done"
            />
          }
          role="status"
        >
          <FiledText filed={filing.filed} snapshot={snapshot} t={t} />
        </PaneRow>
      );
    case "failed":
      return (
        <PaneRow
          action={action}
          mark={<StatusMark status="failed" />}
          note={filing.reason}
          role="alert"
        >
          {t("notFiled")}
        </PaneRow>
      );
    case "unconfirmed":
      return (
        <PaneRow action={action} mark={<WarningMark />} role="alert">
          {t("notConfirmed")}
        </PaneRow>
      );
    case "too-old":
      return (
        <PaneRow action={action} mark={<WarningMark />}>
          <DottedDetail
            detail={t("fileNeedsNewerOutlook")}
            title={t("fileNeedsNewerOutlookTitle")}
          >
            {t("cannotBeFiled")}
          </DottedDetail>
        </PaneRow>
      );
    case "unreadable":
      return (
        <PaneRow action={action} mark={<WarningMark />}>
          {t("attachmentsUnread")}
        </PaneRow>
      );
    default:
      filing satisfies never;
      return panic("Unknown filing");
  }
};

const WarningMark = () => (
  <AlertTriangleIcon
    aria-hidden="true"
    className="text-warning-foreground size-4"
  />
);

const FiledText = ({
  filed: { attachedFiles, skippedAttachments },
  snapshot,
  t,
}: {
  filed: FiledState;
  snapshot: MailSnapshot;
  t: Translate;
}) => {
  const email = emailText(snapshot, attachedFiles, t);
  return (
    <span>
      {skippedAttachments.length === 0
        ? email
        : t.rich("filedWithout", {
            count: skippedAttachments.length,
            email,
            missing: (chunks) => (
              <DottedDetail
                detail={t("filedWithoutDetail", {
                  names: skippedAttachments.join(", "),
                })}
                title={t("filedWithoutTitle")}
              >
                {chunks}
              </DottedDetail>
            ),
          })}
    </span>
  );
};

/** The one thing to do about filing now; the same on the card and the line. */
const FileAction = ({
  filing,
  isCatchingUp,
  isQuiet,
  matter,
  onFile,
  onReread,
  t,
}: MatterProps): ReactNode => {
  const isFiling = filing.type === "running";
  const file = (label: string) => (
    <Button
      disabled={isCatchingUp || isFiling}
      disabledReason={isFiling ? t("filing") : t("loading")}
      onClick={() => onFile(matter)}
      size="sm"
      variant={isQuiet ? "outline" : "default"}
    >
      {label}
    </Button>
  );
  switch (filing.type) {
    // The button stays while it works, so the keyboard keeps its place.
    case "ready":
    case "running":
      return file(t("file"));
    case "filed": {
      const { entityId, fieldId, workspaceId } = filing.filed.result;
      return (
        <StellaLink
          // It takes the place of the button that filed the email.
          ref={keepKeyboardPlace}
          href={buildSavedEmailUrl({
            baseUrl: env.webOrigin,
            entityId,
            fieldId,
            workspaceId,
          })}
        >
          {t("open")}
        </StellaLink>
      );
    }
    case "failed":
      return file(t("tryAgain"));
    case "unconfirmed":
      return file(t("finish"));
    case "too-old":
      return (
        <StellaLink
          href={buildMatterUrl({
            baseUrl: env.webOrigin,
            workspaceId: matter.id,
          })}
        >
          {t("openMatter")}
        </StellaLink>
      );
    case "unreadable":
      return (
        <Button
          disabled={isCatchingUp}
          disabledReason={t("loading")}
          onClick={onReread}
          size="sm"
          variant="outline"
        >
          {t("tryAgain")}
        </Button>
      );
    default:
      filing satisfies never;
      return panic("Unknown filing");
  }
};

const lineNote = ({
  filing,
  t,
  targetIsSuggestion,
}: Pick<MatterProps, "filing" | "t" | "targetIsSuggestion">): string | null => {
  switch (filing.type) {
    case "failed":
      return t("notFiled");
    case "unconfirmed":
      return t("notConfirmed");
    case "too-old":
      return t("cannotBeFiled");
    case "unreadable":
      return t("attachmentsUnread");
    case "ready":
      return targetIsSuggestion ? t("suggested") : null;
    case "filed": {
      const count = filing.filed.skippedAttachments.length;
      return count === 0 ? null : t("withoutPictures", { count });
    }
    case "running":
      return null;
    default:
      filing satisfies never;
      return panic("Unknown filing");
  }
};

/** The matter in one row, so the conversation has the pane. */
const MatterLine = (props: MatterProps) => {
  const { filing, isCatchingUp, matter, onViewChange, t } = props;
  const note = lineNote(props);
  return (
    <List>
      <ListItem className="px-3">
        <Button
          aria-expanded={false}
          className="flex min-w-0 flex-1 items-center gap-3"
          disabled={isCatchingUp}
          disabledReason={t("loading")}
          onClick={() => onViewChange("card")}
          tooltip={matter.name}
          variant="plain"
        >
          <MatterIcon className="size-6 shrink-0" matter={matter} />
          <span className="flex min-w-0 flex-col text-start">
            <span className="flex min-w-0 items-center gap-1">
              <ListItemTitle className="min-w-0">
                <bdi>{matter.name}</bdi>
              </ListItemTitle>
              <ChevronDownIcon className="text-muted-foreground size-4 shrink-0" />
            </span>
            {note === null ? null : (
              <span className="text-muted-foreground text-xs font-normal">
                {note}
              </span>
            )}
          </span>
        </Button>
        <ListItemActions>
          <span className="contents" role="status">
            {filing.type === "running" ? (
              <StatusMark label={t("filing")} status="running" />
            ) : null}
            {filing.type === "filed" ? (
              <StatusMark
                className="text-success-foreground"
                label={t("filed")}
                status="done"
              />
            ) : null}
            {filing.type === "failed" || filing.type === "unconfirmed" ? (
              <span className="sr-only">{note}</span>
            ) : null}
          </span>
          <FileAction {...props} />
        </ListItemActions>
      </ListItem>
    </List>
  );
};

type MatterPickerProps = FilingSectionProps & {
  /** The matter in place until another one is chosen. */
  current: WorkspaceSummary | null;
};

const MatterPicker = (props: MatterPickerProps) => {
  const { matters, onReloadMatters, t } = props;
  switch (matters.type) {
    case "failed":
      return (
        <List>
          <PaneRow
            action={
              <Button onClick={onReloadMatters} size="sm">
                {t("tryAgain")}
              </Button>
            }
            mark={<StatusMark status="failed" />}
            note={matters.reason}
            role="alert"
          >
            {t("matterLoadError")}
          </PaneRow>
        </List>
      );
    case "loading":
      return <MatterPickerSkeleton t={t} />;
    case "ready":
      return matters.workspaces.length === 0 ? (
        <List>
          <PaneRow
            action={
              <StellaLink href={env.webOrigin}>
                {t("createInStella")}
              </StellaLink>
            }
            mark={<MatterIcon className="size-4" variant="none" />}
          >
            {t("noMatters")}
          </PaneRow>
        </List>
      ) : (
        <MatterChoice {...props} />
      );
    default:
      matters satisfies never;
      return panic("Unknown matters state");
  }
};

const SKELETON_NAMES = ["w-44", "w-52", "w-36", "w-48"] as const;

const MatterPickerSkeleton = ({ t }: { t: Translate }) => (
  <Panel title={t("recentMatters")}>
    <div aria-label={t("loadingMatters")} role="status">
      <List>
        {SKELETON_NAMES.map((width) => (
          <li className="flex min-h-14 items-center gap-3 px-3" key={width}>
            <Skeleton className="size-6 rounded-md" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className={`h-3.5 ${width}`} />
              <Skeleton className="h-3 w-36" />
            </div>
          </li>
        ))}
      </List>
    </div>
  </Panel>
);

const MatterChoice = ({
  current,
  isCatchingUp,
  matches,
  onChoose,
  onQueryChange,
  onViewChange,
  query,
  t,
  view,
}: MatterPickerProps) => (
  <Panel
    action={
      current === null ? undefined : (
        <Button
          onClick={() => {
            onQueryChange("");
            onViewChange("card");
          }}
          size="xs"
          variant="ghost"
        >
          {t("cancel")}
        </Button>
      )
    }
    title={query.trim() === "" ? t("recentMatters") : t("matters")}
  >
    <SearchField
      aria-label={t("matterSearch")}
      autoFocus={view === "picker"}
      clearLabel={t("clearSearch")}
      onValueChange={onQueryChange}
      placeholder={t("matterSearch")}
      value={query}
    />
    <List>
      {matches.length === 0 ? (
        <ListEmpty className="px-3">
          {t("noMatterMatches", { query: query.trim() })}
        </ListEmpty>
      ) : (
        <CappedItems
          className="ms-9"
          items={matches}
          labels={{
            showMore: (hidden) => t("showMoreMatters", { count: hidden }),
          }}
          limit={VISIBLE_MATTERS}
          placement="list"
        >
          {(workspace) => {
            const isCurrent = workspace.id === current?.id;
            const meta = matterMeta(workspace);
            return (
              <ListItem
                className="px-3"
                key={workspace.id}
                render={
                  <Button
                    aria-pressed={isCurrent}
                    disabled={isCatchingUp}
                    disabledReason={t("loading")}
                    onClick={() => onChoose(workspace.id)}
                    variant="plain"
                  />
                }
                surface={isCurrent ? "current" : "plain"}
              >
                <MatterIcon className="size-6 shrink-0" matter={workspace} />
                <ListItemContent>
                  <ListItemTitle>
                    <bdi>{workspace.name}</bdi>
                  </ListItemTitle>
                  {meta === "" ? null : (
                    <ListItemDescription>
                      <bdi>{meta}</bdi>
                    </ListItemDescription>
                  )}
                </ListItemContent>
              </ListItem>
            );
          }}
        </CappedItems>
      )}
    </List>
  </Panel>
);

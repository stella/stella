import { useState } from "react";

import { panic } from "better-result";

import { Badge } from "@stll/ui/badge";
import { CappedItems } from "@stll/ui/capped-items";
import { Button } from "@stll/ui/components/button";
import { Skeleton } from "@stll/ui/components/skeleton";
import { ExternalLinkIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/lib/utils";
import {
  List,
  ListEmpty,
  ListGroupCount,
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { MatterIcon } from "@stll/ui/matter-icon";
import { SearchField } from "@stll/ui/search-field";
import { StatusMark } from "@stll/ui/status-mark";

import { Notice } from "@/components/notice";
import { Panel } from "@/components/panel";
import type { Translate } from "@/components/panel";
import { env } from "@/env";
import {
  type FileEmailState,
  isFileEmailActive,
  pendingFinalizeWorkspace,
} from "@/hooks/use-file-email";
import type { WorkspacesState } from "@/hooks/use-workspaces";
import { buildSavedEmailUrl } from "@/lib/saved-email-url";
import type { MessageFileSupport, WorkspaceSummary } from "@/types";

/** Matters shown before "Show more": about what one look at the pane holds. */
const VISIBLE_MATTERS = 6;

/**
 * Why this email cannot be filed from this Outlook, or null when it can.
 * An older Outlook (before Mailbox 1.8) cannot hand over attachments; the
 * add-in refuses rather than file the email without them.
 */
const fileUnavailableMessage = (
  fileSupport: MessageFileSupport,
  t: Translate,
): string | null => {
  if (fileSupport.status === "available") {
    return null;
  }
  switch (fileSupport.reason) {
    case "requirement-unsupported":
      return t("fileNeedsNewerOutlook");
    case "api-unavailable":
    case "read-failed":
      return t("fileAttachmentsUnreadable");
    default:
      fileSupport.reason satisfies never;
      return panic("Unknown filing support reason");
  }
};

type FilingSectionProps = {
  /** Whether this Outlook can hand over the whole email for filing. */
  fileSupport: MessageFileSupport;
  /** The matters the search leaves, all of them without one. */
  matches: WorkspaceSummary[];
  matters: WorkspacesState;
  onChoose: (workspaceId: string) => void;
  onFile: (workspace: WorkspaceSummary) => void;
  onQueryChange: (value: string) => void;
  onReloadMatters: () => void;
  query: string;
  saveState: FileEmailState;
  /** The matter the email goes to: the one chosen, else the suggestion. */
  target: WorkspaceSummary | null;
  targetIsSuggestion: boolean;
  t: Translate;
};

type OpenFilingState = Exclude<FileEmailState, { type: "complete" }>;

/**
 * Filing in one step. With a matter in view (suggested from the email, or
 * chosen) the section is that matter and one button; the full list opens
 * only on "Change". Once filed, it says where.
 */
export const FilingSection = (props: FilingSectionProps) => {
  const { saveState, t } = props;
  switch (saveState.type) {
    case "complete":
      return <FiledPanel saveState={saveState} t={t} />;
    case "error":
    case "finalizing":
    case "idle":
    case "reading":
    case "uploading":
      return <FilingPanel {...props} saveState={saveState} />;
    default:
      saveState satisfies never;
      return panic("Unknown filing state");
  }
};

const FiledPanel = ({
  saveState,
  t,
}: {
  saveState: Extract<FileEmailState, { type: "complete" }>;
  t: Translate;
}) => (
  <Panel
    action={
      <Button
        render={
          <a
            href={buildSavedEmailUrl({
              baseUrl: env.webOrigin,
              entityId: saveState.result.entityId,
              fieldId: saveState.result.fieldId,
              workspaceId: saveState.result.workspaceId,
            })}
            rel="noreferrer"
            target="_blank"
          />
        }
        size="xs"
        variant="ghost"
      >
        {t("openSavedEmail")}
        <ExternalLinkIcon />
      </Button>
    }
    title={t("chooseMatter")}
  >
    <FiledRow saveState={saveState} t={t} />
  </Panel>
);

const fileButtonLabel = (state: OpenFilingState, t: Translate): string => {
  switch (state.type) {
    case "error":
      return state.retry === null ? t("fileEmail") : t("finishSaving");
    case "finalizing":
      return t("finishSaving");
    case "idle":
    case "reading":
    case "uploading":
      return t("fileEmail");
    default:
      state satisfies never;
      return panic("Unknown filing state");
  }
};

const FilingPanel = ({
  fileSupport,
  matches,
  matters,
  onChoose,
  onFile,
  onQueryChange,
  onReloadMatters,
  query,
  saveState,
  target,
  targetIsSuggestion,
  t,
}: FilingSectionProps & { saveState: OpenFilingState }) => {
  const [picking, setPicking] = useState(false);
  const active = isFileEmailActive(saveState);
  // An upload awaiting confirmation keeps its matter in view until it is
  // finished; filing it elsewhere could leave the email in two matters.
  const pending = pendingFinalizeWorkspace(saveState);
  const shown = pending ?? target;
  const showPicker = shown === null || (picking && pending === null);
  // A stored upload only needs its finalize, which reads nothing from Outlook.
  const unavailable =
    pending === null ? fileUnavailableMessage(fileSupport, t) : null;

  return (
    <Panel
      action={
        shown === null ? undefined : (
          <Button
            disabled={active || pending !== null}
            disabledReason={active ? t("savingEmail") : t("saveNotFinalized")}
            onClick={() => setPicking(!showPicker)}
            size="xs"
            variant="ghost"
          >
            {showPicker ? t("cancel") : t("changeMatter")}
          </Button>
        )
      }
      title={
        <>
          {t("chooseMatter")}
          {showPicker &&
          matters.type === "ready" &&
          matters.workspaces.length > 0 ? (
            <ListGroupCount
              count={new Intl.NumberFormat().format(matches.length)}
            />
          ) : null}
        </>
      }
    >
      {matters.type === "failed" ? (
        <Notice role="alert" title={t("matterLoadError")} tone="warning">
          {matters.reason === null ? null : <p>{matters.reason}</p>}
          <div className="mt-1 flex flex-wrap gap-2">
            <Button onClick={onReloadMatters} size="xs" variant="outline">
              {t("tryAgain")}
            </Button>
            <Button
              render={
                <a href={env.webOrigin} rel="noreferrer" target="_blank" />
              }
              size="xs"
              variant="ghost"
            >
              {t("openStella")}
              <ExternalLinkIcon />
            </Button>
          </div>
        </Notice>
      ) : null}
      {showPicker ? (
        <MatterPicker
          matches={matches}
          matters={matters}
          onChoose={(workspaceId) => {
            onChoose(workspaceId);
            onQueryChange("");
            setPicking(false);
          }}
          onQueryChange={onQueryChange}
          query={query}
          t={t}
          targetId={shown?.id ?? null}
        />
      ) : (
        <List>
          <ListItem className="px-3">
            <ListItemMedia>
              <MatterIcon matter={shown} />
            </ListItemMedia>
            <MatterText
              isSuggested={targetIsSuggestion && pending === null}
              t={t}
              workspace={shown}
            />
          </ListItem>
        </List>
      )}
      {showPicker ? null : (
        <Button
          className="w-full"
          disabled={active || unavailable !== null}
          disabledReason={unavailable ?? t("savingEmail")}
          loading={active}
          onClick={() => onFile(shown)}
          size="lg"
        >
          {fileButtonLabel(saveState, t)}
        </Button>
      )}
      {unavailable === null ? null : (
        <Notice role="status" title={t("fileUnavailable")} tone="warning">
          {unavailable}
        </Notice>
      )}
      {saveState.type === "error" ? (
        <Notice role="alert" title={t("saveFailed")} tone="risk">
          {saveState.message}
        </Notice>
      ) : null}
    </Panel>
  );
};

const MatterText = ({
  isSuggested,
  t,
  workspace,
}: {
  isSuggested: boolean;
  t: Translate;
  workspace: WorkspaceSummary;
}) => {
  const meta = [workspace.reference, workspace.clientName]
    .filter(Boolean)
    .join(" · ");
  return (
    <ListItemContent>
      <ListItemTitle>
        <bdi>{workspace.name}</bdi>
      </ListItemTitle>
      {isSuggested || meta ? (
        <ListItemDescription className="flex items-center gap-1.5">
          {isSuggested ? (
            <Badge className="shrink-0" size="xs" tone="success">
              {t("suggested")}
            </Badge>
          ) : null}
          <span className="truncate">
            <bdi>{meta}</bdi>
          </span>
        </ListItemDescription>
      ) : null}
    </ListItemContent>
  );
};

type MatterPickerProps = {
  matches: WorkspaceSummary[];
  matters: WorkspacesState;
  onChoose: (workspaceId: string) => void;
  onQueryChange: (value: string) => void;
  query: string;
  t: Translate;
  targetId: string | null;
};

const MatterPicker = ({ matters, ...choice }: MatterPickerProps) => {
  switch (matters.type) {
    case "failed":
      // The notice above says so and offers another try.
      return null;
    case "loading":
      return (
        <div aria-label={choice.t("loadingMatters")} role="status">
          <Skeleton className="h-15 w-full rounded-xl" />
        </div>
      );
    case "ready":
      return matters.workspaces.length === 0 ? (
        <List>
          <ListEmpty>{choice.t("noMatters")}</ListEmpty>
        </List>
      ) : (
        <MatterChoice {...choice} />
      );
    default:
      matters satisfies never;
      return panic("Unknown matters state");
  }
};

const MatterChoice = ({
  matches,
  onChoose,
  onQueryChange,
  query,
  t,
  targetId,
}: Omit<MatterPickerProps, "matters">) => (
  <>
    <SearchField
      aria-label={t("matterSearch")}
      autoFocus={targetId !== null}
      clearLabel={t("clearSearch")}
      onValueChange={onQueryChange}
      placeholder={t("matterSearch")}
      value={query}
    />
    <List>
      {matches.length === 0 ? (
        <ListEmpty>{t("noMatterResults")}</ListEmpty>
      ) : (
        <CappedItems
          items={matches}
          labels={{
            showMore: (hidden) => t("showMoreMatters", { count: hidden }),
          }}
          limit={VISIBLE_MATTERS}
          placement="list"
        >
          {(workspace) => (
            <ListItem
              className={cn(
                "h-auto justify-start rounded-none border-0 px-3 font-normal whitespace-normal before:hidden",
                workspace.id === targetId && "bg-accent hover:bg-accent",
              )}
              key={workspace.id}
              render={
                <Button
                  aria-pressed={workspace.id === targetId}
                  onClick={() => onChoose(workspace.id)}
                  variant="ghost"
                />
              }
            >
              <ListItemMedia>
                <MatterIcon matter={workspace} />
              </ListItemMedia>
              <MatterText isSuggested={false} t={t} workspace={workspace} />
            </ListItem>
          )}
        </CappedItems>
      )}
    </List>
    {targetId === null && matches.length > 0 ? (
      <p className="text-muted-foreground px-1 text-xs text-pretty">
        {t("chooseMatterHint")}
      </p>
    ) : null}
  </>
);

const filedDescription = (
  {
    attachedFiles,
    skippedAttachments,
  }: Extract<FileEmailState, { type: "complete" }>,
  t: Translate,
): string => {
  if (skippedAttachments.length > 0) {
    return t("filedWithoutSomeAttachments");
  }
  return attachedFiles > 0 ? t("filedWithAttachments") : t("filed");
};

const FiledRow = ({
  saveState,
  t,
}: {
  saveState: Extract<FileEmailState, { type: "complete" }>;
  t: Translate;
}) => {
  const notes = [
    saveState.source === "rebuilt" ? t("savedRebuilt") : null,
    saveState.skippedAttachments.length > 0
      ? `${t("attachmentsSkipped")}: ${saveState.skippedAttachments.join("; ")}`
      : null,
  ].filter((note): note is string => note !== null);

  return (
    <div role="status">
      <List>
        <ListItem className="px-3">
          <ListItemMedia className="bg-success/10 text-success-foreground">
            <StatusMark status="done" />
          </ListItemMedia>
          <ListItemContent>
            <ListItemTitle>
              <bdi>{saveState.workspace.name}</bdi>
            </ListItemTitle>
            <ListItemDescription>
              {filedDescription(saveState, t)}
            </ListItemDescription>
          </ListItemContent>
        </ListItem>
      </List>
      {notes.map((note) => (
        <p
          className="text-muted-foreground mt-2 px-1 text-xs text-pretty"
          key={note}
        >
          {note}
        </p>
      ))}
    </div>
  );
};

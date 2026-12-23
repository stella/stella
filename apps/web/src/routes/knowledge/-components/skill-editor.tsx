import { useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import {
  replaceEqualDeep,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  type SkillEditAccess,
  type SkillState,
} from "@stll/api-contract";
import { SKILL_RESOURCE_UPLOAD_MAX_BYTES } from "@stll/api-contract/limits";
import {
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import {
  isKnownBinaryResourcePath,
  isStorableSkillResourcePath,
  SKILL_FILE_NAME,
  SKILL_PACKAGE_LIMITS,
} from "@stll/skills/format";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useLatestCallback } from "@stll/ui/effects";
import { EntityActionsButton } from "@stll/ui/entity-actions";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  DownloadIcon,
  FilePlusIcon,
  FolderPlusIcon,
  PlusIcon,
  PowerIcon,
  UploadIcon,
} from "@stll/ui/icons";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";
import { cn } from "@stll/ui/utils";

import { pageDockedComposer } from "@/components/ai-suggestions/composer-geometry";
import { FileDropZone } from "@/components/file-drop-zone";
import { FileTree, visibleFileTreeIds } from "@/components/file-tree/file-tree";
import type { FileTreeNode } from "@/components/file-tree/file-tree";
import { fileTreeActionIds } from "@/components/file-tree/file-tree-drop.logic";
import { FileTreeRootDrop } from "@/components/file-tree/file-tree-root-drop";
import { FolderExpandToggle } from "@/components/file-tree/folder-expand-toggle";
import { useFileTreeSelection } from "@/components/file-tree/use-file-tree-selection";
import { skillEditorChatSkill } from "@/components/inspector/inspector-active-skill";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import {
  buildSkillResourceTabId,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import {
  fullScreenPage,
  FullScreenToggle,
  type SkillFullScreen,
  useFocusHandoff,
} from "@/components/inspector/skill-history/full-screen-toggle";
import { SkillBodyWorkspace } from "@/components/inspector/skill-history/skill-body-workspace";
import type { SkillProposalNavigation } from "@/components/inspector/skill-history/skill-history.logic";
import type { UnsavedSkillTexts } from "@/components/inspector/skill-history/skill-text-owner";
import { useReadSkillAgain } from "@/components/inspector/skill-history/use-read-skill-again";
import {
  type SkillBodyReview,
  useSkillBodyReview,
} from "@/components/inspector/skill-history/use-skill-body-review";
import { useSkillEditAccess } from "@/components/inspector/skill-history/use-skill-edit-access";
import {
  type SkillText,
  useSkillFileText,
  useSkillText,
} from "@/components/inspector/skill-history/use-skill-text";
import { useSkillView } from "@/components/inspector/skill-history/use-skill-view";
import {
  splitFrontmatter,
  toEditorMarkdown,
  toStoredMarkdown,
} from "@/components/skill-body-markdown";
import { SkillFileIcon } from "@/components/skill-changes/skill-file-icon";
import { skillFileNodes } from "@/components/skill-changes/skill-file-nodes";
import {
  SkillChangeRow,
  SkillFileChangeBadge,
} from "@/components/skill-publishing/skill-change-row";
import {
  canSwitchSkillOn,
  shownFileChanges,
  type SkillChanges,
} from "@/components/skill-publishing/skill-publish.logic";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isMarkdownFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import {
  queryResultWithExpectedRefusal,
  readQueryResult,
} from "@/lib/errors/query-result";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { knowledgeKeys, skillDetailOptions } from "@/lib/knowledge/queries";
import { catalogueKeys } from "@/lib/knowledge/queries/catalogue";
import { toSafeId } from "@/lib/safe-id";

import { SkillAvailabilitySummary } from "./skill-availability-field";
import { SkillBlindTests } from "./skill-blind-tests/skill-blind-tests";
import { SkillDetailPending } from "./skill-detail.pending";
import { exportSkillPackage, SkillExportMenu } from "./skill-export-menu";
import { SkillFileWorkspace } from "./skill-file-workspace";
import {
  followSkillMetadata,
  settleSkillTextWrite,
  SKILL_TEXT_FIELD_LABELS,
  SKILL_TEXT_FIELDS,
  skillMetadataDraft,
  withoutSkillTextField,
} from "./skill-metadata-draft.logic";
import type {
  SkillInvocation,
  SkillMetadataBaseline,
  SkillMetadataSnapshot,
  SkillTextBase,
  SkillTextField,
  SkillTextWrite,
  SkillTextWrites,
} from "./skill-metadata-draft.logic";
import { SkillMonitorPanel } from "./skill-monitor-panel";
import { SkillPageConflict } from "./skill-page-conflict";
import { SkillPageHeader } from "./skill-page-header";
import {
  SKILL_DESCRIPTION_CLASS,
  SKILL_EDITOR_CARD_CLASS,
  SKILL_EDITOR_COLUMN_CLASS,
  SKILL_TEXT_INSET_CLASS,
  SkillFileCardHeader,
  SkillInstructionsTitle,
} from "./skill-page-shape";
import { reserveReferencesPath } from "./skill-resource-path.logic";
import {
  containsSkillFile,
  downloadSkillArchive,
  extensionOf,
  type ResourceOperations,
  SkillResourceRow,
} from "./skill-resource-row";
import { SkillTreeDialog, type SkillTreeRequest } from "./skill-tree-dialog";
import {
  fileTreeFolderIds,
  type SkillPathMove,
  skillTreePaths,
} from "./skill-tree-paths.logic";
import { type SkillPageWork, useTypedSkillWork } from "./use-typed-skill-work";

// A stable path segment for a newly created folder before inline rename.
const NEW_FOLDER_BASE = "new-folder";

const isBinaryUpload = (file: File) =>
  file.type === DOCX_MIME_TYPE ||
  file.type === PDF_MIME_TYPE ||
  file.name.toLowerCase().endsWith(".docx") ||
  file.name.toLowerCase().endsWith(".pdf");

type SkillResource = {
  originalMediaType?: string | undefined;
  id: string;
  path: string;
  sizeBytes: number;
  content: string;
};

type SelectedFile = {
  type: "resource";
  resourceId: string;
  path: string;
} | null;

type SkillEditorTab = "configure" | "monitor" | "settings" | "tests";

const isSkillEditorTab = (value: string): value is SkillEditorTab =>
  value === "configure" ||
  value === "monitor" ||
  value === "settings" ||
  value === "tests";

const resolveSkillEditorTab = (
  activeTab: SkillEditorTab,
  canViewMonitor: boolean,
): SkillEditorTab =>
  (activeTab === "monitor" || activeTab === "tests") && !canViewMonitor
    ? "configure"
    : activeTab;

/** The text alone can fill the page, so only its view offers it. */
const fullScreenOf = (
  tab: SkillEditorTab,
  fullScreen: SkillFullScreen | undefined,
) => (tab === "configure" ? fullScreen : undefined);

/** Only the instructions fill the page; the other views keep its frame. */
const isFilled = (
  tab: SkillEditorTab,
  fullScreen: SkillFullScreen | undefined,
) => tab === "configure" && fullScreen?.active === true;

/** Which of the skill's files the page's address names. */
export type SkillFileNavigation = {
  /** Undefined for the instructions. */
  path: string | undefined;
  /** Where in the history the page is. */
  place: string | undefined;
  select: (path: string | undefined, options: { replace: boolean }) => void;
};

/** Whether a reader looks at the unpublished changes, as the address says. */
type SkillDraftView = { active: boolean; show: (draft: boolean) => void };

const isActive = (view: SkillDraftView | undefined) => view?.active === true;

type SkillEditorProps = {
  draftView?: SkillDraftView | undefined;
  fileNavigation?: SkillFileNavigation | undefined;
  fullScreen?: SkillFullScreen | undefined;
  proposalNavigation?: SkillProposalNavigation | undefined;
  skillId: string;
};

type MetadataWrite =
  SkillTextWrite | { enabled: boolean } | { invocation: SkillInvocation };

const metadataPatch = (request: MetadataWrite) => {
  if (!("field" in request)) {
    return request;
  }
  switch (request.field) {
    case "name":
      return { name: request.value };
    case "description":
      return { description: request.value };
    case "command":
      return { command: request.value };
    default:
      request satisfies never;
      return panic("Unknown skill metadata field");
  }
};

type SkillMetadataCopy = SkillMetadataSnapshot & { copyVersion: string };

const useSkillMetadataDraft = (snapshot: SkillMetadataCopy | undefined) => {
  const [name, setName] = useState(snapshot?.name ?? "");
  const [description, setDescription] = useState(snapshot?.description ?? "");
  const [enabled, setEnabled] = useState(snapshot?.enabled ?? false);
  const [invocation, setInvocation] = useState<SkillInvocation>(() =>
    snapshot ? skillMetadataDraft(snapshot).invocation : "auto",
  );
  const [command, setCommand] = useState(() =>
    snapshot ? skillMetadataDraft(snapshot).command : "",
  );
  const [commandError, setCommandError] = useState<string | null>(null);
  const [baseline, setBaseline] = useState<
    SkillMetadataBaseline<SkillMetadataCopy>
  >({ bases: {}, snapshot, writes: {} });
  const { bases, writes: textWrites } = baseline;
  const setTextWrites = (
    update: (writes: SkillTextWrites) => SkillTextWrites,
  ) =>
    setBaseline((current) => {
      const writes = update(current.writes);
      return writes === current.writes ? current : { ...current, writes };
    });
  // A new server snapshot (a save refetches one) is applied before children
  // render: fields the user has not edited follow it, unsaved edits in the
  // others survive. The command defaults to the slugified name, so it reads as
  // /skill-name until the user edits or clears it; it persists on blur.
  const { baseline: nextBaseline, draft: rebased } = followSkillMetadata(
    baseline,
    {
      draft: { command, description, enabled, invocation, name },
      next: snapshot,
    },
  );
  if (nextBaseline !== baseline) {
    setBaseline(nextBaseline);
    setName(rebased.name);
    setDescription(rebased.description);
    setEnabled(rebased.enabled);
    setInvocation(rebased.invocation);
    setCommand(rebased.command);
  }

  const setters = {
    command: setCommand,
    description: setDescription,
    name: setName,
  } satisfies Record<SkillTextField, (value: string) => void>;
  /** Typing keeps the copy it started from, whatever is read meanwhile. */
  const typeInto = (field: SkillTextField, value: string) => {
    setters[field](value);
    setBaseline((current) =>
      current.snapshot === undefined || current.bases[field] !== undefined
        ? current
        : {
            ...current,
            bases: {
              ...current.bases,
              [field]: {
                copyVersion: current.snapshot.copyVersion,
                text: current.snapshot[field],
              },
            },
          },
    );
  };
  /** The skill holds this text now; what is typed on starts from it. */
  const setTextBase = (field: SkillTextField, base: SkillTextBase) =>
    setBaseline((current) =>
      current.bases[field] === undefined
        ? current
        : { ...current, bases: { ...current.bases, [field]: base } },
    );
  /** Give up what was typed into a field for what the skill holds. */
  const dropText = (field: SkillTextField, stored: SkillMetadataCopy) => {
    setters[field](skillMetadataDraft(stored)[field]);
    setBaseline((current) => ({
      ...current,
      bases: withoutSkillTextField(current.bases, field),
      writes: withoutSkillTextField(current.writes, field),
    }));
  };
  /** Give up everything typed; the fields follow the next read again. */
  const dropAllText = useLatestCallback(() => {
    if (baseline.snapshot === undefined) {
      return;
    }
    for (const field of SKILL_TEXT_FIELDS) {
      dropText(field, baseline.snapshot);
    }
    setCommandError(null);
  });

  const isCurrentCommand = useLatestCallback(
    (request: SkillTextWrite) =>
      textWrites.command?.write === request && command === request.raw,
  );
  return {
    bases,
    dropAllText,
    dropText,
    name,
    description,
    command,
    setTextBase,
    typeInto,
    enabled,
    setEnabled,
    invocation,
    setInvocation,
    commandError,
    setCommandError,
    textWrites,
    setTextWrites,
    isCurrentCommand,
  };
};

const isVersionConflict = (error: unknown): error is APIError =>
  APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE;

const isCommandConflict = (request: MetadataWrite, error: unknown) =>
  "field" in request &&
  request.field === "command" &&
  APIError.is(error) &&
  error.status === 409 &&
  !isVersionConflict(error);

/**
 * The page's view. It belongs to one place in the history, so opening a file
 * or a proposal turns to its text, and Back returns to the view left there.
 * Only the text fills the page, so another view leaves full screen first and
 * belongs to the place that leads to.
 */
const useSkillEditorTab = (
  navigation: SkillFileNavigation | undefined,
  fullScreen: SkillFullScreen | undefined,
) => {
  const place = navigation?.place;
  const isFullScreen = fullScreen?.active === true;
  const [view, setView] = useState<{
    onMove: "follow" | "stay";
    place: string | undefined;
    tab: SkillEditorTab;
  }>({ onMove: "stay", place, tab: "configure" });
  const [lastPlace, setLastPlace] = useState(place);
  if (lastPlace !== place) {
    setLastPlace(place);
    if (view.onMove === "follow") {
      setView({ onMove: "stay", place, tab: view.tab });
    }
  }
  return {
    activeTab: view.place === place ? view.tab : "configure",
    setActiveTab: (tab: SkillEditorTab) => {
      if (isFullScreen && tab !== "configure") {
        setView({ onMove: "follow", place, tab });
        fullScreen.leave();
        return;
      }
      setView({ onMove: "stay", place, tab });
    },
  };
};

type SkillRecordPanelProps = ComponentProps<typeof SkillBlindTests> & {
  tab: SkillEditorTab;
};

/** How the skill did: its use so far, or the tests run on it. */
const SkillRecordPanel = ({ tab, ...skill }: SkillRecordPanelProps) => {
  if (tab === "monitor") {
    return <SkillMonitorPanel skillId={skill.skillId} />;
  }
  return (
    tab === "tests" && (
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <div className="mx-auto w-full max-w-4xl px-6 py-5">
          <SkillBlindTests {...skill} />
        </div>
      </ScrollArea>
    )
  );
};

type SkillTextGuardProps = { text: SkillText; work: SkillPageWork };

const shownFile = (search: object) =>
  "file" in search ? search.file : undefined;

/**
 * Nothing typed is left behind unsaved. Another file of the skill opens once
 * the text is saved. Leaving the page saves it too; when that fails, only the
 * person may decide to lose it.
 */
const SkillTextGuard = ({
  text: { owner, unsaved },
  work,
}: SkillTextGuardProps) => {
  const [leaving, setLeaving] = useState<{
    decide: (stays: boolean) => void;
    /** What was unsaved when the person was asked. */
    lost: UnsavedSkillTexts;
  } | null>(null);
  // The details stay on the page when another file opens.
  useUnsavedWork({
    guard: "decide-navigation",
    isDirty: unsaved.size > 0,
    leavesWork: ({ current, next }) =>
      current.pathname === next.pathname &&
      shownFile(current.search) !== shownFile(next.search),
    // Text somebody else's change holds back waits with the skill, and the
    // page says so; it must not keep the other files closed.
    shouldBlockNavigation: async () => {
      await owner.settle();
      return [...owner.getSnapshot().values()].some(
        ({ failure }) => failure !== "conflict",
      );
    },
    surface: "skill-editor",
  });
  useUnsavedWork({
    guard: "decide-navigation",
    isDirty: work.isDirty,
    leavesWork: ({ current, next }) => current.pathname !== next.pathname,
    shouldBlockNavigation: async () => {
      if (await work.settle()) {
        return false;
      }
      const decision = Promise.withResolvers<boolean>();
      setLeaving({ decide: decision.resolve, lost: owner.getSnapshot() });
      return await decision.promise;
    },
    surface: "skill-editor",
  });
  const decide = (stays: boolean) => {
    leaving?.decide(stays);
    setLeaving(null);
  };
  return (
    <UnsavedWorkDialog
      blocker={
        leaving === null
          ? { status: "idle" }
          : {
              status: "blocked",
              proceed: () => {
                owner.discardOnly(leaving.lost);
                decide(false);
              },
              reset: () => decide(true),
            }
      }
    />
  );
};

type EnablingOffer = {
  canSwitchOn: boolean;
  enabled: boolean;
  view: string;
};

/** The settings have a switch of their own. */
const offersEnabling = ({ canSwitchOn, enabled, view }: EnablingOffer) =>
  canSwitchOn && !enabled && view !== "settings";

type SkillPageDetail = {
  data: { body: string; copyVersion: string } | undefined;
  dataUpdatedAt: number;
  refetch: () => Promise<{ dataUpdatedAt: number; isError: boolean }>;
};

/** Another file stands at the path now, or none. */
const replacing = (path: string) => ({ replaced: [path] });

/** What the page shows of the skill's text, and how it writes to the skill. */
const useSkillPageText = (detail: SkillPageDetail, text: SkillText) => {
  const t = useTranslations();
  /** The field somebody else's change keeps from being saved. */
  const [refused, setRefused] = useState<SkillTextField | null>(null);
  /** The read the page still shows, though a newer one was asked for. */
  const [staleRead, setStaleRead] = useState<number | null>(null);
  const { data } = detail;
  // The next try of a button starts from what the other person left; typed
  // text keeps the copy it started from.
  const readNewest = async () => {
    const read = await detail.refetch();
    setStaleRead(read.isError ? read.dataUpdatedAt : null);
  };
  const markOutdated = () => {
    notifyUserProblem("expected", t("errors.apiCodes.versionConflict"));
    detached(readNewest(), "skill-editor.refetch");
  };
  const currentCopy = () =>
    data?.copyVersion ?? panic("Skill write before initial read");
  // The page says it beside the field; once it is closed, a toast has to.
  const tellNotSaved = (field: SkillTextField, reason?: string) => {
    const name = t(SKILL_TEXT_FIELD_LABELS[field]);
    if (!text.owner.failedSaves.show({ kind: "detail", name, reason: null })) {
      notifyUserProblem(
        "expected",
        t("knowledge.agentSkills.fileSwitcher.notSaved", { name }),
        { description: reason },
      );
    }
  };
  return {
    currentCopy,
    tellNotSaved,
    instructions: useSkillFileText({
      path: SKILL_FILE_NAME,
      stored: data && { content: data.body, copyVersion: data.copyVersion },
      text,
    }),
    /** Any later read, and any text saved here, brings the page up to date. */
    isOutdated: staleRead !== null && staleRead === detail.dataUpdatedAt,
    markOutdated,
    refused,
    clearRefused: () => setRefused(null),
    /** The field the refusal was about is up to date again. */
    settleRefused: (field: SkillTextField) =>
      setRefused((current) => (current === field ? null : current)),
    reportFailure: (error: unknown, field?: SkillTextField) => {
      if (!isVersionConflict(error)) {
        const message = t("common.unexpectedError");
        notifyUserError(error, message, {
          ...(field !== undefined && {
            showInPlace: (reason) =>
              text.owner.failedSaves.show({
                kind: "detail",
                name: t(SKILL_TEXT_FIELD_LABELS[field]),
                reason: reason === message ? null : reason,
              }),
          }),
        });
        return;
      }
      if (field === undefined) {
        markOutdated();
        return;
      }
      setRefused(field);
      tellNotSaved(field);
      detached(readNewest(), "skill-editor.refetch");
    },
    // Every write follows the ones made before it from this window.
    write: async <T extends { copyVersion: string }>(
      send: (expectedCopyVersion: string) => Promise<T>,
      options: { base?: string; replaced?: readonly string[] } = {},
    ) =>
      await text.owner.write(send, {
        base: options.base ?? currentCopy(),
        replaced: options.replaced,
      }),
  };
};

type OpenSkillFileOptions = Pick<
  NonNullable<SkillInstructionsCardProps["openFile"]>,
  "editable" | "text"
> & {
  detail: { copyVersion: string } | undefined;
  path: string | undefined;
  resources: readonly SkillResource[];
};

const openSkillFile = ({
  detail,
  path,
  resources,
  ...options
}: OpenSkillFileOptions): SkillInstructionsCardProps["openFile"] =>
  path === undefined
    ? undefined
    : {
        ...options,
        copyVersion: detail?.copyVersion,
        file: resources.find((resource) => resource.path === path),
        path,
      };

export function SkillEditor({
  draftView,
  fileNavigation,
  fullScreen,
  skillId,
  proposalNavigation,
}: SkillEditorProps) {
  const t = useTranslations();
  const tSkills = useTranslations("knowledge.agentSkills");
  const locale = useFormattingLocale();
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const openSkillResourceTab = useInspectorTabsStore(
    (s) => s.openSkillResourceTab,
  );
  const openChat = useInspectorTabsStore((s) => s.openChat);

  const text = useSkillText(skillId);
  const { owner } = text;
  const { changes, detail, state } = useSkillView({
    lookAtDraft: isActive(draftView),
    skillId,
  });
  const detailOptions = skillDetailOptions(
    activeOrganizationId,
    userId,
    skillId,
    state,
  );
  // Everyone who can see a skill opens this page; only its managers get the
  // controls the server would accept from them.
  const access = useSkillEditAccess(skillId);
  const canEditContent = access === "content";
  const canSwitchOn = canSwitchSkillOn(access, detail.data);

  // Editing happens in the right-side inspector; the editor just invalidates so
  // the catalogue + coaching reflect saves the inspector makes.
  const onChanged = () => {
    detached(
      queryClient.invalidateQueries({
        queryKey: knowledgeKeys.skills.all(activeOrganizationId),
      }),
      "skill-editor.invalidate",
    );
    detached(
      queryClient.invalidateQueries({
        queryKey: catalogueKeys.all(activeOrganizationId),
      }),
      "skill-editor.invalidate",
    );
  };

  // Highlights the context file currently open in the inspector.
  const [selected, setSelected] = useState<SelectedFile>(null);
  const openPath = fileNavigation?.path;
  const { activeTab, setActiveTab } = useSkillEditorTab(
    fileNavigation,
    fullScreen,
  );
  const canViewMonitor = access !== "none";
  const resolvedTab = resolveSkillEditorTab(activeTab, canViewMonitor);
  const filled = isFilled(resolvedTab, fullScreen);
  // Whether the settings were opened to change the skill's name.
  const [naming, setNaming] = useState(false);
  const views: { label: string; value: SkillEditorTab }[] = [
    { label: t("organization.aiConfig.configure"), value: "configure" },
    ...(canViewMonitor
      ? [
          { label: tSkills("tabMonitor"), value: "monitor" as const },
          { label: tSkills("blindTests.title"), value: "tests" as const },
        ]
      : []),
    { label: tSkills("howItRuns"), value: "settings" },
  ];
  const {
    bases,
    dropAllText,
    dropText,
    name,
    description,
    command,
    setTextBase,
    typeInto,
    enabled,
    setEnabled,
    invocation,
    setInvocation,
    commandError,
    setCommandError,
    textWrites,
    setTextWrites,
    isCurrentCommand,
  } = useSkillMetadataDraft(detail.data);
  const [renamingResourceId, setRenamingResourceId] = useState<string | null>(
    null,
  );
  const [renameValue, setRenameValue] = useState("");
  // A skill folder is just a path prefix of its resource rows, so an empty
  // folder has nothing to persist. "New folder" creates one here immediately
  // (Files-view parity); it materializes server-side with its first file.
  const [pendingFolders, setPendingFolders] = useState<string[]>([]);
  const [renamingFolderPath, setRenamingFolderPath] = useState<string | null>(
    null,
  );
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(
    () => new Set(),
  );
  const toggleCollapsed = (path: string) => {
    setCollapsedFolders((current) => {
      const next = new Set(current);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };
  const resources: SkillResource[] = detail.data ? detail.data.resources : [];
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [downloading, setDownloading] = useState(false);
  const resourceIds = resources
    .filter((file) => picked?.has(file.id))
    .map((file) => file.id);
  const download = (
    selection?: Parameters<ResourceOperations["archive"]>[0],
  ) => {
    if (downloading) {
      return;
    }
    setDownloading(true);
    const failedMessage = tSkills("exportFailed");
    const request = selection
      ? downloadSkillArchive({ selection, skillId, state }, failedMessage)
      : exportSkillPackage({ skillId, state, format: "zip", failedMessage });
    detached(
      request.finally(() => setDownloading(false)),
      "skill-editor.download",
    );
  };

  const changedFiles = shownFileChanges(changes, state);
  const existingPaths = new Set(resources.map((entry) => entry.path));

  // A pending folder that gained its first resource is real now; render it
  // from the resource paths instead so it cannot show up twice.
  const emptyPendingFolders = pendingFolders.filter(
    (folder) => !resources.some((entry) => entry.path.startsWith(`${folder}/`)),
  );

  const fileNodes = skillFileNodes(resources, emptyPendingFolders, locale);
  // Every folder in the tree, one that only holds a pending folder included.
  const folderIds = fileTreeFolderIds(fileNodes);

  const createPendingFolder = (parentPath: string | null) => {
    const prefix = parentPath ? `${parentPath}/` : "";
    let path = `${prefix}${NEW_FOLDER_BASE}`;
    let suffix = 1;
    while (folderIds.includes(path) || existingPaths.has(path)) {
      suffix += 1;
      path = `${prefix}${NEW_FOLDER_BASE}-${suffix}`;
    }
    setPendingFolders((current) => [...current, path]);
    // Open the name for typing right away, mirroring the Files tree.
    setRenamingResourceId(null);
    setRenamingFolderPath(path);
    setRenameValue(path.split("/").at(-1) ?? path);
  };

  const onCancelFolderRename = () => {
    setRenamingFolderPath(null);
    setRenameValue("");
  };

  const safeSkillId = toSafeId<"agentSkill">(skillId);
  // The slug identifies the skill in tab ids; the name is only its title.
  const skillName = detail.data?.slug ?? "";
  const {
    clearRefused,
    currentCopy,
    instructions,
    isOutdated,
    markOutdated,
    refused,
    reportFailure,
    settleRefused,
    tellNotSaved,
    write,
  } = useSkillPageText(detail, text);
  // The instructions keep the frontmatter their metadata fields own.
  const bodyContent = instructions.content;

  const openResourceInInspector = (resource: {
    path: string;
    content: string;
    copyVersion?: string;
  }) => {
    if (!detail.data) {
      return;
    }

    openSkillResourceTab({
      skillName,
      skillDisplayName: detail.data.name,
      skillId,
      origin: detail.data.origin,
      state,
      target: "resource",
      resourcePath: resource.path,
      label: resource.path.split("/").at(-1) ?? resource.path,
      mimeType: isMarkdownFile({ fileName: resource.path })
        ? MARKDOWN_MIME_TYPE
        : "text/plain",
      copyVersion: resource.copyVersion ?? detail.data.copyVersion,
      content: resource.content,
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
  };

  // Clicking a context file opens it in the right-side Inspector.
  const selectFile = (next: NonNullable<SelectedFile>) => {
    setSelected(next);
    const resource = resources.find((entry) => entry.id === next.resourceId);
    if (!resource) {
      return;
    }
    openResourceInInspector(resource);
  };

  // Land with SKILL.md open in the inspector so the editor is immediately
  // editable — blank and blueprint drafts arrive here straight from the
  // gallery with nothing else to click first.
  // Mutations
  // Typed text goes over the copy it was typed over, everything else over the
  // one on screen.
  const baseOf = (request: MetadataWrite) =>
    "field" in request ? request.base : undefined;
  const sendMetadata = async (
    request: MetadataWrite,
    base: string | undefined,
  ) =>
    await write(
      async (expectedCopyVersion) => {
        const previous = detail.data;
        const sent = await queryResultWithExpectedRefusal({
          run: async () =>
            unwrapApiResponse(
              await api
                .skills({ skillId: safeSkillId })
                .patch({ ...metadataPatch(request), expectedCopyVersion }),
            ),
          isExpectedRefusal: (error) => error instanceof Error,
        });
        if (sent.isOk()) {
          return sent.value;
        }
        const error = sent.error;
        if (!("field" in request)) {
          return readQueryResult(sent);
        }
        const wasRefused =
          APIError.is(error) &&
          error.transportKind === undefined &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408;
        if (isCommandConflict(request, error) && isCurrentCommand(request)) {
          setCommandError(t("knowledge.skills.commandConflict"));
        }
        setTextWrites((current) =>
          settleSkillTextWrite(current, request, {
            type: "failed",
            outcome: wasRefused ? "refused" : "uncertain",
          }),
        );

        // Hold the write queue until a read started after this failure.
        // Cache updates and reads already in flight cannot settle the draft.
        if (!queryClient.getQueryState(detailOptions.queryKey)) {
          return readQueryResult(sent);
        }
        await queryClient.cancelQueries({
          queryKey: detailOptions.queryKey,
          exact: true,
        });
        const read = await Result.tryPromise(async () =>
          queryClient.query({
            ...detailOptions,
            staleTime: 0,
            retry: false,
            networkMode: "always",
          }),
        );
        if (read.isOk() && read.value.id === skillId) {
          const fresh = read.value;
          // Only adopt the exact submitted change to the original base.
          // A matching field alone could hide another author's new body.
          if (
            !wasRefused &&
            previous?.copyVersion === expectedCopyVersion &&
            fresh.copyVersion !== expectedCopyVersion
          ) {
            const projected = {
              ...previous,
              ...metadataPatch(request),
              copyVersion: fresh.copyVersion,
              updatedAt: fresh.updatedAt,
              contentHash: fresh.contentHash,
              draft: fresh.draft,
              slug: request.field === "name" ? fresh.slug : previous.slug,
            };
            if (replaceEqualDeep(fresh, projected) === fresh) {
              return {
                id: fresh.id,
                copyVersion: fresh.copyVersion,
                updatedAt: fresh.updatedAt,
              };
            }
          }
          setTextWrites((current) =>
            settleSkillTextWrite(current, request, {
              type: "reconciled",
              updatedAt: fresh.updatedAt,
            }),
          );
        }
        return readQueryResult(sent);
      },
      base === undefined ? {} : { base },
    );
  const patchMetadata = useMutation({
    mutationFn: async (request: MetadataWrite) => {
      const saved = await queryResultWithExpectedRefusal({
        run: async () =>
          await sendMetadata(request, baseOf(request)?.copyVersion),
        isExpectedRefusal: isVersionConflict,
      });
      if (saved.isOk()) {
        return saved.value;
      }
      const stored = queryClient.getQueryData(detailOptions.queryKey);
      const base = baseOf(request);
      // Somebody changed another part of the skill: nothing typed here goes
      // over words this person has not seen.
      if (
        "field" in request &&
        base !== undefined &&
        stored !== undefined &&
        stored.copyVersion !== base.copyVersion &&
        stored[request.field] === base.text
      ) {
        return await sendMetadata(request, stored.copyVersion);
      }
      return readQueryResult(saved);
    },
    onSuccess: (saved, request) => {
      if ("field" in request) {
        setTextBase(request.field, {
          copyVersion: saved.copyVersion,
          text: request.value,
        });
        settleRefused(request.field);
        setTextWrites((current) =>
          settleSkillTextWrite(current, request, {
            type: "saved",
            updatedAt: saved.updatedAt,
          }),
        );
      }
      onChanged();
      detached(detail.refetch(), "skill-editor.refetch");
    },
    onError: (error, request) => {
      if (isCommandConflict(request, error)) {
        tellNotSaved("command", t("knowledge.skills.commandConflict"));
        return;
      }
      reportFailure(error, "field" in request ? request.field : undefined);
      if ("field" in request) {
        return;
      }
      // The power toggle and the invocation choice apply optimistically; snap
      // them back so the UI doesn't show a change the server rejected. Text
      // fields commit on blur and keep the user's draft for another attempt.
      if (detail.data && "enabled" in request) {
        setEnabled(detail.data.enabled);
      }
      if (detail.data && "invocation" in request) {
        setInvocation(detail.data.invocation);
      }
    },
  });

  const createResource = useIdempotentMutation({
    idempotencyScope: safeSkillId,
    mutationFn: async (payload: { path: string; content: string }) =>
      write(async (expectedCopyVersion) => {
        const response = await api
          .skills({ skillId: safeSkillId })
          .resources.post({ ...payload, expectedCopyVersion });
        return unwrapApiResponse(response);
      }, replacing(payload.path)),
    onSuccess: (data) => {
      onChanged();
      detached(detail.refetch(), "skill-editor.refetch");
      // Open straight from the mutation response: the refetch has not landed
      // yet, so the new file is not in `resources` and selectFile would miss
      // it. New files are always .md, so this opens in the main-pane editor.
      setSelected({ type: "resource", resourceId: data.id, path: data.path });
      openResourceInInspector(data);
    },
    onError: (error) => reportFailure(error),
  });

  const uploadResource = useMutation({
    mutationFn: async (payload: { path: string; file: File }) =>
      write(async (expectedCopyVersion) => {
        const response = await api
          .skills({ skillId: safeSkillId })
          .resources.upload.post({
            ...payload,
            expectedCopyVersion,
          });
        return unwrapApiResponse(response);
      }, replacing(payload.path)),
    onSuccess: (data) => {
      onChanged();
      detached(detail.refetch(), "skill-editor.refetch");
      setSelected({
        type: "resource",
        resourceId: data.id,
        path: data.path,
      });
    },
    onError: (error) => reportFailure(error),
  });

  const replaceResource = useMutation({
    mutationFn: async ({
      content,
      path,
    }: {
      path: string;
      content: string;
    }) => {
      if (!(await owner.settle(path))) {
        return false;
      }
      owner.edit(path, content, {
        base: currentCopy(),
        read: resources.find((file) => file.path === path)?.content ?? null,
        writer: null,
      });
      if (await owner.settle(path)) {
        return true;
      }
      const left = owner.getSnapshot().get(path);
      if (left?.writer === null) {
        // The file is still on the person's disk; what was typed here is not.
        if (left.failure === "conflict") {
          markOutdated();
        }
        owner.discard(path);
      }
      return false;
    },
    onSuccess: (saved) => {
      if (saved) {
        stellaToast.add({ type: "success", title: t("common.saved") });
      }
    },
  });

  const finishTreeWrite = () => {
    selection.clearSelection();
    onChanged();
    detached(detail.refetch(), "skill-editor.refetch");
  };
  /** Nothing was moved or deleted: the text of these files comes first. */
  const reportUnsaved = (paths: readonly string[]) =>
    notifyUserProblem("expected", t("common.unsavedChanges"), {
      description: paths.join(", "),
    });
  const removeFolders = (folders: string[]) => {
    setPendingFolders((current) =>
      current.filter((path) => !folders.includes(path)),
    );
  };
  const deleteResource = useMutation({
    mutationFn: async ({ paths }: { paths: string[]; folders: string[] }) => {
      if (paths.length === 0) {
        return { type: "done" } as const;
      }
      return await owner.remove(
        { base: currentCopy(), paths },
        async (expectedCopyVersion) => {
          const payload =
            paths.length === 1 && paths[0] !== undefined
              ? { path: paths[0], expectedCopyVersion }
              : { paths, expectedCopyVersion };
          return unwrapApiResponse(
            await api
              .skills({ skillId: safeSkillId })
              .resources.delete(payload),
          );
        },
      );
    },
    onSuccess: (change, { paths, folders }) => {
      if (change.type === "unsaved") {
        reportUnsaved(change.paths);
        return;
      }
      if (selected && paths.includes(selected.path)) {
        setSelected(null);
      }
      if (openPath !== undefined && paths.includes(openPath)) {
        fileNavigation?.select(undefined, { replace: true });
      }
      const { tabs, closeTab } = useInspectorTabsStore.getState();
      for (const resourcePath of paths) {
        const tabId = buildSkillResourceTabId({ skillName, resourcePath });
        if (
          tabs.some(
            (tab) =>
              tab.id === tabId &&
              tab.type === "skill-resource" &&
              tab.skillId === skillId,
          )
        ) {
          closeTab(tabId);
        }
      }
      removeFolders(folders);
      finishTreeWrite();
    },
    onError: (error) => reportFailure(error),
  });

  const finishMove = (folders: SkillPathMove[]) => {
    const moved = new Map(
      folders.map(({ oldPath, newPath }) => [oldPath, newPath]),
    );
    setPendingFolders((current) =>
      current.map((path) => moved.get(path) ?? path),
    );
    setCollapsedFolders(
      (current) => new Set([...current].map((path) => moved.get(path) ?? path)),
    );
    setRenamingResourceId(null);
    onCancelFolderRename();
  };

  const moveResources = useMutation({
    mutationFn: async ({
      moves,
    }: {
      moves: SkillPathMove[];
      folders: SkillPathMove[];
    }) => {
      // A folder that holds no file yet is only on this page.
      if (moves.length === 0) {
        return { type: "done" } as const;
      }
      return await owner.move(
        {
          base: currentCopy(),
          moves: new Map(
            moves.map(({ oldPath, newPath }) => [oldPath, newPath]),
          ),
        },
        async (expectedCopyVersion) => {
          const payload =
            moves.length === 1 && moves[0]
              ? { ...moves[0], expectedCopyVersion }
              : { moves, expectedCopyVersion };
          const { copyVersion, rewrites } = unwrapApiResponse(
            await api
              .skills({ skillId: safeSkillId })
              .resources.rename.post(payload),
          );
          return {
            copyVersion,
            rewritten:
              rewrites === undefined
                ? []
                : [
                    ...rewrites.resources,
                    ...(rewrites.body === undefined
                      ? []
                      : [{ content: rewrites.body, path: SKILL_FILE_NAME }]),
                  ],
          };
        },
      );
    },
    onSuccess: (change, { moves, folders }) => {
      if (change.type === "unsaved") {
        reportUnsaved(change.paths);
        return;
      }
      const newPathOf = (path: string | undefined) =>
        moves.find(({ oldPath }) => oldPath === path)?.newPath;
      const selectedPath = newPathOf(selected?.path);
      if (selected && selectedPath !== undefined) {
        setSelected({ ...selected, path: selectedPath });
      }
      const shownPath = newPathOf(openPath);
      if (shownPath !== undefined) {
        fileNavigation?.select(shownPath, { replace: true });
      }
      finishMove(folders);
      finishTreeWrite();
    },
    onError: (error) => reportFailure(error),
  });

  const expandedIds = new Set(
    folderIds.filter((id) => !collapsedFolders.has(id)),
  );
  const selection = useFileTreeSelection(
    visibleFileTreeIds(fileNodes, expandedIds),
  );
  const allFoldersExpanded = expandedIds.size === folderIds.length;
  const toggleAllFolders = () => {
    if (allFoldersExpanded) {
      selection.keepOnly(visibleFileTreeIds(fileNodes, new Set()));
    }
    setCollapsedFolders(new Set(allFoldersExpanded ? folderIds : []));
  };

  // Details save when the person leaves the field, or with the page.
  const { commitField, forgetEdit, noteEdit, work } = useTypedSkillWork({
    bases,
    draft: { command, description, name },
    dropAllText: () => {
      dropAllText();
      clearRefused();
    },
    heldBack: refused,
    isSwitching: patchMetadata.isPending,
    save: async (request) => {
      setTextWrites((writes) => ({
        ...writes,
        [request.field]: { write: request, status: { type: "pending" } },
      }));
      return (
        await Result.tryPromise(
          async () => await patchMetadata.mutateAsync(request),
        )
      ).isOk();
    },
    setCommandError,
    stored: detail.data,
    text,
    writes: textWrites,
  });
  const commit = (field: SkillTextField) =>
    detached(commitField(field), "skill-editor.commit-field");
  const typeDetail = (field: SkillTextField, value: string) => {
    noteEdit(field, value);
    typeInto(field, value);
  };
  const readAgain = useReadSkillAgain(skillId);
  const loadField = async (field: SkillTextField) => {
    const stored = await readAgain();
    if (stored === null) {
      return false;
    }
    dropText(field, stored);
    forgetEdit(field);
    settleRefused(field);
    return true;
  };
  const toggleEnabled = () => {
    const next = !enabled;
    setEnabled(next);
    patchMetadata.mutate({ enabled: next });
  };
  const changeInvocation = (next: SkillInvocation) => {
    if (next === invocation) {
      return;
    }
    setInvocation(next);
    patchMetadata.mutate({ invocation: next });
  };

  const handleUpload = async (
    file: File,
    target:
      | { type: "new"; takenPaths: Set<string>; folder: string }
      | { type: "replace"; path: string },
  ) => {
    if (!canEditContent) {
      return null;
    }
    if (file.size > SKILL_RESOURCE_UPLOAD_MAX_BYTES) {
      notifyUserProblem(
        "expected",
        t("chat.fileTooLarge", {
          maxSize: `${String(SKILL_RESOURCE_UPLOAD_MAX_BYTES / (1024 * 1024))} MB`,
        }),
      );
      return null;
    }
    let path: string;
    const binary = isBinaryUpload(file);
    if (target.type === "new") {
      const reserved = reserveReferencesPath(
        file.name,
        target.takenPaths,
        target.folder,
      );
      if (
        reserved.type === "invalid" ||
        !isStorableSkillResourcePath(reserved.path)
      ) {
        notifyUserProblem("expected", tSkills("invalidPath"));
        return null;
      }
      path = reserved.path;
      if (binary || isKnownBinaryResourcePath(path)) {
        return Result.tryPromise(async () => {
          await uploadResource.mutateAsync({ path, file });
        });
      }
    } else {
      path = target.path;
    }
    const fileName = path.split("/").at(-1) ?? path;
    const mismatch = () =>
      notifyUserProblem(
        "expected",
        tSkills("resourceTypeMismatch", { name: fileName }),
      );
    if (
      binary ||
      isKnownBinaryResourcePath(path) ||
      (target.type === "replace" &&
        extensionOf(fileName) !== extensionOf(file.name))
    ) {
      mismatch();
      return null;
    }
    const read = await Result.tryPromise(async () =>
      new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      ),
    );
    if (
      Result.isError(read) ||
      read.value.includes("\0") ||
      read.value.startsWith("%PDF-")
    ) {
      mismatch();
      return null;
    }
    if (read.value.length > SKILL_PACKAGE_LIMITS.resourceMaxChars) {
      notifyUserProblem(
        "expected",
        tSkills("resourceTooLong", {
          limit: SKILL_PACKAGE_LIMITS.resourceMaxChars,
        }),
      );
      return null;
    }
    const payload = { path, content: read.value };
    if (target.type === "replace") {
      replaceResource.mutate(payload);
      return null;
    }
    return Result.tryPromise(async () => {
      await createResource.mutateAsync(payload);
    });
  };

  const handleUploadFiles = (
    uploaded: readonly File[],
    folder = "references",
  ) => {
    const takenPaths = new Set(existingPaths);
    // Keep disk order even when reads finish at different speeds. Each write
    // uses the preceding acknowledgement. The mutation reports any conflict.
    const uploadBatch = async () => {
      for (const file of uploaded) {
        const result = await handleUpload(file, {
          type: "new",
          takenPaths,
          folder,
        });
        if (
          result !== null &&
          Result.isError(result) &&
          isVersionConflict(result.error.cause)
        ) {
          break;
        }
      }
    };
    detached(uploadBatch(), "skill-editor.upload");
  };

  const onCreateFile = (path: string, content: string) => {
    if (!isStorableSkillResourcePath(path)) {
      notifyUserProblem("expected", tSkills("invalidPath"));
      return false;
    }
    if (existingPaths.has(path)) {
      notifyUserProblem("expected", tSkills("fileExists"));
      return false;
    }
    createResource.mutate({ path, content });
    return true;
  };

  const review = useSkillBodyReview({
    onRestoreBody: (markdown) =>
      instructions.replace(toStoredMarkdown(markdown, bodyContent)),
    onShow: (shown) => {
      setActiveTab("configure");
      if (shown === "live" && openPath !== undefined) {
        fileNavigation?.select(undefined, { replace: false });
      }
    },
    proposalNavigation,
    skillId,
  });
  const shownFullScreen = fullScreenOf(resolvedTab, fullScreen);
  const toggleFocus = useFocusHandoff();
  const toggle =
    shownFullScreen === undefined
      ? null
      : { focus: toggleFocus, fullScreen: shownFullScreen };
  const header = detail.data && (
    <SkillPageHeader
      access={access}
      changes={changes}
      detail={detail.data}
      fullScreen={filled ? toggle : null}
      onEnable={
        offersEnabling({ canSwitchOn, enabled, view: resolvedTab })
          ? toggleEnabled
          : null
      }
      onPreview={() =>
        openChat({
          activeSkill: skillEditorChatSkill({
            access,
            name: detail.data.name,
            skillId,
            slug: detail.data.slug,
          }),
          label: detail.data.name,
          focus: INSPECTOR_FOCUS_INTENT.claim,
        })
      }
      onRename={
        canEditContent && resolvedTab !== "settings"
          ? () => {
              setNaming(true);
              setActiveTab("settings");
            }
          : null
      }
      onSelectView={(next) => {
        if (isSkillEditorTab(next)) {
          setNaming(false);
          setActiveTab(next);
        }
      }}
      onShow={(next) => draftView?.show(next === "draft")}
      review={review}
      saving={work.isSaving || patchMetadata.isPending}
      shown={state}
      text={text}
      typed={work}
      view={resolvedTab}
      views={views}
    />
  );

  if (detail.isPending) {
    return <SkillDetailPending />;
  }

  return (
    <div
      className="flex min-h-0 w-full flex-1 flex-col"
      {...fullScreenPage(filled)}
    >
      <SkillPageConflict
        failed={work.failedFields}
        filled={filled}
        heldBack={refused}
        isOutdated={isOutdated}
        onLoadField={loadField}
        onTryAgain={work.settle}
        typed={{ command, description, name }}
        path={openPath ?? SKILL_FILE_NAME}
        skill={detail.data}
        skillId={skillId}
        text={text}
      />
      {fileNavigation !== undefined && (
        <SkillTextGuard text={text} work={work} />
      )}
      {header}

      <SkillRecordPanel
        organizationId={activeOrganizationId}
        skillId={skillId}
        tab={resolvedTab}
        userId={userId}
      />
      {resolvedTab === "settings" && detail.data && (
        <SkillSettingsPanel
          boundClientId={detail.data.boundClientId}
          boundWorkspaceId={detail.data.boundWorkspaceId}
          canEditContent={canEditContent}
          command={command}
          commandError={commandError}
          enabled={enabled}
          invocation={invocation}
          name={
            <Input
              aria-label={t("common.name")}
              autoFocus={naming}
              dir={contentDir(name)}
              onBlur={() => commit("name")}
              onChange={(event) =>
                typeDetail("name", event.currentTarget.value)
              }
              readOnly={!canEditContent}
              value={name}
            />
          }
          onChangeCommand={(next) => {
            setCommandError(null);
            typeDetail("command", next);
          }}
          onChangeInvocation={changeInvocation}
          onCommitCommand={() => {
            setCommandError(null);
            commit("command");
          }}
          onToggleEnabled={canSwitchOn ? toggleEnabled : null}
          saving={patchMetadata.isPending}
          scope={detail.data.scope}
          skillId={skillId}
          state={state}
        />
      )}
      {resolvedTab === "configure" && (
        <div
          className="min-h-0 flex-1 overflow-y-auto"
          data-slot="skill-editor-scroll"
          {...pageDockedComposer(filled)}
        >
          <div
            className={cn(
              "mx-auto flex w-full flex-col",
              filled ? "min-h-full max-w-5xl" : SKILL_EDITOR_COLUMN_CLASS,
            )}
          >
            <SkillInstructionsCard
              expand={
                filled || toggle === null ? null : (
                  <FullScreenToggle {...toggle} />
                )
              }
              filled={filled}
              bodyContent={bodyContent}
              description={
                <div className={SKILL_DESCRIPTION_CLASS}>
                  <Textarea
                    aria-label={t("common.description")}
                    // The field's own inset overhangs the line on both sides.
                    className="w-[calc(100%+0.5rem)] shrink-0"
                    dir={contentDir(description)}
                    onBlur={() => commit("description")}
                    onChange={(event) =>
                      typeDetail("description", event.currentTarget.value)
                    }
                    placeholder={t("common.description")}
                    readOnly={!canEditContent}
                    rows={1}
                    value={description}
                    inline
                  />
                </div>
              }
              error={detail.error}
              hasData={detail.data !== undefined}
              editorKey={instructions.editorKey}
              openFile={openSkillFile({
                detail: detail.data,
                editable: canEditContent,
                path: openPath,
                resources,
                text,
              })}
              review={review}
              state={state}
              onPersistBody={(markdown) =>
                instructions.edit(toStoredMarkdown(markdown, bodyContent))
              }
              skillId={skillId}
            />

            {/* Context — supporting files in a clean card; + Add lives in the header. */}
            <div className={SKILL_EDITOR_CARD_CLASS} hidden={filled}>
              <FileDropZone
                exceptionScope={{
                  type: "handler",
                  handlerId: "knowledge.skill-files.drop",
                }}
                className="flex-none"
                coverage="content"
                enabled={canEditContent}
                label={t("workspaces.dropToUploadFiles")}
                onDrop={(dropped) => {
                  handleUploadFiles(dropped);
                }}
              >
                <FileTreeRootDrop
                  className="bg-background sticky top-0 z-10 border-b"
                  contentClassName="flex items-center gap-1.5 px-3 py-2"
                  dragType={skillResourceDragType(skillId)}
                  enabled={isSkillTreeEditable(
                    canEditContent,
                    deleteResource.isPending,
                    moveResources.isPending,
                  )}
                  onMove={(ids, folder) => {
                    moveSkillNodesToFolder({
                      clearSelection: selection.clearSelection,
                      finishMove,
                      folder,
                      ids,
                      mutate: (payload) => moveResources.mutate(payload),
                      nodes: fileNodes,
                      onProblem: (problem) =>
                        notifyUserProblem("expected", tSkills(problem)),
                    });
                  }}
                >
                  <span
                    className="text-foreground me-auto text-sm font-medium"
                    data-slot="skill-editor-files"
                  >
                    {t("chat.composerMenu.context")}
                  </span>
                  {detail.data && (
                    <ContextDownloads
                      picked={picked}
                      setPicked={setPicked}
                      resourceIds={resourceIds}
                      downloading={downloading}
                      download={download}
                      hasFiles={resources.length > 0}
                    />
                  )}
                  {folderIds.length > 0 && (
                    <FolderExpandToggle
                      allExpanded={allFoldersExpanded}
                      onToggle={toggleAllFolders}
                      size="icon-sm"
                    />
                  )}
                  {detail.data && canEditContent && (
                    <RootAddMenu
                      createPending={createResource.isPending}
                      onCreateFile={onCreateFile}
                      onCreateFolder={() => createPendingFolder(null)}
                      onUploadFiles={(uploaded) => {
                        handleUploadFiles(uploaded);
                      }}
                    />
                  )}
                </FileTreeRootDrop>
                <div className="p-2">
                  {detail.data &&
                    (fileNodes.length === 0 ? (
                      <p className="text-muted-foreground px-2 py-3 text-xs">
                        {tSkills("contextEmpty")}
                      </p>
                    ) : (
                      <SkillFileTree
                        access={access}
                        expandedIds={expandedIds}
                        createPending={createResource.isPending}
                        deletePending={deleteResource.isPending}
                        nodes={fileNodes}
                        operations={{
                          skillId,
                          state,
                          archive: download,
                          downloading,
                          selected: picked,
                          toggle: (id) =>
                            setPicked((previous) => {
                              const next = new Set(previous);
                              if (next.has(id)) {
                                next.delete(id);
                              } else {
                                next.add(id);
                              }
                              return next;
                            }),
                          upload: handleUploadFiles,
                          replace: (path, file) =>
                            detached(
                              handleUpload(file, { type: "replace", path }),
                              "skill-editor.upload",
                            ),
                          move: (moves, folders) => {
                            if (moves.length) {
                              moveResources.mutate({ moves, folders });
                            } else {
                              finishMove(folders);
                              selection.clearSelection();
                            }
                          },
                          replacing: replaceResource.isPending,
                        }}
                        onCancelFolderRename={onCancelFolderRename}
                        onCancelRename={() => {
                          setRenamingResourceId(null);
                          setRenameValue("");
                        }}
                        onCreateFile={onCreateFile}
                        onCreateFolder={createPendingFolder}
                        onDeleteFiles={(paths, folders) => {
                          if (paths.length) {
                            deleteResource.mutate({ paths, folders });
                          } else {
                            removeFolders(folders);
                            selection.clearSelection();
                          }
                        }}
                        selection={selection}
                        onSelect={selectFile}
                        onStartFolderRename={(path) => {
                          setRenamingResourceId(null);
                          setRenamingFolderPath(path);
                          setRenameValue(path.split("/").at(-1) ?? path);
                        }}
                        onStartRename={(entry) => {
                          setRenamingFolderPath(null);
                          setRenamingResourceId(entry.id);
                          setRenameValue(entry.fileName);
                        }}
                        onToggleCollapsed={toggleCollapsed}
                        renamePending={moveResources.isPending}
                        renameValue={renameValue}
                        renamingFolderPath={renamingFolderPath}
                        renamingResourceId={renamingResourceId}
                        resources={resources}
                        changedFiles={changedFiles}
                        selected={selected}
                        setRenameValue={setRenameValue}
                      />
                    ))}
                  <DeletedSkillFiles files={changedFiles} />
                </div>
              </FileDropZone>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

type SkillInstructionsCardProps = {
  bodyContent: string;
  description: ReactNode;
  /** Changes when the instructions' editor has to start from the text anew. */
  editorKey: string;
  error: Error | null;
  /** Fills the page with the file in the card. */
  expand: ReactNode;
  /** The card is the page: no frame, no title, the box at the page's end. */
  filled: boolean;
  hasData: boolean;
  onPersistBody: (editorMarkdown: string) => void;
  /** Another of the skill's files, in place of the instructions. */
  openFile:
    | (Pick<
        Parameters<typeof SkillFileWorkspace>[0],
        "copyVersion" | "editable" | "text"
      > & {
        file: SkillResource | undefined;
        path: string;
      })
    | undefined;
  review: SkillBodyReview;
  skillId: string;
  state: SkillState;
};

function SkillInstructionsCard({
  bodyContent,
  description,
  editorKey,
  error,
  expand,
  filled,
  hasData,
  onPersistBody,
  openFile,
  review,
  skillId,
  state,
}: SkillInstructionsCardProps) {
  const t = useTranslations();
  const renderText = () => {
    if (openFile === undefined) {
      return (
        <SkillBodyWorkspace
          description={description}
          editorKey={editorKey}
          frontmatterLength={splitFrontmatter(bodyContent).frontmatter.length}
          key={`${skillId}:${state}`}
          liveMarkdown={toEditorMarkdown(bodyContent)}
          onPersistBody={onPersistBody}
          review={review}
          skillId={skillId}
          state={state}
        />
      );
    }
    if (openFile.file === undefined) {
      return (
        <p className="text-muted-foreground px-[var(--markdown-inset-inline)] py-4 text-sm">
          {t("knowledge.agentSkills.fileSwitcher.missing")}
        </p>
      );
    }
    return (
      <SkillFileWorkspace
        copyVersion={openFile.copyVersion}
        editable={openFile.editable}
        file={openFile.file}
        key={`${openFile.path}:${state}`}
        skillId={skillId}
        state={state}
        text={openFile.text}
      />
    );
  };
  return (
    <div
      className={cn(SKILL_TEXT_INSET_CLASS, filled && "flex flex-1 flex-col")}
      data-slot="skill-editor-instructions"
    >
      {error && (
        <p className="text-destructive text-sm">
          {userErrorFromThrown(error, t("common.unexpectedError"))}
        </p>
      )}
      {hasData && (
        <div
          className={cn(
            filled ? "flex flex-1 flex-col" : SKILL_EDITOR_CARD_CLASS,
          )}
        >
          {!filled && (
            <SkillFileCardHeader action={expand}>
              {openFile === undefined ? (
                <SkillInstructionsTitle file={SKILL_FILE_NAME}>
                  {t("flows.steps.instructions")}
                </SkillInstructionsTitle>
              ) : (
                <TruncatedText>
                  <BidiText>{openFile.path}</BidiText>
                </TruncatedText>
              )}
            </SkillFileCardHeader>
          )}
          {renderText()}
        </div>
      )}
    </div>
  );
}

type SkillSettingsPanelProps = {
  boundClientId: string | null;
  boundWorkspaceId: string | null;
  canEditContent: boolean;
  command: string;
  commandError: string | null;
  enabled: boolean;
  invocation: SkillInvocation;
  /** The field for the skill's name. */
  name: ReactNode;
  onChangeCommand: (value: string) => void;
  onChangeInvocation: (next: SkillInvocation) => void;
  onCommitCommand: () => void;
  /** Null for a skill that publishing switches on. */
  onToggleEnabled: (() => void) | null;
  saving: boolean;
  scope: "private" | "team";
  skillId: string;
  state: SkillState;
};

function SkillSettingsPanel({
  boundClientId,
  boundWorkspaceId,
  canEditContent,
  command,
  commandError,
  enabled,
  invocation,
  name,
  onChangeCommand,
  onChangeInvocation,
  onCommitCommand,
  onToggleEnabled,
  saving,
  scope,
  skillId,
  state,
}: SkillSettingsPanelProps) {
  const t = useTranslations();
  const tSkills = useTranslations("knowledge.agentSkills");
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-6 py-5">
        <div className="rounded-xl border p-5">
          <div className="mb-4 flex items-center justify-between gap-2">
            <p className="text-foreground text-sm font-medium">
              {tSkills("howItRuns")}
            </p>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground rounded-md border px-2 py-0.5 text-xs">
                {scope === "team"
                  ? tSkills("scopeTeam")
                  : tSkills("scopePrivate")}
              </span>
              <SkillExportMenu skillId={skillId} state={state} />
              {onToggleEnabled !== null && (
                <Button
                  disabled={saving}
                  disabledReason={t("common.saving")}
                  onClick={onToggleEnabled}
                  size="sm"
                  variant={enabled ? "secondary" : "default"}
                >
                  <PowerIcon className="size-3.5" />
                  {enabled ? tSkills("disableSkill") : tSkills("enableSkill")}
                </Button>
              )}
            </div>
          </div>
          <div className="grid max-w-2xl grid-cols-[10rem_minmax(0,1fr)] items-start gap-x-4 gap-y-4">
            <span className="text-muted-foreground mt-1.5 text-sm">
              {t("common.name")}
            </span>
            {name}
            <Label
              className="mt-1.5"
              htmlFor="edit-skill-command"
              variant="muted"
            >
              <span className="font-normal">
                {t("knowledge.skills.commandLabel")}
              </span>
            </Label>
            <div className="flex flex-col gap-1">
              <div className="flex items-stretch">
                <span className="bg-muted border-border flex items-center rounded-s-md border border-e-0 px-2 text-xs">
                  /
                </span>
                <Input
                  className={cn(
                    "rounded-s-none",
                    commandError && "border-destructive",
                  )}
                  dir="ltr"
                  id="edit-skill-command"
                  onBlur={onCommitCommand}
                  onChange={(event) =>
                    onChangeCommand(event.currentTarget.value)
                  }
                  placeholder={t("knowledge.skills.commandPlaceholder")}
                  readOnly={!canEditContent}
                  value={command}
                />
              </div>
              {commandError ? (
                <p className="text-destructive text-xs">{commandError}</p>
              ) : (
                <p className="text-muted-foreground text-xs">
                  {t("knowledge.skills.commandHelp")}
                </p>
              )}
            </div>
            <SkillInvocationField
              locked={!canEditContent}
              onChange={onChangeInvocation}
              saving={saving}
              value={invocation}
            />
            <SkillAvailabilitySummary
              boundClientId={boundClientId}
              boundWorkspaceId={boundWorkspaceId}
              scope={scope}
            />
          </div>
        </div>
      </div>
    </ScrollArea>
  );
}

type SkillFileChangeNoteProps = {
  file: SkillResource | undefined;
  files: SkillChanges["files"];
};

const SkillFileChangeNote = ({ file, files }: SkillFileChangeNoteProps) => {
  const changed = files.find(({ path }) => path === file?.path);
  return changed === undefined ? null : (
    <SkillFileChangeBadge change={changed.change} />
  );
};

/** Files the draft deletes: they are gone from the tree, not yet for others. */
const DeletedSkillFiles = ({
  files,
}: Pick<SkillFileChangeNoteProps, "files">) => {
  const deleted = files.filter(({ change }) => change === "deleted");
  return deleted.length === 0 ? null : (
    <ul className="mt-1 border-t px-2 pt-1">
      {deleted.map((file) => (
        <li key={file.path}>
          <SkillChangeRow file={file} />
        </li>
      ))}
    </ul>
  );
};

type SkillFileTreeProps = {
  operations: ResourceOperations;
  access: SkillEditAccess;
  expandedIds: Set<string>;
  createPending: boolean;
  deletePending: boolean;
  nodes: FileTreeNode[];
  onCancelFolderRename: () => void;
  onCancelRename: () => void;
  onCreateFile: (path: string, content: string) => boolean;
  onCreateFolder: (parentPath: string | null) => void;
  onDeleteFiles: (files: string[], folders: string[]) => void;
  selection: ReturnType<typeof useFileTreeSelection>;
  onSelect: (next: NonNullable<SelectedFile>) => void;
  onStartFolderRename: (folderPath: string) => void;
  onStartRename: (entry: TreeEntry) => void;
  onToggleCollapsed: (path: string) => void;
  renamePending: boolean;
  renameValue: string;
  renamingFolderPath: string | null;
  renamingResourceId: string | null;
  resources: SkillResource[];
  /** Files that differ from the published ones. */
  changedFiles: SkillChanges["files"];
  selected: SelectedFile;
  setRenameValue: (value: string) => void;
};

/**
 * Whether the assistant may use the skill on its own or only when the user
 * invokes it. A label/field pair for the metadata grid it sits in.
 */
function SkillInvocationField({
  locked,
  onChange,
  saving,
  value,
}: {
  /** The caller may not change this skill's settings. */
  locked: boolean;
  onChange: (next: SkillInvocation) => void;
  saving: boolean;
  value: SkillInvocation;
}) {
  const tSkills = useTranslations("knowledge.agentSkills");
  const tCommon = useTranslations("common");
  return (
    <>
      <Label className="mt-1.5" htmlFor="edit-skill-invocation" variant="muted">
        <span className="font-normal">{tCommon("whenToUse")}</span>
      </Label>
      <div className="flex flex-col gap-1">
        <Select
          disabled={locked || saving}
          onValueChange={(next) => {
            if (next === "auto" || next === "manual") {
              onChange(next);
            }
          }}
          value={value}
        >
          <SelectTrigger className="w-fit min-w-48" id="edit-skill-invocation">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="auto">{tSkills("invocationAuto")}</SelectItem>
            <SelectItem value="manual">
              {tSkills("invocationManual")}
            </SelectItem>
          </SelectPopup>
        </Select>
        <p className="text-muted-foreground text-xs">
          {value === "auto"
            ? tSkills("invocationAutoHelp")
            : tSkills("invocationManualHelp")}
        </p>
      </div>
    </>
  );
}

function ContextDownloads({
  picked,
  setPicked,
  resourceIds,
  downloading,
  download,
  hasFiles,
}: {
  picked: ReadonlySet<string> | null;
  setPicked: (next: ReadonlySet<string> | null) => void;
  resourceIds: string[];
  downloading: boolean;
  download: (selection?: Parameters<ResourceOperations["archive"]>[0]) => void;
  hasFiles: boolean;
}) {
  const t = useTranslations();
  const tSkills = useTranslations("knowledge.agentSkills");
  const format = useFormatter();
  return picked ? (
    <>
      <Button size="sm" variant="ghost" onClick={() => setPicked(null)}>
        {t("common.cancel")}
      </Button>
      <Button
        size="sm"
        variant="secondary"
        disabled={!resourceIds.length || downloading}
        disabledReason={
          downloading ? t("common.preparing") : tSkills("selectFiles")
        }
        onClick={() => download({ resourceIds })}
      >
        {tSkills("downloadSelected")} ({format.number(resourceIds.length)})
      </Button>
    </>
  ) : (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("common.download")}
            title={t("common.download")}
            disabled={downloading}
            disabledReason={t("common.preparing")}
          />
        }
      >
        <DownloadIcon className="size-4" />
      </MenuTrigger>
      <MenuPopup>
        {hasFiles && (
          <MenuItem onClick={() => setPicked(new Set())}>
            {tSkills("selectFiles")}
          </MenuItem>
        )}
        <MenuItem onClick={() => download()}>
          {tSkills("downloadWholeSkill")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

const skillResourceDragType = (skillId: string) => `skill-resource:${skillId}`;

const isSkillTreeEditable = (
  canEdit: boolean,
  deletePending: boolean,
  movePending: boolean,
) => canEdit && !deletePending && !movePending;

type SkillTreePlanProblem = Exclude<
  ReturnType<ReturnType<typeof skillTreePaths>["plan"]>["type"],
  "ok"
>;

const moveSkillNodesToFolder = ({
  clearSelection,
  finishMove,
  folder,
  ids,
  mutate,
  nodes,
  onProblem,
}: {
  clearSelection: () => void;
  finishMove: (folders: { from: string; to: string }[]) => void;
  folder: string | null;
  ids: string[];
  mutate: (payload: {
    moves: { from: string; to: string }[];
    folders: { from: string; to: string }[];
  }) => void;
  nodes: FileTreeNode[];
  onProblem: (problem: SkillTreePlanProblem) => void;
}) => {
  const plan = skillTreePaths(nodes, ids).plan({ folder });
  if (plan.type !== "ok") {
    onProblem(plan.type);
    return;
  }
  if (!plan.moves.length && !plan.directories.length) {
    return;
  }
  if (plan.moves.length) {
    mutate({ moves: plan.moves, folders: plan.directories });
  } else {
    finishMove(plan.directories);
    clearSelection();
  }
};

export function SkillFileTree({
  operations,
  access,
  expandedIds,
  createPending,
  deletePending,
  nodes,
  onCancelFolderRename,
  onCancelRename,
  onCreateFile,
  onCreateFolder,
  onDeleteFiles,
  selection,
  onSelect,
  onStartFolderRename,
  onStartRename,
  onToggleCollapsed,
  renamePending,
  renameValue,
  renamingFolderPath,
  renamingResourceId,
  resources,
  changedFiles,
  selected,
  setRenameValue,
}: SkillFileTreeProps) {
  const resourceById = new Map(
    resources.map((resource) => [resource.id, resource]),
  );
  const t = useTranslations("knowledge.agentSkills");
  const [request, setRequest] = useState<SkillTreeRequest | null>(null);
  const editable = access === "content" && !deletePending && !renamePending;
  const startRename = (id: string) => {
    const resource = resourceById.get(id);
    if (resource) {
      onStartRename({
        id,
        path: resource.path,
        fileName: resource.path.split("/").at(-1) ?? resource.path,
      });
    } else {
      onStartFolderRename(id);
    }
  };
  const submit = (
    ids: string[],
    target: { folder: string | null } | { rename: string },
  ) => {
    if (!editable) {
      return;
    }
    const plan = skillTreePaths(nodes, ids).plan(target);
    if (plan.type !== "ok") {
      notifyUserProblem("expected", t(plan.type));
      return;
    }
    if (!plan.moves.length && !plan.directories.length) {
      onCancelFolderRename();
      onCancelRename();
      return;
    }
    operations.move(plan.moves, plan.directories);
  };
  return (
    <>
      {editable && request && (
        <SkillTreeDialog
          request={request}
          paths={skillTreePaths(nodes, request.ids)}
          close={() => setRequest(null)}
          onMove={(folder) => submit(request.ids, { folder })}
          onDelete={onDeleteFiles}
        />
      )}
      <FileTree
        interaction={{
          ...selection,
          type: "select",
          dragType: skillResourceDragType(operations.skillId),
          editable,
          onMove: (ids, folder) => submit(ids, { folder }),
          onRename: startRename,
          onMoveRequest: (ids) => setRequest({ type: "move", ids }),
          onDelete: (ids) => setRequest({ type: "delete", ids }),
        }}
        expandedIds={expandedIds}
        nodes={nodes}
        onSelect={(node) => {
          const resource = resourceById.get(node.id);
          if (resource) {
            onSelect({
              type: "resource",
              resourceId: resource.id,
              path: resource.path,
            });
          }
        }}
        onToggle={onToggleCollapsed}
        renderRow={(node, row): ReactNode => {
          const path =
            node.kind === "folder" ? node.id : resourceById.get(node.id)?.path;
          if (
            !path ||
            node.id === renamingResourceId ||
            node.id === renamingFolderPath
          ) {
            return row;
          }
          return (
            <SkillResourceRow
              key={node.id}
              node={node}
              path={path}
              editable={editable}
              onMove={() =>
                setRequest({
                  type: "move",
                  ids: fileTreeActionIds(node.id, selection.selectedIds),
                })
              }
              onDelete={() =>
                setRequest({
                  type: "delete",
                  ids: fileTreeActionIds(node.id, selection.selectedIds),
                })
              }
              onRename={() => startRename(node.id)}
              hasOriginal={
                resourceById.get(node.id)?.originalMediaType !== undefined
              }
              operations={operations}
            >
              {row}
            </SkillResourceRow>
          );
        }}
        renderActions={(node) => {
          if (node.kind === "folder") {
            if (node.id === renamingFolderPath) {
              return null;
            }
            return (
              <>
                {editable && (
                  <FolderCreateActions
                    createPending={createPending}
                    folderPath={node.id}
                    onCreateFile={onCreateFile}
                    onCreateFolder={onCreateFolder}
                  />
                )}
                {(editable || containsSkillFile(node)) && (
                  <EntityActionsButton />
                )}
              </>
            );
          }
          return node.id === renamingResourceId ? null : (
            <EntityActionsButton />
          );
        }}
        renderIcon={(node) => {
          if (node.kind === "file") {
            return <SkillFileIcon fileName={node.name} />;
          }
          return undefined;
        }}
        renderName={(node) => (
          <>
            <TruncatedText className="whitespace-pre">
              <BidiText>{node.name}</BidiText>
            </TruncatedText>
            <SkillFileChangeNote
              file={resourceById.get(node.id)}
              files={changedFiles}
            />
          </>
        )}
        renderRenameField={(node) => {
          if (node.kind === "folder" && renamingFolderPath === node.id) {
            return (
              <InlineRenameInput
                onBlur={onCancelFolderRename}
                onCancel={onCancelFolderRename}
                onValueChange={setRenameValue}
                onCommit={() =>
                  submit([node.id], { rename: renameValue.trim() })
                }
                value={renameValue}
              />
            );
          }
          const resource = resourceById.get(node.id);
          if (
            node.kind === "file" &&
            renamingResourceId === node.id &&
            resource
          ) {
            return (
              <InlineRenameInput
                onBlur={onCancelRename}
                onCancel={onCancelRename}
                onValueChange={setRenameValue}
                onCommit={() =>
                  submit([node.id], { rename: renameValue.trim() })
                }
                value={renameValue}
              />
            );
          }
          return null;
        }}
        selectedId={selected?.resourceId ?? null}
      />
    </>
  );
}

type TreeEntry = {
  id: string;
  path: string;
  fileName: string;
};

type FolderCreateActionsProps = {
  createPending: boolean;
  folderPath: string;
  onCreateFile: (path: string, content: string) => boolean;
  onCreateFolder: (parentPath: string) => void;
};

// The "+ file" / "+ folder" affordances for a folder row, surfaced as the
// FileTree's hover actions.
function FolderCreateActions({
  createPending,
  folderPath,
  onCreateFile,
  onCreateFolder,
}: FolderCreateActionsProps) {
  const tCommon = useTranslations("common");
  const tSkills = useTranslations("knowledge.agentSkills");
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [filename, setFilename] = useState("");

  const submitNewFile = () => {
    const trimmed = filename.trim();
    if (!trimmed) {
      return;
    }
    const normalized = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
    if (onCreateFile(`${folderPath}/${normalized}`, "")) {
      setFilename("");
      setNewFileOpen(false);
    }
  };

  return (
    <>
      <Button
        aria-label={tSkills("newFolder")}
        onClick={() => onCreateFolder(folderPath)}
        size="icon-sm"
        variant="ghost"
      >
        <FolderPlusIcon className="size-3.5" />
      </Button>
      <Popover onOpenChange={setNewFileOpen} open={newFileOpen}>
        <PopoverTrigger
          render={
            <Button
              aria-label={tSkills("newFile")}
              size="icon-sm"
              variant="ghost"
            >
              <PlusIcon className="size-3.5" />
            </Button>
          }
        />
        <PopoverContent className="w-64">
          <div className="flex flex-col gap-2">
            <Input
              autoFocus
              onChange={(event) => setFilename(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submitNewFile();
                }
                if (event.key === "Escape") {
                  setNewFileOpen(false);
                }
              }}
              placeholder={tSkills("newFileFilenamePlaceholder")}
              value={filename}
            />
            <Button
              className="w-full"
              disabled={createPending || filename.trim().length === 0}
              disabledReason={
                createPending ? tCommon("creating") : tSkills("enterFileName")
              }
              onClick={submitNewFile}
              size="sm"
            >
              {tSkills("newFile")}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}

type RootAddMenuProps = {
  createPending: boolean;
  onCreateFile: (path: string, content: string) => boolean;
  onCreateFolder: () => void;
  onUploadFiles: (files: File[]) => void;
};

// Root-level "Add" affordance, mirroring the matters Files view: a menu with
// upload, new file, and new folder (created immediately, named inline).
function RootAddMenu({
  createPending,
  onCreateFile,
  onCreateFolder,
  onUploadFiles,
}: RootAddMenuProps) {
  const t = useTranslations();
  const tSkills = useTranslations("knowledge.agentSkills");
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [path, setPath] = useState("");

  const closePopover = () => {
    setNewFileOpen(false);
    setPath("");
  };

  const submitNewFile = () => {
    const trimmed = path.trim();
    if (!trimmed) {
      return;
    }
    if (onCreateFile(trimmed, "")) {
      closePopover();
    }
  };

  return (
    <>
      <Menu>
        <MenuTrigger
          nativeButton
          render={
            <Button ref={triggerRef} size="xs" variant="ghost">
              <PlusIcon />
              {t("common.add")}
            </Button>
          }
        />
        <MenuPopup>
          <MenuItem
            onClick={() =>
              openFilePicker({ multiple: true, onPick: onUploadFiles })
            }
          >
            <UploadIcon />
            {t("common.uploadFiles")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={() => setNewFileOpen(true)}>
            <FilePlusIcon />
            {tSkills("newFile")}
          </MenuItem>
          <MenuItem onClick={onCreateFolder}>
            <FolderPlusIcon />
            {tSkills("newFolder")}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <Popover
        onOpenChange={(open) => {
          if (!open) {
            closePopover();
          }
        }}
        open={newFileOpen}
      >
        <PopoverContent anchor={triggerRef} className="w-72">
          <div className="flex flex-col gap-2">
            <Input
              autoFocus
              onChange={(event) => setPath(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submitNewFile();
                }
                if (event.key === "Escape") {
                  closePopover();
                }
              }}
              placeholder={tSkills("newFilePathPlaceholder")}
              value={path}
            />
            <Button
              className="w-full"
              disabled={createPending || path.trim().length === 0}
              disabledReason={
                createPending ? t("common.creating") : tSkills("enterFileName")
              }
              onClick={submitNewFile}
              size="sm"
            >
              {tSkills("newFile")}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}

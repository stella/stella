import { useRef, useState } from "react";
import type { ReactNode } from "react";

import {
  replaceEqualDeep,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  SKILL_RESOURCE_PATH_PATTERN,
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
  SKILL_FILE_NAME,
  SKILL_PACKAGE_LIMITS,
} from "@stll/skills/format";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { useLatestCallback } from "@stll/ui/effects";
import { EntityActionsButton } from "@stll/ui/entity-actions";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  DownloadIcon,
  FilePlusIcon,
  FolderPlusIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  PowerIcon,
  Trash2Icon,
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
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import { pageDockedComposer } from "@/components/ai-suggestions/composer-geometry";
import { FileDropZone } from "@/components/file-drop-zone";
import { FileTree } from "@/components/file-tree/file-tree";
import type { FileTreeNode } from "@/components/file-tree/file-tree";
import { FolderExpandToggle } from "@/components/file-tree/folder-expand-toggle";
import { skillEditorChatSkill } from "@/components/inspector/inspector-active-skill";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import {
  buildSkillResourceTabId,
  useInspectorTabsStore,
} from "@/components/inspector/inspector-tabs-store";
import {
  fullScreenPage,
  type SkillFullScreen,
} from "@/components/inspector/skill-history/full-screen-toggle";
import {
  createSerializedSaver,
  type SerializedSaveContext,
} from "@/components/inspector/skill-history/serialized-save";
import { SkillBodyWorkspace } from "@/components/inspector/skill-history/skill-body-workspace";
import type {
  SkillEditAccess,
  SkillProposalNavigation,
} from "@/components/inspector/skill-history/skill-history.logic";
import {
  type SkillBodyReview,
  useSkillBodyReview,
} from "@/components/inspector/skill-history/use-skill-body-review";
import { useSkillEditAccess } from "@/components/inspector/skill-history/use-skill-edit-access";
import { useSkillView } from "@/components/inspector/skill-history/use-skill-view";
import { useSkillWrites } from "@/components/inspector/skill-history/use-skill-writes";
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
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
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
import { useResourceMutation } from "@/lib/workspace-realtime";

import { SkillAvailabilitySummary } from "./skill-availability-field";
import { SkillFilesPending } from "./skill-detail.pending";
import { exportSkillPackage, SkillExportMenu } from "./skill-export-menu";
import { SkillFileWorkspace } from "./skill-file-workspace";
import {
  outstandingSkillTextWrites,
  rebaseSkillMetadataDraft,
  settleSkillTextWrite,
  skillMetadataDraft,
} from "./skill-metadata-draft.logic";
import type {
  SkillInvocation,
  SkillMetadataSnapshot,
  SkillTextWrite,
  SkillTextWrites,
} from "./skill-metadata-draft.logic";
import { SkillMonitorPanel } from "./skill-monitor-panel";
import { SkillHeaderControls } from "./skill-publish-controls";
import {
  FILENAME_PATTERN,
  reserveReferencesPath,
} from "./skill-resource-path.logic";
import {
  containsSkillFile,
  downloadSkillArchive,
  extensionOf,
  type ResourceOperations,
  SkillResourceRow,
} from "./skill-resource-row";
import { useSkillFileDrafts } from "./use-skill-file-drafts";

// Default name for a freshly created (still empty) folder. A path segment,
// not user-facing copy: resource paths only allow lowercase ASCII, so a
// translated default would fail validation.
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

type SkillEditorTab = "configure" | "monitor" | "settings";

const isSkillEditorTab = (value: unknown): value is SkillEditorTab =>
  value === "configure" || value === "monitor" || value === "settings";

const resolveSkillEditorTab = (
  activeTab: SkillEditorTab,
  canViewMonitor: boolean,
): SkillEditorTab =>
  activeTab === "monitor" && !canViewMonitor ? "configure" : activeTab;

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

type SkillEditorProps = {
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

const useSkillMetadataDraft = (snapshot: SkillMetadataSnapshot | undefined) => {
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
  const [baseline, setBaseline] = useState<{
    snapshot: SkillMetadataSnapshot | undefined;
    writes: SkillTextWrites;
  }>({ snapshot, writes: {} });
  const { snapshot: lastDetailData, writes: textWrites } = baseline;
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
  const nextDetailData = snapshot ?? lastDetailData;
  if (nextDetailData !== undefined) {
    const outstanding =
      nextDetailData.id === lastDetailData?.id
        ? outstandingSkillTextWrites(textWrites, nextDetailData)
        : {};
    // A read can overtake its PATCH response. Reconcile the submitted raw
    // input against that snapshot when the acknowledgement releases it.
    const nextBaseline =
      nextDetailData === lastDetailData && outstanding === textWrites
        ? baseline
        : { snapshot: nextDetailData, writes: outstanding };
    if (nextBaseline !== baseline) {
      setBaseline(nextBaseline);
      const rebased =
        lastDetailData === undefined
          ? skillMetadataDraft(nextDetailData)
          : rebaseSkillMetadataDraft({
              draft: { command, description, enabled, invocation, name },
              next: nextDetailData,
              previous: lastDetailData,
              writes: textWrites,
            });
      setName(rebased.name);
      setDescription(rebased.description);
      setEnabled(rebased.enabled);
      setInvocation(rebased.invocation);
      setCommand(rebased.command);
    }
  }

  const isCurrentCommand = useLatestCallback(
    (request: SkillTextWrite) =>
      textWrites.command?.write === request && command === request.raw,
  );
  return {
    name,
    setName,
    description,
    setDescription,
    command,
    setCommand,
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

const isVersionConflict = (error: unknown) =>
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
 */
const useSkillEditorTab = (navigation: SkillFileNavigation | undefined) => {
  const place = navigation?.place;
  const [view, setView] = useState<{
    place: string | undefined;
    tab: SkillEditorTab;
  }>({ place, tab: "configure" });
  return {
    activeTab: view.place === place ? view.tab : "configure",
    setActiveTab: (tab: SkillEditorTab) => setView({ place, tab }),
  };
};

type SkillTextGuardProps = {
  /** The instructions; `settle` saves them, false when it could not. */
  body: { isDirty: boolean; settle: () => Promise<boolean> };
  files: ReturnType<typeof useSkillFileDrafts>;
  /** The file on screen; none for the instructions. */
  openPath: string | undefined;
};

const shownFile = (search: object) =>
  "file" in search ? search.file : undefined;

/** Holds a change to another file of the page until the text is saved. */
const SkillTextGuard = ({ body, files, openPath }: SkillTextGuardProps) => {
  useUnsavedWork({
    guard: "decide-navigation",
    isDirty: openPath === undefined ? body.isDirty : files.drafts.has(openPath),
    leavesWork: ({ current, next }) =>
      current.pathname === next.pathname &&
      shownFile(current.search) !== shownFile(next.search),
    shouldBlockNavigation: async () => {
      const saved =
        openPath === undefined
          ? await body.settle()
          : await files.settle(openPath);
      return !saved;
    },
    surface: "skill-editor",
  });
  return null;
};

type EnableSkillButtonProps = {
  /** Null for people who may not switch the skill on. */
  onEnable: (() => void) | null;
  saving: boolean;
  shown: boolean;
};

const EnableSkillButton = ({
  onEnable,
  saving,
  shown,
}: EnableSkillButtonProps) => {
  const t = useTranslations();
  if (onEnable === null || !shown) {
    return null;
  }
  return (
    <Button
      disabled={saving}
      disabledReason={t("common.saving")}
      onClick={onEnable}
      size="sm"
    >
      <PowerIcon className="size-3.5" />
      {t("knowledge.agentSkills.enableSkill")}
    </Button>
  );
};

type OpenSkillFileOptions = {
  canEdit: boolean;
  files: ReturnType<typeof useSkillFileDrafts>;
  path: string | undefined;
  resources: readonly SkillResource[];
};

const openSkillFile = ({
  canEdit,
  files,
  path,
  resources,
}: OpenSkillFileOptions): SkillInstructionsCardProps["openFile"] =>
  path === undefined
    ? undefined
    : {
        draft: files.drafts.get(path),
        editable: canEdit,
        file: resources.find((resource) => resource.path === path),
        onEdit: (content) => files.edit(path, content),
        path,
      };

const useSkillDraft = (
  id: string,
  detail: { body: string; updatedAt: string } | undefined,
) => {
  const write = useSkillWrites(id, detail?.updatedAt);
  const t = useTranslations();
  const [conflict, setConflict] = useState(false);
  const [unsaved, setUnsaved] = useState<string>();
  const bodyContent = unsaved ?? detail?.body ?? "";
  const reportFailure = (error: unknown, title?: string) => {
    if (isVersionConflict(error)) {
      setConflict(true);
      return;
    }
    toastError(error, title ?? t("common.unexpectedError"));
  };
  const reportUnsaved = (error: unknown, path: string) =>
    reportFailure(
      error,
      t("knowledge.agentSkills.fileSwitcher.notSaved", {
        name: path.split("/").at(-1) ?? path,
      }),
    );

  return {
    write,
    conflict,
    unsaved,
    setUnsaved,
    bodyContent,
    reportFailure,
    reportUnsaved,
  };
};

export function SkillEditor({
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

  const [lookAtDraft, setLookAtDraft] = useState(false);
  const { changes, detail, state } = useSkillView({ lookAtDraft, skillId });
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
  const { activeTab, setActiveTab } = useSkillEditorTab(fileNavigation);
  const canViewMonitor = access !== "none";
  const resolvedTab = resolveSkillEditorTab(activeTab, canViewMonitor);
  const filled = isFilled(resolvedTab, fullScreen);
  const tabLabels: Record<SkillEditorTab, string> = {
    configure: t("organization.aiConfig.configure"),
    monitor: tSkills("tabMonitor"),
    settings: tSkills("howItRuns"),
  };
  const {
    name,
    setName,
    description,
    setDescription,
    command,
    setCommand,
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

  // Every folder path visible in the tree (resource prefixes + pending),
  // for deduplicating new-folder names and validating folder renames.
  const folderPrefixes = (() => {
    const out = new Set<string>(emptyPendingFolders);
    for (const entry of resources) {
      const segments = entry.path.split("/");
      for (let i = 1; i < segments.length; i += 1) {
        out.add(segments.slice(0, i).join("/"));
      }
    }
    return out;
  })();

  const createPendingFolder = (parentPath: string | null) => {
    const prefix = parentPath ? `${parentPath}/` : "";
    let path = `${prefix}${NEW_FOLDER_BASE}`;
    let suffix = 1;
    while (folderPrefixes.has(path)) {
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

  const onConfirmFolderRename = (folderPath: string, nextName: string) => {
    const trimmed = nextName.trim();
    const parent = folderPath.split("/").slice(0, -1).join("/");
    const nextPath = parent ? `${parent}/${trimmed}` : trimmed;
    if (nextPath === folderPath || trimmed.length === 0) {
      onCancelFolderRename();
      return;
    }
    if (!FILENAME_PATTERN.test(trimmed) || folderPrefixes.has(nextPath)) {
      notifyUserProblem("expected", tSkills("invalidPath"));
      return;
    }
    setPendingFolders((current) =>
      current.map((folder) => (folder === folderPath ? nextPath : folder)),
    );
    onCancelFolderRename();
  };

  const onRemovePendingFolder = (folderPath: string) => {
    setPendingFolders((current) =>
      current.filter((folder) => folder !== folderPath),
    );
  };

  const safeSkillId = toSafeId<"agentSkill">(skillId);
  // The slug identifies the skill in tab ids; the name is only its title.
  const skillName = detail.data?.slug ?? "";
  const {
    write,
    conflict,
    unsaved,
    setUnsaved,
    bodyContent,
    reportFailure,
    reportUnsaved,
  } = useSkillDraft(skillId, detail.data);
  const sendBody = async (body: string) => {
    const saved = await Result.tryPromise(async () =>
      write(async (expectedUpdatedAt) =>
        invokeCapability("skills.update", async (request) =>
          unwrapApiResponse(
            await api
              .skills({ skillId: safeSkillId })
              .patch({ body, expectedUpdatedAt }, request),
          ),
        ),
      ),
    );
    if (saved.isOk()) {
      // Another file may come on screen, and this one back, before the read.
      queryClient.setQueryData(detailOptions.queryKey, (current) =>
        current ? { ...current, body } : current,
      );
      onChanged();
    }
    return saved;
  };
  const settleBody = async () => {
    if (unsaved === undefined) {
      return true;
    }
    const saved = await sendBody(unsaved);
    if (saved.isErr()) {
      reportUnsaved(saved.error.cause, SKILL_FILE_NAME);
      return false;
    }
    setUnsaved((current) => (current === unsaved ? undefined : current));
    return true;
  };
  // Inline Instructions (SKILL.md) autosave: preserves the frontmatter block
  // owned by the metadata fields above and refreshes the detail cache.
  const writeBodyMarkdown = useLatestCallback(
    async (
      _key: string,
      { markdown, storedBase }: { markdown: string; storedBase: string },
      {
        hasPending,
      }: SerializedSaveContext<{ markdown: string; storedBase: string }>,
    ) => {
      const saved = await sendBody(toStoredMarkdown(markdown, storedBase));
      if (saved.isErr() && !hasPending()) {
        reportUnsaved(saved.error.cause, SKILL_FILE_NAME);
      }
      if (saved.isOk() && !hasPending()) {
        setUnsaved(undefined);
      }
    },
  );
  const [saveBodyMarkdown] = useState(() =>
    createSerializedSaver(writeBodyMarkdown),
  );
  const persistBody = (editorMarkdown: string) => {
    setUnsaved(toStoredMarkdown(editorMarkdown, bodyContent));
    saveBodyMarkdown(skillId, {
      markdown: editorMarkdown,
      storedBase: bodyContent,
    });
  };
  const adoptBody = (editorMarkdown: string) => {
    queryClient.setQueryData(detailOptions.queryKey, (current) =>
      current
        ? { ...current, body: toStoredMarkdown(editorMarkdown, current.body) }
        : current,
    );
    onChanged();
    // Review returns a revision id. Adopt a new base only after reading
    // the accepted body back, never from an unrelated background refetch.
    detached(
      write(async () => {
        const current = await detail.refetch();
        if (
          !current.isSuccess ||
          unsaved !== undefined ||
          conflict ||
          toEditorMarkdown(current.data.body) !== editorMarkdown
        ) {
          return null;
        }
        return current.data;
      }),
      "skill-editor.adopt-body",
    );
  };
  const restoreBody = (editorMarkdown: string) => {
    persistBody(editorMarkdown);
  };
  // The editor reads its text once: one replaced as a whole mounts anew.
  const [bodyGeneration, setBodyGeneration] = useState(0);

  const openResourceInInspector = (resource: {
    path: string;
    content: string;
    updatedAt?: string;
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
      updatedAt: resource.updatedAt ?? detail.data.updatedAt,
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
  const patchMetadata = useMutation({
    mutationFn: async (request: MetadataWrite) =>
      write(async (expectedUpdatedAt) => {
        const previous = detail.data;
        const sent = await queryResultWithExpectedRefusal({
          run: async () =>
            unwrapApiResponse(
              await api
                .skills({ skillId: safeSkillId })
                .patch({ ...metadataPatch(request), expectedUpdatedAt }),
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
        const refused =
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
            outcome: refused ? "refused" : "uncertain",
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
            !refused &&
            previous?.updatedAt === expectedUpdatedAt &&
            Temporal.Instant.compare(fresh.updatedAt, expectedUpdatedAt) > 0
          ) {
            const projected = {
              ...previous,
              ...metadataPatch(request),
              updatedAt: fresh.updatedAt,
              contentHash: fresh.contentHash,
              draft: fresh.draft,
              slug: request.field === "name" ? fresh.slug : previous.slug,
            };
            if (replaceEqualDeep(fresh, projected) === fresh) {
              return { id: fresh.id, updatedAt: fresh.updatedAt };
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
      }),
    onSuccess: (saved, request) => {
      if ("field" in request) {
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
        return;
      }
      reportFailure(error);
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
      write(async (expectedUpdatedAt) => {
        const response = await api
          .skills({ skillId: safeSkillId })
          .resources.post({ ...payload, expectedUpdatedAt });
        return unwrapApiResponse(response);
      }),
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
      write(async (expectedUpdatedAt) => {
        const response = await api
          .skills({ skillId: safeSkillId })
          .resources.upload.post({
            ...payload,
            expectedUpdatedAt,
          });
        return unwrapApiResponse(response);
      }),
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

  const writeFile = async (payload: { path: string; content: string }) => {
    const saved = await write(async (expectedUpdatedAt) =>
      unwrapApiResponse(
        await invokeCapability("skills.resources.update", async (request) =>
          api
            .skills({ skillId: safeSkillId })
            .resources.patch({ ...payload, expectedUpdatedAt }, request),
        ),
      ),
    );
    queryClient.setQueryData(detailOptions.queryKey, (current) =>
      current
        ? {
            ...current,
            resources: current.resources.map((entry) =>
              entry.path === saved.path
                ? { ...entry, content: saved.content }
                : entry,
            ),
          }
        : current,
    );
    useInspectorTabsStore
      .getState()
      .updateSkillResourceTabContent(
        buildSkillResourceTabId({ skillName, resourcePath: saved.path }),
        saved.content,
        saved.updatedAt,
        { skillId },
      );
    onChanged();
    return saved;
  };
  const files = useSkillFileDrafts(async (file, { reportFailure: report }) => {
    const saved = await Result.tryPromise(async () => writeFile(file));
    if (saved.isErr() && report) {
      reportUnsaved(saved.error.cause, file.path);
    }
    return saved.isOk();
  });

  const replaceResource = useResourceMutation({
    resource: {
      mutation: "updateSkillResource",
      scope: { type: "organization" },
    },
    mutationFn: writeFile,
    onSuccess: () => {
      stellaToast.add({ type: "success", title: t("common.saved") });
    },
    onError: (error) => reportFailure(error),
  });

  const deleteResource = useMutation({
    mutationFn: async (payload: { path: string; resourceId: string }) =>
      write(async (expectedUpdatedAt) => {
        const response = await api
          .skills({ skillId: safeSkillId })
          .resources.delete({ path: payload.path, expectedUpdatedAt });
        return {
          ...unwrapApiResponse(response),
          resourceId: payload.resourceId,
          path: payload.path,
        };
      }),
    onSuccess: (result) => {
      // If the deleted file was selected, jump back to SKILL.md.
      if (
        selected?.type === "resource" &&
        selected.resourceId === result.resourceId
      ) {
        setSelected(null);
      }
      if (openPath === result.path) {
        fileNavigation?.select(undefined, { replace: true });
      }
      // Close the deleted file's inspector tab; left open, it would keep
      // saving to the now-missing path.
      const tabId = buildSkillResourceTabId({
        skillName,
        resourcePath: result.path,
      });
      const { tabs, closeTab } = useInspectorTabsStore.getState();
      if (tabs.some((tab) => tab.id === tabId)) {
        closeTab(tabId);
      }
      onChanged();
      detached(detail.refetch(), "skill-editor.refetch");
    },
    onError: (error) => reportFailure(error),
  });

  const renameResource = useMutation({
    mutationFn: async (payload: { oldPath: string; newPath: string }) =>
      write(async (expectedUpdatedAt) => {
        const response = await api
          .skills({ skillId: safeSkillId })
          .resources.rename.post({ ...payload, expectedUpdatedAt });
        return unwrapApiResponse(response);
      }),
    onSuccess: (data, variables) => {
      onChanged();
      detached(detail.refetch(), "skill-editor.refetch");
      setRenamingResourceId(null);
      setRenameValue("");
      // Follow the rename: if the renamed row was selected, refresh selection.
      if (selected?.type === "resource" && selected.resourceId === data.id) {
        setSelected({
          type: "resource",
          resourceId: data.id,
          path: data.path,
        });
      }
      if (openPath === variables.oldPath) {
        fileNavigation?.select(data.path, { replace: true });
      }
      // If the file is open in the inspector, reopen its tab under the new
      // path; the tab id and save target both derive from the path, so a
      // stale tab would keep saving to the old (now missing) path.
      const oldTabId = buildSkillResourceTabId({
        skillName,
        resourcePath: variables.oldPath,
      });
      const { tabs, closeTab } = useInspectorTabsStore.getState();
      const openTab = tabs.find((tab) => tab.id === oldTabId);
      if (openTab?.type === "skill-resource") {
        closeTab(oldTabId);
        openResourceInInspector(data);
      }
    },
    onError: (error) => reportFailure(error),
  });

  const fileNodes = skillFileNodes(resources, emptyPendingFolders, locale);
  const allFolderIds = (() => {
    const ids = new Set<string>();
    const walk = (siblings: FileTreeNode[]) => {
      for (const node of siblings) {
        if (node.kind === "folder") {
          ids.add(node.id);
          if (node.children) {
            walk(node.children);
          }
        }
      }
    };
    walk(fileNodes);
    return ids;
  })();
  const allFoldersExpanded = [...allFolderIds].every(
    (id) => !collapsedFolders.has(id),
  );
  const toggleAllFolders = () => {
    setCollapsedFolders(allFoldersExpanded ? new Set(allFolderIds) : new Set());
  };

  // Metadata commit-on-blur helpers
  const commitText = (request: SkillTextWrite) => {
    if (!detail.data) {
      return;
    }
    const current = textWrites[request.field];
    if (
      current &&
      (current.status.type === "pending" || current.status.type === "saved")
    ) {
      if (current.write.value === request.value) {
        return;
      }
    } else if (
      !(
        current?.status.type === "failed" &&
        current.status.outcome === "uncertain"
      ) &&
      detail.data[request.field] === request.value
    ) {
      return;
    }
    setTextWrites((writes) => ({
      ...writes,
      [request.field]: { write: request, status: { type: "pending" } },
    }));
    patchMetadata.mutate(request);
  };
  const commitName = () => {
    const value = name.trim();
    if (value) {
      commitText({ field: "name", raw: name, value });
    }
  };
  const commitDescription = () => {
    const value = description.trim();
    if (value) {
      commitText({ field: "description", raw: description, value });
    }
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

  const COMMAND_PATTERN_LOCAL = /^[a-z0-9][a-z0-9_-]{0,48}$/u;

  const commitCommand = () => {
    if (!detail.data) {
      return;
    }
    const trimmed = command.trim().toLowerCase().replaceAll(/\s/gu, "");
    const next = trimmed.length === 0 ? null : trimmed;
    if (next !== null && !COMMAND_PATTERN_LOCAL.test(next)) {
      setCommandError(t("knowledge.skills.errors.commandInvalid"));
      return;
    }
    setCommandError(null);
    commitText({ field: "command", raw: command, value: next });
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
        !SKILL_RESOURCE_PATH_PATTERN.test(reserved.path)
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
    if (!SKILL_RESOURCE_PATH_PATTERN.test(path)) {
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

  const onConfirmRename = (oldPath: string, newPath: string) => {
    const trimmed = newPath.trim();
    if (trimmed === oldPath) {
      setRenamingResourceId(null);
      setRenameValue("");
      return;
    }
    if (!SKILL_RESOURCE_PATH_PATTERN.test(trimmed)) {
      notifyUserProblem("expected", tSkills("invalidPath"));
      return;
    }
    if (existingPaths.has(trimmed)) {
      notifyUserProblem("expected", tSkills("fileExists"));
      return;
    }
    renameResource.mutate({ oldPath, newPath: trimmed });
  };

  const review = useSkillBodyReview({
    onRestoreBody: restoreBody,
    onShow: (shown) => {
      setActiveTab("configure");
      if (shown === "live" && openPath !== undefined) {
        fileNavigation?.select(undefined, { replace: false });
      }
    },
    proposalNavigation,
    skillId,
  });
  const isPhone = useIsMobile();
  const controls = detail.data && (
    <SkillHeaderControls
      access={access}
      changes={changes}
      detail={detail.data}
      fullScreen={fullScreenOf(resolvedTab, fullScreen)}
      onReplaced={() => {
        setUnsaved(undefined);
        setBodyGeneration((generation) => generation + 1);
      }}
      onShow={(next) => setLookAtDraft(next === "draft")}
      reload={async () => {
        onChanged();
        const current = await detail.refetch();
        return current.isSuccess ? current.data : null;
      }}
      review={review}
      saving={[
        unsaved !== undefined,
        files.drafts.size > 0,
        patchMetadata.isPending,
        detail.isFetching,
      ].includes(true)}
      shown={state}
      write={write}
    >
      <EnableSkillButton
        onEnable={canSwitchOn ? toggleEnabled : null}
        saving={patchMetadata.isPending}
        shown={!enabled && resolvedTab !== "settings"}
      />
    </SkillHeaderControls>
  );

  return (
    <div
      className="flex min-h-0 w-full flex-1 flex-col"
      {...fullScreenPage(filled)}
    >
      {conflict && (
        <p role="alert" className="text-destructive px-6 py-2 text-sm">
          {t("errors.apiCodes.versionConflict")}{" "}
          {t("folio.editSessionReleasedUnsaved")}
        </p>
      )}
      {fileNavigation !== undefined && (
        <SkillTextGuard
          body={{ isDirty: unsaved !== undefined, settle: settleBody }}
          files={files}
          openPath={openPath}
        />
      )}
      {isPhone ? null : <ChromeHeaderActions>{controls}</ChromeHeaderActions>}
      {/* The skill's name and how its page is viewed. What it can be done with
          stands in the breadcrumb's row, or on a phone in a row of its own. */}
      <div
        className={cn("border-b px-6 py-4 max-md:py-2", filled && "md:hidden")}
        data-slot="skill-editor-identity"
      >
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-2">
          <div
            className={cn("flex items-center gap-2", filled && "max-md:hidden")}
          >
            <div className="text-foreground flex min-w-0 flex-1 text-xl font-semibold tracking-tight max-md:text-base">
              <Input
                aria-label={t("common.name")}
                className="-ms-1.5 max-w-2xl"
                dir={contentDir(name)}
                onBlur={commitName}
                onChange={(event) => setName(event.currentTarget.value)}
                placeholder={t("common.name")}
                readOnly={!canEditContent}
                value={name}
                inline
              />
            </div>
            {detail.data && (
              <SkillPageView
                canViewMonitor={canViewMonitor}
                labels={tabLabels}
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
                onSelect={setActiveTab}
                tab={resolvedTab}
              />
            )}
          </div>
          {isPhone && (
            <div className="flex items-center justify-end">{controls}</div>
          )}
        </div>
      </div>

      {resolvedTab === "monitor" && <SkillMonitorPanel skillId={skillId} />}
      {resolvedTab === "settings" && detail.data && (
        <SkillSettingsPanel
          boundClientId={detail.data.boundClientId}
          boundWorkspaceId={detail.data.boundWorkspaceId}
          canEditContent={canEditContent}
          command={command}
          commandError={commandError}
          enabled={enabled}
          invocation={invocation}
          onChangeCommand={(next) => {
            setCommandError(null);
            setCommand(next);
          }}
          onChangeInvocation={changeInvocation}
          onCommitCommand={commitCommand}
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
          {...pageDockedComposer(filled)}
        >
          <div
            className={cn(
              "mx-auto flex w-full flex-col",
              filled ? "min-h-full max-w-5xl" : "max-w-4xl gap-5 px-6 py-5",
            )}
          >
            <SkillInstructionsCard
              filled={filled}
              bodyContent={bodyContent}
              description={
                <div className="text-muted-foreground flex border-b px-6 py-3 text-sm leading-relaxed">
                  <Textarea
                    aria-label={t("common.description")}
                    className="-ms-1.5"
                    dir={contentDir(description)}
                    onBlur={commitDescription}
                    onChange={(event) =>
                      setDescription(event.currentTarget.value)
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
              generation={bodyGeneration}
              isLoading={detail.isPending}
              openFile={openSkillFile({
                canEdit: canEditContent,
                files,
                path: openPath,
                resources,
              })}
              review={review}
              state={state}
              onAdoptBody={adoptBody}
              onPersistBody={persistBody}
              skillId={skillId}
            />

            {/* Context — supporting files in a clean card; + Add lives in the header. */}
            <div className="overflow-hidden rounded-xl border" hidden={filled}>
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
                <div className="flex items-center gap-1.5 border-b px-3 py-2">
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
                  {allFolderIds.size > 0 && (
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
                </div>
                <div className="p-2">
                  {detail.data &&
                    (fileNodes.length === 0 ? (
                      <p className="text-muted-foreground px-2 py-3 text-xs">
                        {tSkills("contextEmpty")}
                      </p>
                    ) : (
                      <SkillFileTree
                        access={access}
                        collapsedFolders={collapsedFolders}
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
                          move: onConfirmRename,
                          replacing: replaceResource.isPending,
                        }}
                        onCancelFolderRename={onCancelFolderRename}
                        onCancelRename={() => {
                          setRenamingResourceId(null);
                          setRenameValue("");
                        }}
                        onCreateFile={onCreateFile}
                        onCreateFolder={createPendingFolder}
                        onDeleteFile={(entry) =>
                          deleteResource.mutate({
                            path: entry.path,
                            resourceId: entry.id,
                          })
                        }
                        onRemovePendingFolder={onRemovePendingFolder}
                        onSelect={selectFile}
                        onStartFolderRename={(path) => {
                          setRenamingResourceId(null);
                          setRenamingFolderPath(path);
                          setRenameValue(path.split("/").at(-1) ?? path);
                        }}
                        onStartRename={(entry) => {
                          setRenamingFolderPath(null);
                          setRenamingResourceId(entry.id);
                          setRenameValue(entry.path);
                        }}
                        onSubmitFolderRename={onConfirmFolderRename}
                        onSubmitRename={onConfirmRename}
                        onToggleCollapsed={toggleCollapsed}
                        pendingFolders={emptyPendingFolders}
                        renamePending={renameResource.isPending}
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

type SkillPageViewProps = {
  canViewMonitor: boolean;
  labels: Record<SkillEditorTab, string>;
  onPreview: () => void;
  onSelect: (tab: SkillEditorTab) => void;
  tab: SkillEditorTab;
};

/** Which side of the skill the page shows, and a chat to try the skill in. */
const SkillPageView = ({
  canViewMonitor,
  labels,
  onPreview,
  onSelect,
  tab,
}: SkillPageViewProps) => {
  const t = useTranslations();
  return (
    <>
      <Select
        onValueChange={(value) => {
          if (isSkillEditorTab(value)) {
            onSelect(value);
          }
        }}
        value={tab}
      >
        <SelectTrigger
          aria-label={t("organization.aiConfig.configure")}
          className="h-8 w-fit min-w-28 shrink-0 sm:h-7"
        >
          <SelectValue>{labels[tab]}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="configure">{labels.configure}</SelectItem>
          {canViewMonitor && (
            <SelectItem value="monitor">{labels.monitor}</SelectItem>
          )}
          <SelectItem value="settings">{labels.settings}</SelectItem>
        </SelectPopup>
      </Select>
      <Button
        aria-label={t("common.preview")}
        onClick={onPreview}
        size="sm"
        variant="outline"
      >
        <PlayIcon className="size-3.5" />
        <span className="max-md:hidden">{t("common.preview")}</span>
      </Button>
    </>
  );
};

type SkillInstructionsCardProps = {
  bodyContent: string;
  description: ReactNode;
  error: Error | null;
  /** The card is the page: no frame, no title, the box at the page's end. */
  filled: boolean;
  /** Counts the times the text was replaced underneath the editor. */
  generation: number;
  hasData: boolean;
  isLoading: boolean;
  onAdoptBody: (editorMarkdown: string) => void;
  onPersistBody: (editorMarkdown: string) => void;
  /** Another of the skill's files, in place of the instructions. */
  openFile:
    | (Pick<
        Parameters<typeof SkillFileWorkspace>[0],
        "draft" | "editable" | "onEdit"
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
  error,
  filled,
  generation,
  hasData,
  isLoading,
  onAdoptBody,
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
          frontmatterLength={splitFrontmatter(bodyContent).frontmatter.length}
          key={`${skillId}:${state}:${String(generation)}`}
          liveMarkdown={toEditorMarkdown(bodyContent)}
          onAdoptBody={onAdoptBody}
          onPersistBody={onPersistBody}
          review={review}
          skillId={skillId}
          state={state}
        />
      );
    }
    if (openFile.file === undefined) {
      return (
        <p className="text-muted-foreground px-6 py-4 text-sm">
          {t("knowledge.agentSkills.fileSwitcher.missing")}
        </p>
      );
    }
    return (
      <SkillFileWorkspace
        draft={openFile.draft}
        editable={openFile.editable}
        file={openFile.file}
        key={`${openFile.path}:${state}:${String(generation)}`}
        onEdit={openFile.onEdit}
        skillId={skillId}
        state={state}
      />
    );
  };
  return (
    <div
      className={cn(filled && "flex flex-1 flex-col")}
      data-slot="skill-editor-instructions"
    >
      {isLoading && <SkillFilesPending />}
      {error && (
        <p className="text-destructive text-sm">
          {userErrorFromThrown(error, t("common.unexpectedError"))}
        </p>
      )}
      {hasData && (
        <div
          className={cn(
            filled
              ? "flex flex-1 flex-col"
              : "overflow-hidden rounded-xl border",
          )}
        >
          {/* Tells the text from the files below it. */}
          <p
            className="text-foreground border-b px-3 py-2 text-sm font-medium"
            hidden={filled}
          >
            {openFile === undefined
              ? t("flows.steps.instructions")
              : openFile.path}
          </p>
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
  collapsedFolders: Set<string>;
  createPending: boolean;
  deletePending: boolean;
  nodes: FileTreeNode[];
  onCancelFolderRename: () => void;
  onCancelRename: () => void;
  onCreateFile: (path: string, content: string) => boolean;
  onCreateFolder: (parentPath: string | null) => void;
  onDeleteFile: (entry: TreeEntry) => void;
  onRemovePendingFolder: (folderPath: string) => void;
  onSelect: (next: NonNullable<SelectedFile>) => void;
  onStartFolderRename: (folderPath: string) => void;
  onStartRename: (entry: TreeEntry) => void;
  onSubmitFolderRename: (folderPath: string, nextName: string) => void;
  onSubmitRename: (oldPath: string, newPath: string) => void;
  onToggleCollapsed: (path: string) => void;
  pendingFolders: string[];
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

function SkillFileTree({
  operations,
  access,
  collapsedFolders,
  createPending,
  deletePending,
  nodes,
  onCancelFolderRename,
  onCancelRename,
  onCreateFile,
  onCreateFolder,
  onDeleteFile,
  onRemovePendingFolder,
  onSelect,
  onStartFolderRename,
  onStartRename,
  onSubmitFolderRename,
  onSubmitRename,
  onToggleCollapsed,
  pendingFolders,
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
  // Folders default to expanded; `collapsedFolders` tracks the ones the user
  // closed. Translate that to the expanded-set the shared FileTree expects.
  const expandedIds = (() => {
    const ids = new Set<string>();
    const walk = (siblings: FileTreeNode[]) => {
      for (const node of siblings) {
        if (node.kind !== "folder") {
          continue;
        }
        if (!collapsedFolders.has(node.id)) {
          ids.add(node.id);
        }
        if (node.children) {
          walk(node.children);
        }
      }
    };
    walk(nodes);
    return ids;
  })();
  const selectedId = selected?.resourceId ?? null;

  return (
    <FileTree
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
            editable={access === "content"}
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
          const menu = containsSkillFile(node) ? <EntityActionsButton /> : null;
          if (access !== "content") {
            return menu;
          }
          const isPending = pendingFolders.includes(node.id);
          return (
            <>
              {menu}
              <FolderCreateActions
                createPending={createPending}
                folderPath={node.id}
                onCreateFile={onCreateFile}
                onCreateFolder={onCreateFolder}
              />
              {isPending && (
                <PendingFolderActions
                  folderPath={node.id}
                  onRemove={onRemovePendingFolder}
                  onStartRename={onStartFolderRename}
                />
              )}
            </>
          );
        }
        const resource = resourceById.get(node.id);
        if (!resource || node.id === renamingResourceId) {
          return null;
        }
        return (
          <>
            <EntityActionsButton />
            {access === "content" && (
              <FileRowActions
                deletePending={deletePending}
                entry={{
                  id: resource.id,
                  path: resource.path,
                  fileName: node.name,
                }}
                onDeleteFile={onDeleteFile}
                onStartRename={onStartRename}
                renamePending={renamePending}
              />
            )}
          </>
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
          <TruncatedText className="whitespace-pre">{node.name}</TruncatedText>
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
              onCommit={() => onSubmitFolderRename(node.id, renameValue)}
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
              onCommit={() => onSubmitRename(resource.path, renameValue)}
              value={renameValue}
            />
          );
        }
        return null;
      }}
      selectedId={selectedId}
    />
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

type PendingFolderActionsProps = {
  folderPath: string;
  onRemove: (folderPath: string) => void;
  onStartRename: (folderPath: string) => void;
};

// Rename + remove affordances for a not-yet-persisted folder. Removal needs
// no confirmation: the folder is empty by definition.
function PendingFolderActions({
  folderPath,
  onRemove,
  onStartRename,
}: PendingFolderActionsProps) {
  const tSkills = useTranslations("knowledge.agentSkills");
  return (
    <>
      <Button
        aria-label={tSkills("renameFile")}
        onClick={() => onStartRename(folderPath)}
        size="icon-sm"
        variant="ghost"
      >
        <PencilIcon className="size-3.5" />
      </Button>
      <Button
        aria-label={tSkills("deleteFile")}
        onClick={() => onRemove(folderPath)}
        size="icon-sm"
        variant="ghost"
      >
        <Trash2Icon className="size-3.5" />
      </Button>
    </>
  );
}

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

type FileRowActionsProps = {
  deletePending: boolean;
  entry: TreeEntry;
  onDeleteFile: (entry: TreeEntry) => void;
  onStartRename: (entry: TreeEntry) => void;
  renamePending: boolean;
};

// Rename + delete affordances for a file row.
function FileRowActions({
  deletePending,
  entry,
  onDeleteFile,
  onStartRename,
  renamePending,
}: FileRowActionsProps) {
  const tSkills = useTranslations("knowledge.agentSkills");
  const t = useTranslations();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  return (
    <>
      <Button
        aria-label={tSkills("renameFile")}
        disabled={renamePending}
        disabledReason={t("common.saving")}
        onClick={() => onStartRename(entry)}
        size="icon-sm"
        variant="ghost"
      >
        <PencilIcon className="size-3.5" />
      </Button>
      <Popover onOpenChange={setConfirmingDelete} open={confirmingDelete}>
        <PopoverTrigger
          render={
            <Button
              aria-label={tSkills("deleteFile")}
              disabled={deletePending}
              disabledReason={t("common.deleting")}
              size="icon-sm"
              variant="ghost"
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          }
        />
        <PopoverContent
          className="flex w-56 flex-col gap-2 text-sm"
          padding="sm"
        >
          <span>{tSkills("deleteFileConfirm")}</span>
          <div className="flex justify-end gap-2">
            <Button
              onClick={() => setConfirmingDelete(false)}
              size="sm"
              variant="ghost"
            >
              {t("common.cancel")}
            </Button>
            <Button
              disabled={deletePending}
              disabledReason={t("common.deleting")}
              onClick={() => {
                setConfirmingDelete(false);
                onDeleteFile(entry);
              }}
              size="sm"
              variant="destructive"
            >
              {tSkills("deleteFile")}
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

const toastError = (error: unknown, fallback: string) => {
  notifyUserError(error, fallback, {
    description: userErrorFromThrown(error, fallback),
  });
};

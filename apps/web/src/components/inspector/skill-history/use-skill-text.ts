import { useState, useSyncExternalStore } from "react";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import {
  MARKDOWN_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { SKILL_FILE_NAME } from "@stll/skills/format";
import { Temporal } from "@stll/time";

import {
  BUILT_IN_SKILL_ORIGIN,
  INSPECTOR_FOCUS_INTENT,
} from "@/components/inspector/inspector-store-types";
import type { SkillResourceTab } from "@/components/inspector/inspector-tabs-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { holdUnsavedWork } from "@/hooks/use-unsaved-work";
import { getTranslator } from "@/i18n/translator";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { isMarkdownFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { knowledgeKeys, skillDetailOptions } from "@/lib/knowledge/queries";
import { catalogueKeys } from "@/lib/knowledge/queries/catalogue";
import { readUnlessOffline } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";

import { withMovedFiles } from "./skill-moved-files.logic";
import {
  createSkillTextOwner,
  type SkillCopyWrite,
  type SkillFileText,
  type SkillTextOwner,
} from "./skill-text-owner";

type SkillOfUser = { organizationId: string; skillId: string; userId: string };

const isVersionConflict = (error: unknown) =>
  APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE;

const sendFile =
  (skillId: string) =>
  async ({ content, path }: SkillFileText, expectedCopyVersion: string) => {
    const skill = api.skills({ skillId: toSafeId<"agentSkill">(skillId) });
    // The instructions live on the skill itself, the other files beside it.
    return path === SKILL_FILE_NAME
      ? await invokeCapability("skills.update", async (request) =>
          unwrapApiResponse(
            await skill.patch({ body: content, expectedCopyVersion }, request),
          ),
        )
      : await invokeCapability("skills.resources.update", async (request) =>
          unwrapApiResponse(
            await skill.resources.patch(
              { content, expectedCopyVersion, path },
              request,
            ),
          ),
        );
  };

/** The path the skill knows a tab's file by. */
export const skillTabPath = ({
  resourcePath,
  target,
}: Pick<SkillResourceTab, "resourcePath" | "target">) =>
  target === "body" ? SKILL_FILE_NAME : resourcePath;

/** Opens the file of a tab again at the path a move gave it. */
const reopenTab = (
  tab: SkillResourceTab,
  {
    copyVersion,
    content,
    path,
  }: SkillFileText & Pick<SkillResourceTab, "copyVersion">,
) => {
  const { activeId, closeTab, openSkillResourceTab } =
    useInspectorTabsStore.getState();
  if (tab.origin === BUILT_IN_SKILL_ORIGIN) {
    return;
  }
  const { origin, skillDisplayName, skillId, skillName, state, target } = tab;
  closeTab(tab.id);
  openSkillResourceTab({
    content,
    copyVersion,
    focus:
      activeId === tab.id
        ? INSPECTOR_FOCUS_INTENT.claim
        : INSPECTOR_FOCUS_INTENT.ifIdle,
    label: path.split("/").at(-1) ?? path,
    mimeType: isMarkdownFile({ fileName: path })
      ? MARKDOWN_MIME_TYPE
      : PLAIN_TEXT_MIME_TYPE,
    origin,
    resourcePath: path,
    skillDisplayName,
    skillId,
    skillName,
    state,
    target,
  });
};

/**
 * Open files of the skill learn the copy they are part of now, the path a move
 * gave them and the links it changed in them.
 */
const advanceTabs = (
  skillId: string,
  {
    copyVersion,
    expectedCopyVersion,
    moves,
    replaced,
    rewritten,
  }: SkillCopyWrite,
) => {
  const { tabs, updateSkillResourceTabContent } =
    useInspectorTabsStore.getState();
  const texts = new Map(rewritten.map(({ content, path }) => [path, content]));
  for (const tab of tabs) {
    if (tab.type !== "skill-resource" || tab.skillId !== skillId) {
      continue;
    }
    const before = skillTabPath(tab);
    const movedTo = moves.get(before);
    const isCurrent = tab.copyVersion === expectedCopyVersion;
    const content = isCurrent ? texts.get(movedTo ?? before) : undefined;
    if (movedTo !== undefined) {
      // An older text keeps its version, so nobody saves it over the new one.
      reopenTab(tab, {
        content: content ?? tab.content,
        copyVersion: isCurrent ? copyVersion : tab.copyVersion,
        path: movedTo,
      });
    } else if (content !== undefined) {
      updateSkillResourceTabContent(tab.id, content, copyVersion, { skillId });
    } else if (isCurrent && replaced !== "all" && !replaced.includes(before)) {
      updateSkillResourceTabContent(tab.id, tab.content, copyVersion);
    }
  }
};

/** A file whose stored text is known here, found in a fresh read. */
const syncFoundFile = (
  skillId: string,
  { content, path }: SkillFileText,
  copyVersion: string,
) => {
  const { tabs, updateSkillResourceTabContent } =
    useInspectorTabsStore.getState();
  for (const tab of tabs) {
    if (
      tab.type === "skill-resource" &&
      tab.skillId === skillId &&
      skillTabPath(tab) === path
    ) {
      updateSkillResourceTabContent(tab.id, content, copyVersion);
    }
  }
};

type StoreInTabsOptions = {
  copyVersion: string;
  file: SkillFileText;
  owner: SkillTextOwner;
  skillId: string;
};

/** Text saved here reaches the file's tab, unless the tab holds newer text. */
const storeInTabs = ({
  copyVersion,
  file: { content, path },
  owner,
  skillId,
}: StoreInTabsOptions) => {
  const { tabs, updateSkillResourceTabContent } =
    useInspectorTabsStore.getState();
  for (const tab of tabs) {
    if (
      tab.type === "skill-resource" &&
      tab.skillId === skillId &&
      skillTabPath(tab) === path &&
      (tab.copyVersion === undefined ||
        owner.latest(tab.copyVersion, path) === copyVersion)
    ) {
      updateSkillResourceTabContent(tab.id, content, copyVersion);
    }
  }
};

const createOwner = (
  queryClient: QueryClient,
  { organizationId, skillId, userId }: SkillOfUser,
): SkillTextOwner => {
  const options = skillDetailOptions(organizationId, userId, skillId);
  const { queryKey } = options;
  const refreshLists = () => {
    for (const changed of [
      knowledgeKeys.skills.all(organizationId),
      catalogueKeys.all(organizationId),
    ]) {
      detached(
        queryClient.invalidateQueries({ queryKey: changed }),
        "skill-text.refresh",
      );
    }
  };
  let releaseGuard: (() => void) | null = null;
  const owner: SkillTextOwner = createSkillTextOwner({
    isConflict: isVersionConflict,
    onFailed: (path, error) => {
      const name = path.split("/").at(-1) ?? path;
      // An open editor says that somebody else changed the skill, for as long
      // as its text waits.
      if (
        isVersionConflict(error) &&
        owner.failedSaves.show({ kind: "file", name, reason: null })
      ) {
        return;
      }
      const message = getTranslator()(
        "knowledge.agentSkills.fileSwitcher.notSaved",
        { name },
      );
      notifyUserError(error, message, {
        showInPlace: (reason) =>
          owner.failedSaves.show({
            kind: "file",
            name,
            reason: reason === message ? null : reason,
          }),
      });
    },
    onFound: (file, copyVersion) => {
      syncFoundFile(skillId, file, copyVersion);
      refreshLists();
    },
    onSaved: ({ content, path }, { copyVersion, expectedCopyVersion }) => {
      storeInTabs({ copyVersion, file: { content, path }, owner, skillId });
      // A read sent before this write would bring the old text back.
      detached(
        queryClient.cancelQueries({ exact: true, queryKey }),
        "skill-text.cancel-read",
      );
      queryClient.setQueryData(queryKey, (skill) => {
        if (
          skill === undefined ||
          owner.latest(skill.copyVersion, path) !== copyVersion
        ) {
          return skill;
        }
        // Its other parts may be older than the copy before this write; then it
        // keeps the name of the copy it was read from.
        const copy =
          skill.copyVersion === expectedCopyVersion
            ? { ...skill, copyVersion }
            : skill;
        return path === SKILL_FILE_NAME
          ? { ...copy, body: content }
          : {
              ...copy,
              resources: copy.resources.map((file) =>
                file.path === path ? { ...file, content } : file,
              ),
            };
      });
      refreshLists();
    },
    onUnsaved: (anyUnsaved) => {
      releaseGuard?.();
      releaseGuard = anyUnsaved ? holdUnsavedWork("skill-editor") : null;
    },
    onWritten: (write) => {
      advanceTabs(skillId, write);
      if (write.moves.size === 0) {
        return;
      }
      // A read sent before the move would bring the old paths back.
      detached(
        queryClient.cancelQueries({ exact: true, queryKey }),
        "skill-text.cancel-read",
      );
      queryClient.setQueryData(
        queryKey,
        (skill) =>
          skill &&
          withMovedFiles(skill, {
            editorId: userId,
            movedAt: Temporal.Now.instant().toString(),
            write,
          }),
      );
    },
    readStored: async (path) => {
      // A read sent before the refusal may be older than what refused it.
      await queryClient.cancelQueries({ exact: true, queryKey });
      const read = await Result.tryPromise(
        async () =>
          await readUnlessOffline(
            async () => await queryClient.query({ ...options, staleTime: 0 }),
          ),
      );
      if (read.isErr()) {
        return null;
      }
      const { body, copyVersion, resources } = read.value;
      const content =
        path === SKILL_FILE_NAME
          ? body
          : resources.find((file) => file.path === path)?.content;
      return content === undefined ? null : { content, copyVersion };
    },
    schedule: (task, delayMs) => {
      const timer = setTimeout(task, delayMs);
      return () => clearTimeout(timer);
    },
    send: sendFile(skillId),
  });
  return owner;
};

const owners = new WeakMap<QueryClient, Map<string, SkillTextOwner>>();

/**
 * The one owner of a skill's unsaved text in this window. It outlives the
 * editors, so a save on its way is finished, and text that could not be saved
 * is there when the skill is opened again.
 */
const skillTextOwner = (
  queryClient: QueryClient,
  skill: SkillOfUser,
): SkillTextOwner => {
  const known = owners.get(queryClient) ?? new Map<string, SkillTextOwner>();
  owners.set(queryClient, known);
  const key = JSON.stringify([
    skill.organizationId,
    skill.userId,
    skill.skillId,
  ]);
  const owner = known.get(key) ?? createOwner(queryClient, skill);
  known.set(key, owner);
  return owner;
};

/** The unsaved text of a skill, and the way every write to it goes. */
export const useSkillText = (skillId: string) => {
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const owner = skillTextOwner(queryClient, {
    organizationId: activeOrganizationId,
    skillId,
    userId,
  });
  const unsaved = useSyncExternalStore(owner.subscribe, owner.getSnapshot);
  return { owner, unsaved };
};

export type SkillText = ReturnType<typeof useSkillText>;

/** Whether somebody else's change keeps typed text from being saved. */
export const hasTextConflict = ({ unsaved }: Pick<SkillText, "unsaved">) =>
  [...unsaved.values()].some(({ failure }) => failure === "conflict");

/** Names no copy: text not known to be the skill's is refused, not saved. */
const UNREAD_COPY = "unread";

type EditedFile = {
  path: string;
  /** The file as last read, with the version of the copy it was read from. */
  stored: { content: string; copyVersion: string | undefined } | undefined;
  text: SkillText;
};

/** One editor of one file: what it shows, and where its typing goes. */
export const useSkillFileText = ({ path, stored, text }: EditedFile) => {
  const [writer] = useState(() => Symbol("skill-file-editor"));
  const unsaved = text.unsaved.get(path);
  const content = unsaved?.content ?? stored?.content ?? "";
  // The Markdown editor reads its text once per mount, so text that was not
  // typed into this one needs a fresh instance.
  const [shown, setShown] = useState(content);
  const [generation, setGeneration] = useState(0);
  if (shown !== content) {
    setShown(content);
    if (unsaved?.writer !== writer) {
      setGeneration((value) => value + 1);
    }
  }
  const base = stored?.copyVersion ?? UNREAD_COPY;
  const put = (next: string, typedBy: symbol | null) =>
    text.owner.edit(path, next, {
      base,
      read: stored?.content ?? null,
      writer: typedBy,
    });
  return {
    content,
    /** Changes when the editor has to start from the text anew. */
    editorKey: String(generation),
    edit: (next: string) => put(next, writer),
    /** Text from elsewhere, such as an earlier version. */
    replace: (next: string) => put(next, null),
  };
};

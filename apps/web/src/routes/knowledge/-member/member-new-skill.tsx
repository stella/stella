import { useState } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { SkillBuildMode } from "@stll/api-contract/skill-build";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { SkillIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { useChatEditorManager } from "@/components/chat-editor-provider";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import type { InspectorFocusIntent } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { skillStateLabel } from "@/components/skill-publishing/skill-publish.logic";
import { useBuildInterview } from "@/features/chat/build-interview";
import { startChatThread } from "@/features/chat/chat-started-here";
import { SKILL_BUILDER_SKILL_NAME } from "@/features/chat/thread-active-skill-store";
import { useThreadSavedSkillStore } from "@/features/chat/thread-saved-skill-store";
import { memberKnowledgeActions } from "@/features/knowledge/member/member-knowledge";
import { authClient } from "@/lib/auth-client";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { type ChatThreadId, toChatThreadId } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import {
  type SkillBuildRead,
  threadSkillBuildOptions,
} from "@/lib/knowledge/skill-build-queries";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import { type QueryView, queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { BlueprintGallerySheet } from "@/routes/knowledge/-components/blueprint-gallery-sheet";
import {
  previousBuildChat,
  rememberBuildChat,
} from "@/routes/knowledge/-member/build-chat-drafts";
import {
  followedBuildThread,
  linkedThreadState,
  resolveBuildThread,
  threadToAddress,
} from "@/routes/knowledge/-member/member-new-skill.logic";
import { SkillBuildPending } from "@/routes/knowledge/-member/new-skill.pending";
import { BuildQuestions } from "@/routes/knowledge/-member/skill-build/build-questions";
import { LinkedChatLoadFailed } from "@/routes/knowledge/-member/skill-build/linked-chat-load-failed";
import { OwnFilesSkill } from "@/routes/knowledge/-member/skill-build/own-files-skill";
import {
  type CreatedOwnSkill,
  EMPTY_OWN_FILES_FORM,
  type OwnFilesCheck,
  type OwnFilesPrefill,
} from "@/routes/knowledge/-member/skill-build/own-files.logic";
import { StellaSkillBuild } from "@/routes/knowledge/-member/skill-build/stella-skill-build";
import { ToolEntryNotFound } from "@/routes/knowledge/-tool-entry-not-found";

const newSkillRoute = getRouteApi("/knowledge/tools_/skills/new");

type MemberNewSkillProps = {
  organizationId: string;
  /** The chat that builds the skill; absent until the page names one. */
  thread: string | undefined;
};

/**
 * A skill being made: with the chat beside the page, which the page follows
 * from the first answer to the last check, or from files the author has.
 */
export const MemberNewSkill = (props: MemberNewSkillProps) => {
  const { data: role } = useSuspenseQuery(roleOptions);
  const canCreateSkills = authClient.organization.checkRolePermission({
    permissions: { agentSkill: ["create"] },
    role,
  });
  if (!canCreateSkills) {
    return <ToolEntryNotFound />;
  }
  return (
    <BuildThread
      {...props}
      canManageTeam={hasOrganizationManagementAccess(role)}
    />
  );
};

type BuildPageProps = { canManageTeam: boolean; organizationId: string };
type BuildThreadProps = BuildPageProps & Pick<MemberNewSkillProps, "thread">;

/** Settles which chat the page builds in before anything is opened. */
const BuildThread = ({ thread, ...props }: BuildThreadProps) => {
  const { id: userId } = useAuthenticatedUser();
  const [freshThread] = useState(startChatThread);
  const [buildThread] = useState(() =>
    resolveBuildThread({
      freshThread,
      requestedThread: thread,
      previous: previousBuildChat(
        { organizationId: props.organizationId, userId },
        thread,
      ),
      tabs: useInspectorTabsStore.getState().tabs,
    }),
  );
  switch (buildThread.type) {
    case "unnamed":
      return (
        <NameBuildThread
          threadId={toChatThreadId(buildThread.threadId)}
          verifyOnReturn={buildThread.verifyOnReturn}
        />
      );
    case "open":
      return (
        <NewSkill {...props} threadId={toChatThreadId(buildThread.threadId)} />
      );
    case "linked":
      return (
        <LinkedBuildThread
          {...props}
          freshThread={freshThread}
          linkedThread={toChatThreadId(buildThread.threadId)}
        />
      );
    default:
      buildThread satisfies never;
      return panic("Unknown build thread");
  }
};

/**
 * Reopens the chat an address names once the server says it is the author's
 * and builds a skill. Any other conversation keeps the skill it runs with.
 */
const LinkedBuildThread = ({
  freshThread,
  linkedThread,
  ...props
}: BuildPageProps & {
  freshThread: ChatThreadId;
  linkedThread: ChatThreadId;
}) => {
  const { id: userId } = useAuthenticatedUser();
  const query = useQuery({
    ...threadSkillBuildOptions(props.organizationId, userId, linkedThread),
    // An answer from before the chat's first message would still say missing.
    staleTime: 0,
  });
  const view = queryView(query);
  useQueryViewError(view, "MemberNewSkill:linked-chat");
  if (view.type === "pending" || view.type === "empty") {
    return <SkillBuildPending />;
  }
  const state =
    view.type === "error"
      ? "failed"
      : linkedThreadState({
          chat: view.items.chat,
          hasFailed: view.refetchError !== undefined,
          isFetchedThisVisit: query.isFetchedAfterMount,
          isFetching: query.isFetching,
        });
  switch (state) {
    case "pending":
      return <SkillBuildPending />;
    case "failed":
      return (
        <LinkedChatLoadFailed
          onRetry={() => detached(view.retry(), "new-skill.retry-chat")}
        />
      );
    case "open":
      return <NewSkill {...props} threadId={linkedThread} />;
    case "unavailable":
      return <UnavailableThread threadId={freshThread} />;
    default:
      state satisfies never;
      return panic("Unknown linked chat state");
  }
};

/** A new chat in place of one the author cannot build in. */
const UnavailableThread = ({ threadId }: { threadId: ChatThreadId }) => {
  const tNew = useTranslations("knowledge.agentSkills.create");
  useMountEffect(() => {
    notifyUserProblem("expected", tNew("linkedChatUnavailable"));
  });
  return <NameBuildThread threadId={threadId} />;
};

/** The author's words for the chat, by the check they turned on. */
const CHECK_PROMPT_KEY = {
  citations: "checkCitationsPrompt",
  research: "researchLawPrompt",
} as const satisfies Record<OwnFilesCheck, string>;

const openBuildChat = (
  id: ChatThreadId,
  focus: InspectorFocusIntent = INSPECTOR_FOCUS_INTENT.claim,
) => {
  useInspectorTabsStore.getState().openChat({
    id,
    ownerRouteId: newSkillRoute.id,
    activeSkill: { skillName: SKILL_BUILDER_SKILL_NAME },
    focus,
  });
};

/**
 * Opens a chat and names it in the address. The page itself starts there: it
 * begins over for each chat the address names, so reading the build any
 * earlier would read it twice.
 */
const NameBuildThread = ({
  threadId,
  verifyOnReturn,
}: {
  threadId: ChatThreadId;
  verifyOnReturn?: true | undefined;
}) => {
  const navigate = newSkillRoute.useNavigate();
  useMountEffect(() => {
    // A draft in a saved conversation goes through LinkedBuildThread first.
    if (!verifyOnReturn) {
      openBuildChat(threadId);
    }
    detached(
      navigate({ replace: true, search: { thread: threadId } }),
      "new-skill.name-thread",
    );
  });
  return <SkillBuildPending />;
};

const ownFilesPrefill = (
  view: QueryView<SkillBuildRead, unknown>,
): OwnFilesPrefill => {
  switch (view.type) {
    case "pending":
    case "empty":
      return { type: "pending" };
    case "error":
      return {
        type: "error",
        onRetry: () => detached(view.retry(), "new-skill.retry-prefill"),
      };
    case "items": {
      const fields = view.items.build ?? view.items.defaults;
      return {
        type: "ready",
        country: fields?.country ?? null,
        language: fields?.language ?? null,
      };
    }
    default:
      view satisfies never;
      return panic("Unhandled query view");
  }
};

const NewSkill = ({
  canManageTeam,
  organizationId,
  threadId,
}: BuildPageProps & {
  /** The chat the address names. */
  threadId: ChatThreadId;
}) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const { id: userId } = useAuthenticatedUser();
  const navigate = newSkillRoute.useNavigate();
  const toolsActions = memberKnowledgeActions.useToolsActions(organizationId);
  const { appendParagraphToThread } = useChatEditorManager();
  const [mode, setMode] = useState<SkillBuildMode>("stella");
  const [ownFiles, setOwnFiles] = useState(EMPTY_OWN_FILES_FORM);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const buildThread = useInspectorTabsStore(({ activeId, tabs }) =>
    followedBuildThread({ activeId, tabs, threadId }),
  );
  // The tabs read the same build, and show its error with a retry.
  const recorded = queryView(
    useQuery(threadSkillBuildOptions(organizationId, userId, threadId)),
  );
  const savedInChat = useThreadSavedSkillStore(
    (state) => state.savedSkillIds[threadId],
  );
  const recordedSkill =
    recorded.type === "items" ? recorded.items.build?.skillId : null;
  const skillId = recordedSkill ?? savedInChat;

  const started =
    useInspectorTabsStore(({ tabs }) =>
      tabs.some(
        (tab) => tab.type === "chat" && tab.id === threadId && tab.started,
      ),
    ) ||
    (recorded.type === "items" && recorded.items.chat === "build");
  useExternalSyncEffect(() => {
    rememberBuildChat({ organizationId, userId, threadId, started });
  }, [organizationId, userId, threadId, started]);

  // A reload mounts the page too, so mounting it never asks for the caret.
  useMountEffect(() => {
    openBuildChat(threadId, INSPECTOR_FOCUS_INTENT.reveal);
  });

  // The author's own files are not in the address: naming another chat starts
  // the page over, so it waits until they are done with them.
  useExternalSyncEffect(() => {
    if (mode === "own_files") {
      return;
    }
    // Read now: on the first run the chat was opened after this render.
    const { activeId, tabs } = useInspectorTabsStore.getState();
    const next = threadToAddress({ activeId, tabs, threadId });
    if (next !== undefined) {
      detached(
        navigate({ replace: true, search: { thread: next } }),
        "new-skill.name-thread",
      );
    }
  }, [buildThread, mode, navigate, threadId]);

  const { interview, close } = useBuildInterview(
    { organizationId, userId, threadId },
    mode === "stella" && skillId === undefined && !templatesOpen,
  );
  const showSkill = (id: string) =>
    detached(
      navigate({
        to: "/knowledge/tools/skills/$skillId",
        params: { skillId: id },
        search: {},
      }),
      "new-skill.open-skill",
    );
  const openSkill = (id: string) => {
    toolsActions.invalidateSkillsAndCatalogue();
    showSkill(id);
  };

  const showOwnSkill = (
    skill: CreatedOwnSkill,
    run: { checks: readonly OwnFilesCheck[]; thread: ChatThreadId } | null,
  ) => {
    if (run === null) {
      showSkill(skill.id);
      return;
    }
    openBuildChat(run.thread);
    for (const check of run.checks) {
      appendParagraphToThread(
        { scope: "global", threadId: run.thread },
        tNew(CHECK_PROMPT_KEY[check], { name: skill.name }),
      );
    }
    detached(
      navigate({ search: { thread: run.thread } }),
      "new-skill.check-own-files",
    );
  };

  if (mode === "own_files") {
    return (
      <OwnFilesSkill
        createCheckThread={startChatThread}
        form={ownFiles}
        onCreated={showOwnSkill}
        onFormChange={setOwnFiles}
        onLetStellaBuild={() => {
          setMode("stella");
          openBuildChat(
            buildThread === undefined ? threadId : toChatThreadId(buildThread),
          );
        }}
        organizationId={organizationId}
        prefill={ownFilesPrefill(recorded)}
        userId={userId}
      />
    );
  }

  return (
    <>
      {interview && (
        <BuildQuestions
          interview={interview}
          threadId={threadId}
          step={
            recorded.type === "items" &&
            recorded.items.build?.country &&
            recorded.items.build.language
              ? 1
              : 0
          }
          close={(picks) => {
            close(picks);
            openBuildChat(threadId, INSPECTOR_FOCUS_INTENT.reveal);
          }}
        />
      )}
      <div className={cn(interview ? "hidden" : "contents")}>
        <div className="border-b px-6 py-4">
          <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-4">
            <Heading className="flex-1" level={1} variant="title">
              {t("knowledge.agentSkills.newSkill")}
            </Heading>
            <p className="text-muted-foreground text-sm">
              {skillId === undefined ? (
                tNew("privateDraft")
              ) : (
                <SavedState
                  organizationId={organizationId}
                  skillId={skillId}
                  userId={userId}
                />
              )}
            </p>
            {buildThread === undefined && (
              <Button
                onClick={() => openBuildChat(threadId)}
                size="sm"
                variant="outline"
              >
                <SkillIcon className="size-3.5" />
                {t("knowledge.agentSkills.builtIn.skillBuilder.name")}
              </Button>
            )}
          </div>
        </div>
        <StellaSkillBuild
          onOpenSkill={openSkill}
          onUseOwnFiles={() => {
            useInspectorTabsStore.getState().setMinimized(true);
            setMode("own_files");
          }}
          onUseTemplate={() => setTemplatesOpen(true)}
          organizationId={organizationId}
          skillId={skillId}
          threadId={threadId}
          userId={userId}
        />
      </div>
      <BlueprintGallerySheet
        canManageTeam={canManageTeam}
        onCreated={({ id }) => openSkill(id)}
        onOpenChange={setTemplatesOpen}
        open={templatesOpen}
      />
    </>
  );
};

type SavedStateProps = {
  organizationId: string;
  skillId: string;
  userId: string;
};

/** Where the written skill stands; only its author publishes it. */
const SavedState = ({ organizationId, skillId, userId }: SavedStateProps) => {
  const t = useTranslations();
  // The Files tab reads the same skill, and shows its error with a retry.
  const skill = queryView(
    useQuery(skillDetailOptions(organizationId, userId, skillId)),
  );
  if (skill.type !== "items") {
    return null;
  }
  const { draft, publication, updatedAt } = skill.items;
  return t(skillStateLabel({ changes: draft, publication, updatedAt }).label);
};

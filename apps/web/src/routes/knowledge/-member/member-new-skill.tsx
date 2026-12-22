import { useState } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { SkillBuildMode } from "@stll/api-contract/skill-build";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { SkillIcon } from "@stll/ui/icons";

import { useChatEditorManager } from "@/components/chat-editor-provider";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { SKILL_BUILDER_SKILL_NAME } from "@/features/chat/thread-active-skill-store";
import { useThreadSavedSkillStore } from "@/features/chat/thread-saved-skill-store";
import { memberKnowledgeActions } from "@/features/knowledge/member/member-knowledge";
import { authClient } from "@/lib/auth-client";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  type ChatThreadId,
  createChatThreadId,
  toChatThreadId,
} from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { threadSkillBuildOptions } from "@/lib/knowledge/skill-build-queries";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import { queryView } from "@/lib/query-view.logic";
import { BlueprintGallerySheet } from "@/routes/knowledge/-components/blueprint-gallery-sheet";
import {
  followedBuildThread,
  resolveBuildThread,
} from "@/routes/knowledge/-member/member-new-skill.logic";
import {
  type CreatedOwnSkill,
  type OwnFilesCheck,
  OwnFilesSkill,
} from "@/routes/knowledge/-member/skill-build/own-files-skill";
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
    <NewSkill
      {...props}
      canManageTeam={hasOrganizationManagementAccess(role)}
    />
  );
};

/** The author's words for the chat, by the check they turned on. */
const CHECK_PROMPT_KEY = {
  citations: "checkCitationsPrompt",
  research: "researchLawPrompt",
} as const satisfies Record<OwnFilesCheck, string>;

const openBuildChat = (id: ChatThreadId) => {
  useInspectorTabsStore.getState().openChat({
    id,
    activeSkill: { skillName: SKILL_BUILDER_SKILL_NAME },
    focus: INSPECTOR_FOCUS_INTENT.claim,
  });
};

const NewSkill = ({
  canManageTeam,
  organizationId,
  thread,
}: MemberNewSkillProps & { canManageTeam: boolean }) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const { id: userId } = useAuthenticatedUser();
  const navigate = newSkillRoute.useNavigate();
  const toolsActions = memberKnowledgeActions.useToolsActions(organizationId);
  const { appendParagraphToThread } = useChatEditorManager();
  const [threadId] = useState(() =>
    toChatThreadId(
      resolveBuildThread({
        freshThread: createChatThreadId(),
        requestedThread: thread,
        tabs: useInspectorTabsStore.getState().tabs,
      }),
    ),
  );
  const [mode, setMode] = useState<SkillBuildMode>("stella");
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const buildThread = useInspectorTabsStore(({ activeId, tabs }) =>
    followedBuildThread({ activeId, tabs, threadId }),
  );
  // The page keeps showing its build after the chat's tab is closed.
  const shownThread = buildThread ?? threadId;
  // The tabs read the same build, and show its error with a retry.
  const recorded = queryView(
    useQuery(threadSkillBuildOptions(organizationId, userId, shownThread)),
  );
  const savedInChat = useThreadSavedSkillStore(
    (state) => state.savedSkillIds[shownThread],
  );
  const recordedSkill =
    recorded.type === "items" ? recorded.items.build?.skillId : null;
  const skillId = recordedSkill ?? savedInChat;

  useMountEffect(() => {
    openBuildChat(threadId);
    if (thread !== threadId) {
      detached(
        navigate({ replace: true, search: { thread: threadId } }),
        "new-skill.name-thread",
      );
    }
  });

  const openSkill = (id: string) => {
    toolsActions.invalidateSkillsAndCatalogue();
    detached(
      navigate({
        to: "/knowledge/tools/skills/$skillId",
        params: { skillId: id },
        search: {},
      }),
      "new-skill.open-skill",
    );
  };

  const showOwnSkill = (
    skill: CreatedOwnSkill,
    run: { checks: readonly OwnFilesCheck[]; thread: ChatThreadId } | null,
  ) => {
    if (run === null) {
      openSkill(skill.id);
      return;
    }
    toolsActions.invalidateSkillsAndCatalogue();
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
        createCheckThread={createChatThreadId}
        onCreated={showOwnSkill}
        onLetStellaBuild={() => {
          setMode("stella");
          openBuildChat(threadId);
        }}
        organizationId={organizationId}
        userId={userId}
      />
    );
  }

  return (
    <>
      <div className="border-b px-6 py-4">
        <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-4">
          <h1 className="text-foreground flex-1 text-xl font-semibold tracking-tight">
            {t("knowledge.agentSkills.newSkill")}
          </h1>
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
        key={shownThread}
        onOpenSkill={openSkill}
        onUseOwnFiles={() => {
          useInspectorTabsStore.getState().setMinimized(true);
          setMode("own_files");
        }}
        onUseTemplate={() => setTemplatesOpen(true)}
        organizationId={organizationId}
        skillId={skillId}
        threadId={shownThread}
        userId={userId}
      />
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

/** Whether the written skill is in use, which only its author decides. */
const SavedState = ({ organizationId, skillId, userId }: SavedStateProps) => {
  const tNew = useTranslations("knowledge.agentSkills.create");
  // The Files tab reads the same skill, and shows its error with a retry.
  const skill = queryView(
    useQuery(skillDetailOptions(organizationId, userId, skillId)),
  );
  if (skill.type !== "items") {
    return null;
  }
  return tNew(skill.items.enabled ? "writtenOn" : "writtenOff");
};

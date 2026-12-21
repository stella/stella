import { useState } from "react";

import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, Navigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { FileTextIcon, SkillIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";

import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { SKILL_BUILDER_SKILL_NAME } from "@/features/chat/thread-active-skill-store";
import { useThreadSavedSkillStore } from "@/features/chat/thread-saved-skill-store";
import { memberKnowledgeActions } from "@/features/knowledge/member/member-knowledge";
import { authClient } from "@/lib/auth-client";
import { roleOptions } from "@/lib/auth-queries";
import { createChatThreadId, toChatThreadId } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import { BlueprintGallerySheet } from "@/routes/knowledge/-components/blueprint-gallery-sheet";
import { ImportSkillDialog } from "@/routes/knowledge/-components/import-skill-dialog";
import { ToolEntryNotFound } from "@/routes/knowledge/-tool-entry-not-found";

/** The entry file every skill has. A file name, not copy. */
const SKILL_ENTRY_FILE = "SKILL.md";

const newSkillRoute = getRouteApi("/knowledge/tools_/skills/new");

type MemberNewSkillProps = {
  organizationId: string;
  /** The chat that builds the skill; absent until the page names one. */
  thread: string | undefined;
};

/**
 * A skill before its first file is saved. The chat beside the page builds it;
 * once that chat has saved, the page becomes the skill's own.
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

const NewSkill = ({
  canManageTeam,
  organizationId,
  thread,
}: MemberNewSkillProps & { canManageTeam: boolean }) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const navigate = newSkillRoute.useNavigate();
  const toolsActions = memberKnowledgeActions.useToolsActions(organizationId);
  const [freshThread] = useState(createChatThreadId);
  const threadId = thread === undefined ? freshThread : toChatThreadId(thread);
  const [importOpen, setImportOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const savedSkillId = useThreadSavedSkillStore(
    (state) => state.savedSkillIds[threadId],
  );
  const chatOpen = useInspectorTabsStore((state) =>
    state.tabs.some(({ id }) => id === threadId),
  );

  const openBuildChat = () => {
    const inspector = useInspectorTabsStore.getState();
    // A build chat nobody wrote in is a leftover of an earlier visit.
    for (const tab of inspector.tabs) {
      if (
        tab.type === "chat" &&
        tab.id !== threadId &&
        tab.started === undefined &&
        tab.activeSkill?.skillName === SKILL_BUILDER_SKILL_NAME
      ) {
        inspector.closeTab(tab.id);
      }
    }
    inspector.openChat({
      id: threadId,
      activeSkill: { skillName: SKILL_BUILDER_SKILL_NAME },
      focus: INSPECTOR_FOCUS_INTENT.claim,
    });
  };

  useMountEffect(() => {
    openBuildChat();
    if (thread === undefined) {
      detached(
        navigate({ replace: true, search: { thread: threadId } }),
        "new-skill.name-thread",
      );
    }
  });

  const openSkill = (skillId: string) => {
    toolsActions.invalidateSkillsAndCatalogue();
    detached(
      navigate({
        to: "/knowledge/tools/skills/$skillId",
        params: { skillId },
        search: {},
      }),
      "new-skill.open-skill",
    );
  };

  if (savedSkillId !== undefined) {
    return (
      <Navigate
        params={{ skillId: savedSkillId }}
        replace
        search={{}}
        to="/knowledge/tools/skills/$skillId"
      />
    );
  }

  return (
    <>
      <div className="border-b px-6 py-4">
        <div className="mx-auto flex w-full max-w-4xl items-center gap-4">
          <h1 className="text-foreground flex-1 text-xl font-semibold tracking-tight">
            {t("knowledge.agentSkills.newSkill")}
          </h1>
          {chatOpen ? (
            <p className="text-muted-foreground text-sm">
              {tNew("privateDraft")}
            </p>
          ) : (
            <Button onClick={openBuildChat} size="sm" variant="outline">
              <SkillIcon className="size-3.5" />
              {t("knowledge.agentSkills.builtIn.skillBuilder.name")}
            </Button>
          )}
        </div>
      </div>
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-4xl flex-col items-start gap-3 px-6 py-5">
          <div className="flex w-full items-center gap-2 rounded-xl border px-4 py-3">
            <FileTextIcon className="text-muted-foreground size-4 shrink-0" />
            <span className="text-foreground flex-1 text-sm" dir="ltr">
              {SKILL_ENTRY_FILE}
            </span>
            <span className="text-muted-foreground text-xs">
              {tNew("emptyFile")}
            </span>
          </div>
          <p className="text-muted-foreground text-sm">{tNew("foldersHint")}</p>
          <div className="-ms-3 flex flex-wrap">
            <Button onClick={() => setImportOpen(true)} variant="link">
              {tNew("haveFiles")}
            </Button>
            <Button onClick={() => setTemplatesOpen(true)} variant="link">
              {tNew("fromTemplate")}
            </Button>
          </div>
        </div>
      </ScrollArea>
      <ImportSkillDialog
        canManageTeam={canManageTeam}
        onImported={() => {
          toolsActions.invalidateSkillsAndCatalogue();
          detached(
            navigate({ to: "/knowledge/tools", search: { kind: "skill" } }),
            "new-skill.show-imported",
          );
        }}
        onOpenChange={setImportOpen}
        open={importOpen}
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

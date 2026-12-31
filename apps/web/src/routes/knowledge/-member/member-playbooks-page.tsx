import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { framePart } from "@/components/frame-part";
import {
  guideAnchor,
  guideReverseBlocked,
} from "@/features/guides/guide-anchor";
import { GUIDE_ANCHORS } from "@/features/guides/guide-anchors";
import {
  memberKnowledgeActions,
  memberKnowledgeSource,
} from "@/features/knowledge/member/member-knowledge";
import { KnowledgeStatusMessage } from "@/features/knowledge/views/knowledge-status-message";
import { usePermissions } from "@/hooks/use-permissions";
import { roleOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { useCheckContract } from "@/routes/knowledge/-components/check-contract";
import { PlaybookList } from "@/routes/knowledge/-components/playbook-list";
import { PlaybooksPending } from "@/routes/knowledge/-member/playbooks.pending";

const LazyPlaybookEditor = framePart(
  async () => {
    const module =
      await import("@/features/knowledge/playbook-editor/playbook-editor");
    return { default: module.PlaybookEditor };
  },
  "inline",
  () => <div className="bg-background min-h-0 flex-1" />,
);

// ── View discriminated union ─────────────────────────

type View = { kind: "list" } | { kind: "editor"; playbookId: string | null };

const playbooksRouteApi = getRouteApi("/knowledge/playbooks");

// The playbooks tour runs on this page, so the page hands the editor its
// targets; the inspector pane hosts the same editor without them.
const PLAYBOOK_EDITOR_TOUR_ANCHORS = {
  back: (isDirty: boolean) => ({
    ...guideAnchor(GUIDE_ANCHORS.playbooksBack),
    ...guideReverseBlocked(isDirty),
  }),
  basics: guideAnchor(GUIDE_ANCHORS.playbooksBasics),
  addPosition: guideAnchor(GUIDE_ANCHORS.playbooksAddPosition),
};

/** The organization's playbooks and their editor: the member side of the
 *  playbooks section. */
export function MemberPlaybooksPage({
  organizationId: activeOrganizationId,
}: {
  /** The organization the section's gate selected; every read is keyed by it. */
  organizationId: string;
}) {
  const t = useTranslations();
  // A ready-made playbook chosen before sign-in, named in the query.
  const starterIntent = playbooksRouteApi.useSearch({
    select: (search) =>
      search.intent === "useStarter" ? search.starter : undefined,
  });
  const navigate = playbooksRouteApi.useNavigate();
  // A link may name the playbook to open, or ask for a new one.
  const linkedPlaybook = playbooksRouteApi.useSearch({
    select: (search) => search.playbook,
  });
  // The open playbook is the address's: opening, closing and following a
  // link on this page all change it, and the view follows.
  const view: View =
    linkedPlaybook === undefined
      ? { kind: "list" }
      : {
          kind: "editor",
          playbookId: linkedPlaybook === "new" ? null : linkedPlaybook,
        };
  const openPlaybook = (playbook: string) => {
    detached(
      navigate({ search: { playbook } }),
      "knowledge-playbooks.open-playbook",
    );
  };

  const {
    data: playbooksData,
    isLoading,
    isError,
  } = memberKnowledgeSource.usePlaybooks(activeOrganizationId);
  // Until the role is known, so is not whether they are offered.
  const { isPending: rolePending } = useQuery(roleOptions);
  // The ready-made ones stand under the organization's own, so both lists
  // arrive together. The list reads them again, from the cache.
  const canCreate = usePermissions({ playbook: ["create"] });
  const starters = memberKnowledgeSource.usePlaybookStarters(
    activeOrganizationId,
    canCreate,
  );
  const checkContract = useCheckContract();
  const playbookActions =
    memberKnowledgeActions.usePlaybookActions(activeOrganizationId);

  const playbooks =
    playbooksData && "items" in playbooksData ? playbooksData.items : [];

  const handleBackToList = () => {
    if (linkedPlaybook !== undefined) {
      detached(
        navigate({ replace: true, search: {} }),
        "knowledge-playbooks.clear-link",
      );
    }
    playbookActions.invalidatePlaybooks();
  };

  if (view.kind === "editor") {
    return (
      <LazyPlaybookEditor
        // Another playbook is another editor, never this one's state.
        key={view.playbookId ?? "new"}
        host={{
          type: "page",
          onBack: handleBackToList,
          onSaved: handleBackToList,
          onCheck: checkContract ?? undefined,
          tourAnchors: PLAYBOOK_EDITOR_TOUR_ANCHORS,
        }}
        organizationId={activeOrganizationId}
        playbookId={view.playbookId}
      />
    );
  }

  if (isLoading || rolePending || starters.status === "loading") {
    return <PlaybooksPending />;
  }

  if (isError) {
    return (
      <KnowledgeStatusMessage>
        {t("knowledge.playbooks.loadFailed")}
      </KnowledgeStatusMessage>
    );
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      {...guideAnchor(GUIDE_ANCHORS.playbooksOverview)}
    >
      <PlaybookList
        onStarterIntentSettled={() => {
          detached(
            navigate({ replace: true, search: {} }),
            "knowledge-playbooks.clear-intent",
          );
        }}
        starterIntent={starterIntent}
        onNewPlaybook={() => openPlaybook("new")}
        onSelect={openPlaybook}
        organizationId={activeOrganizationId}
        playbooks={playbooks}
      />
    </div>
  );
}

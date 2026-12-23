import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { SkillCitationCheckState } from "@stll/api-contract/skill-build";

import type { TranslationKey } from "@/i18n/types";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { isMissingResourceError } from "@/lib/errors/route-resource";
import { skillCitationCheckOptions } from "@/lib/knowledge/skill-build-queries";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { SkillBuildLoadFailed } from "@/routes/knowledge/-member/skill-build/skill-build-load-failed";

/** What a reader is warned of; a skill checked throughout needs no word. */
const NOTICE_KEY = {
  not_checked: "knowledge.agentSkills.create.citationsNotChecked",
  partly_checked: "knowledge.agentSkills.create.citationsPartlyChecked",
  checked: null,
} as const satisfies Record<SkillCitationCheckState, TranslationKey | null>;

type SkillCitationCheckNoticeProps = {
  organizationId: string;
  skillId: string;
};

/** Tells a skill's readers that stella did not check all its citations. */
export const SkillCitationCheckNotice = ({
  organizationId,
  skillId,
}: SkillCitationCheckNoticeProps) => {
  const t = useTranslations();
  const { id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(skillCitationCheckOptions(organizationId, userId, skillId)),
  );
  useQueryViewError(view, "SkillCitationCheckNotice:query");
  // The page itself says that the skill was not found.
  if (isMissingResourceError(queryViewError(view))) {
    return null;
  }
  switch (view.type) {
    case "pending":
    case "empty":
      return null;
    case "error":
      return <CheckStateFailed onRetry={view.retry} />;
    case "items": {
      const notice =
        view.items.state === null ? null : NOTICE_KEY[view.items.state];
      return (
        <>
          {notice !== null && (
            <p className="text-muted-foreground border-b px-6 py-2 text-xs">
              {t(notice)}
            </p>
          )}
          {view.refetchError !== undefined && (
            <CheckStateFailed onRetry={view.retry} />
          )}
        </>
      );
    }
    default:
      view satisfies never;
      return panic("Unhandled query view");
  }
};

/** Without it, an unread state would look like a skill checked throughout. */
const CheckStateFailed = ({ onRetry }: { onRetry: () => Promise<unknown> }) => {
  const tNew = useTranslations("knowledge.agentSkills.create");
  return (
    <SkillBuildLoadFailed
      className="border-b px-6 py-2"
      message={tNew("citationsLoadFailed")}
      onRetry={() => detached(onRetry(), "skill-citation-check.retry")}
    />
  );
};

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { SkillCitationCheckState } from "@stll/api-contract/skill-build";

import type { TranslationKey } from "@/i18n/types";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillCitationCheckOptions } from "@/lib/knowledge/skill-build-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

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
  const state = view.type === "items" ? view.items.state : null;
  const notice = state === null ? null : NOTICE_KEY[state];
  return notice === null ? null : (
    <p className="text-muted-foreground border-b px-6 py-2 text-xs">
      {t(notice)}
    </p>
  );
};

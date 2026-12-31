import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { ItemRow, RowsSection } from "@stll/ui/rows";

import { LawSuggestionWait } from "@/components/law-suggestion-wait";
import {
  useChangeLawSuggestionComputer,
  useLawSuggestionComputer,
} from "@/features/law-suggestions/law-suggestion-computer-query";
import { useComputerAgents } from "@/features/law-suggestions/use-computer-agents";
import { useFocusAfterRow } from "@/features/law-suggestions/use-focus-after-row";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  SKILL_FILE_TITLE_SLOT,
  SKILL_TITLE_SLOT,
} from "@/routes/knowledge/-components/skill-page-shape";

type SkillLawSuggestionsProps = {
  organizationId: string;
  skillId: string;
};

/**
 * What a skill's editors are told of its law change suggestions: until when
 * one waits for a computer, and, once per member, the question whether their
 * own computer may write them.
 */
export const SkillLawSuggestions = ({
  organizationId,
  skillId,
}: SkillLawSuggestionsProps) => {
  const { id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(skillDetailOptions(organizationId, userId, skillId)),
  );
  useQueryViewError(view, "SkillLawSuggestions:query");
  if (view.type !== "items" || view.items.editAccess !== "content") {
    return null;
  }
  const { citesLaw, lawSuggestionWaitsUntil } = view.items;
  return (
    <>
      <LawSuggestionWait
        className="text-muted-foreground border-b px-6 py-2 text-xs"
        until={lawSuggestionWaitsUntil}
      />
      {citesLaw && <LawSuggestionQuestion />}
    </>
  );
};

/** Asked while the answer would have an effect, and never again after one. */
const LawSuggestionQuestion = () => {
  const t = useTranslations();
  const view = useLawSuggestionComputer();
  const change = useChangeLawSuggestionComputer();
  useQueryViewError(view, "LawSuggestionQuestion:query");
  const state = view.type === "items" ? view.items : null;
  const agents = useComputerAgents(state);
  const asked =
    state?.answer === "never_asked" &&
    state.organization === "on" &&
    agents === "on"
      ? state
      : null;
  // Kept when an answer fails: the question leaves only once it is answered.
  const { note: noteAnswered } = useFocusAfterRow({
    shown: asked !== null,
    findNext: () =>
      // The skill's own title is there unless a file fills the page.
      document.querySelector<HTMLElement>(
        `[data-slot="${SKILL_TITLE_SLOT}"]`,
      ) ??
      document.querySelector<HTMLElement>(
        `[data-slot="${SKILL_FILE_TITLE_SLOT}"]`,
      ),
  });
  if (asked === null) {
    return null;
  }
  return (
    <div className="border-b px-6 py-3">
      <RowsSection>
        <ItemRow
          title={t("lawSuggestionsOnComputer.title")}
          description={t("lawSuggestionsOnComputer.description")}
          state={change.isPending ? { type: "pending" } : undefined}
          actions={[
            {
              kind: "button",
              label: t("common.notNow"),
              onPress: () => {
                noteAnswered();
                change.mutate({ type: "decline" });
              },
            },
            {
              kind: "button",
              label: t("common.turnOn"),
              onPress: () => {
                noteAnswered();
                change.mutate({ type: "agree", revision: asked.revision });
              },
              primary: true,
            },
          ]}
        />
      </RowsSection>
    </div>
  );
};

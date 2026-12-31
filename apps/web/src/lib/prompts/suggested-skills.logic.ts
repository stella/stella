import { panic } from "better-result";

import { suggestedSkillsFromPages } from "@/components/chat-editor-slash-items";
import type { ChatSkillMenuAvailability } from "@/lib/prompts/chat-skill-availability.logic";
import type { QueryView } from "@/lib/query-view.logic";

import type { SuggestedSkill, SuggestedSkills } from "./use-suggested-skills";

/**
 * Where the suggestions stand, from the skill pages' read and the
 * suggestions the pages read so far yield. A page can hold only skills the
 * composer does not offer, so while a later page may still supply one,
 * "none" is not known yet; a failed page read settles it, so its error shows
 * instead of the landing waiting forever.
 */
export const suggestedSkillsFrom = ({
  availabilityPending,
  hasNextPage,
  skills,
  view,
}: {
  availabilityPending: boolean;
  hasNextPage: boolean;
  skills: readonly SuggestedSkill[];
  view: QueryView<unknown, unknown>;
}): SuggestedSkills => {
  switch (view.type) {
    case "pending":
      return { type: "pending" };
    case "error":
      return { type: "error", feedback: view };
    case "empty":
    case "items": {
      const refetchError =
        view.type === "items" ? view.refetchError : undefined;
      // Even the last page yields no rows until chat knows which tools
      // are available. Keep the guidance below the cards in place.
      if (
        skills.length === 0 &&
        ((view.type === "items" && availabilityPending) || hasNextPage) &&
        refetchError === undefined
      ) {
        return { type: "pending" };
      }
      return { type: "loaded", feedback: view, skills };
    }
    default:
      view satisfies never;
      return panic("Unhandled suggested skills state");
  }
};

/** Cards have no disabled state, so only show skills ready for the next send. */
export const suggestionsForChat = (
  pages: Parameters<typeof suggestedSkillsFromPages>[0],
  availability: ChatSkillMenuAvailability,
) =>
  availability === undefined
    ? []
    : suggestedSkillsFromPages(
        pages?.map(({ installed }) => ({
          installed: installed.filter((row) =>
            availability.catalogIds.has(row.id),
          ),
        })),
        new Set([...availability.hidden, ...availability.blockedHere.keys()]),
      );

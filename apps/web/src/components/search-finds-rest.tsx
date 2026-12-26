import { useTranslations } from "use-intl";

import type { TranslationKey } from "@/i18n/types";

const REST_KEYS = {
  countries: "common.searchFinds.countries",
  languages: "common.searchFinds.languages",
  timeZones: "common.searchFinds.timeZones",
} as const satisfies Record<string, TranslationKey>;

type SearchFindsRestProps = {
  query: string;
  rest: keyof typeof REST_KEYS;
};

/** Under a list of what is likely (`likelyFirst`): the rest is a search away.
 *  A search shows every match, so there the line has nothing to say. */
export const SearchFindsRest = ({ query, rest }: SearchFindsRestProps) => {
  const t = useTranslations();
  return query.trim() === "" ? (
    <p className="text-muted-foreground px-3 py-2 text-xs">
      {t(REST_KEYS[rest])}
    </p>
  ) : null;
};

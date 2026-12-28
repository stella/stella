import { useTranslations } from "use-intl";

type Timekeeper = { userId: string | null; name: string | null };

/**
 * What to call the person whose time an entry records. The API names members
 * only, so an entry with a person and no name is a former member's; one
 * without a person has nobody to name.
 */
export const useTimekeeperName = () => {
  const t = useTranslations();
  return ({ name, userId }: Timekeeper): string | null =>
    name ?? (userId === null ? null : t("avt.history.formerMember"));
};

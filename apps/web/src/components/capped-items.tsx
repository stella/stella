import type { ComponentProps } from "react";

import { useTranslations } from "use-intl";

import { CappedItems as UiCappedItems } from "@stll/ui/capped-items";

import { useFormatter } from "@/i18n/formatting-context";

/** "Show 7 more" for whatever the count names. */
export const useShowMoreLabel = () => {
  const t = useTranslations();
  const format = useFormatter();
  return (count: number) =>
    t("common.showMoreCount", { count: format.number(count) });
};

/** `CappedItems` from `@stll/ui`, in the reader's language. */
export const CappedItems = <Item,>(
  props: Omit<ComponentProps<typeof UiCappedItems<Item>>, "labels">,
) => {
  const t = useTranslations();
  const showMore = useShowMoreLabel();
  return (
    <UiCappedItems
      {...props}
      labels={{ showLess: t("common.showLess"), showMore }}
    />
  );
};

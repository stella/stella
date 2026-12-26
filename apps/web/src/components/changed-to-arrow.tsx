import { useTranslations } from "use-intl";

import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ArrowRightIcon } from "@stll/ui/icons";

/** Between a value and the one that replaced it, inside a line of text: an
 *  arrow in the reading direction, and "changed to" for a screen reader. */
export const ChangedToArrow = () => {
  const t = useTranslations();
  return (
    <>
      {" "}
      <DirectionalIcon
        className="inline size-3 align-baseline"
        icon={ArrowRightIcon}
      />
      <span className="sr-only">{t("common.changedTo")}</span>{" "}
    </>
  );
};

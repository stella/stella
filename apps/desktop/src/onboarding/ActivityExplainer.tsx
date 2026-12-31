import { useTranslations } from "use-intl";

import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";

import { ActivityDisclosure } from "../activity/ActivityDisclosure";

const DISCLOSURE_ITEM = "disclosure";

/** What Activity records in one line, and the whole disclosure folded
 *  under it. The screen around it scrolls. */
export const ActivityExplainer = () => {
  const t = useTranslations("onboarding");
  const activityT = useTranslations("activity");
  return (
    <div className="flex flex-col gap-2">
      <p className="text-muted-foreground text-xs leading-relaxed text-pretty">
        {t("activityEssentials")}
      </p>
      <Accordion>
        <AccordionItem value={DISCLOSURE_ITEM}>
          <AccordionTrigger className="py-1.5">
            {t("activityDisclosureTitle")}
          </AccordionTrigger>
          <AccordionPanel className="pb-0">
            <ActivityDisclosure />
            <p className="text-muted-foreground mt-2 text-xs leading-relaxed text-pretty">
              {activityT("disclosure.control")}
            </p>
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </div>
  );
};

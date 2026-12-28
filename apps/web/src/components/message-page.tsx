import { use } from "react";
import type { ReactNode, Ref } from "react";

import { useTranslations } from "use-intl";

import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { MessagePageFace } from "@/components/message-page-face.pending";
import { StandsAloneContext } from "@/components/page-main";
import { StellaWordmark } from "@/components/stella-wordmark";

type MessagePageProps = {
  /** What happened, as a fact. */
  title: string;
  description: ReactNode;
  /** The way on: the main button first, a quieter one after it. */
  actions?: ReactNode;
  /** What only support needs. It opens downwards, under everything else. */
  details?: ReactNode;
  className?: string | undefined;
  /** Announces the message at once, for one that replaces a working page. */
  role?: "alert";
  headingId?: string;
  headingRef?: Ref<HTMLHeadingElement>;
};

/** What stands in place of a page that cannot be shown. */
export const MessagePage = ({
  title,
  description,
  actions,
  details,
  className,
  role,
  headingId,
  headingRef,
}: MessagePageProps) => {
  const standsAlone = use(StandsAloneContext);
  return (
    <ScrollArea axis="vertical" className={cn("flex-1", className)}>
      <MessagePageFace
        actions={actions}
        description={description}
        details={
          details === undefined ? undefined : (
            <MessageDetails>{details}</MessageDetails>
          )
        }
        headingId={headingId}
        headingRef={headingRef}
        logo={
          standsAlone ? <StellaWordmark className="h-5 w-auto" /> : undefined
        }
        role={role}
        title={title}
      />
    </ScrollArea>
  );
};

const MessageDetails = ({ children }: { children: ReactNode }) => {
  const t = useTranslations();
  return (
    <Accordion className="mx-auto mt-6 w-full max-w-xs">
      <AccordionItem value="details">
        <AccordionTrigger align="center" size="compact" variant="muted">
          {t("common.details")}
        </AccordionTrigger>
        <AccordionPanel size="compact">
          <div className="flex flex-col items-center gap-3">{children}</div>
        </AccordionPanel>
      </AccordionItem>
    </Accordion>
  );
};

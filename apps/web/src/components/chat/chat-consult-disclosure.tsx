import { createContext, type ReactNode, use, useState } from "react";

import { panic } from "better-result";

type ConsultDisclosure = {
  openWorkerIds: ReadonlySet<string>;
  setWorkerOpen: (workerId: string, open: boolean) => void;
};

const ConsultDisclosureContext = createContext<ConsultDisclosure | null>(null);

/**
 * Which worker rows of a turn's consult card are open. The turn owns this, not
 * the card: a streamed card is a message of its own, a stored one is part of
 * the answer, so the card remounts when the stored turn replaces the streamed
 * one.
 */
export const ConsultDisclosureScope = ({
  children,
}: {
  children: ReactNode;
}) => {
  const [openWorkerIds, setOpenWorkerIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const setWorkerOpen = (workerId: string, open: boolean) => {
    setOpenWorkerIds((current) => {
      const next = new Set(current);
      if (open) {
        next.add(workerId);
      } else {
        next.delete(workerId);
      }
      return next;
    });
  };
  return (
    <ConsultDisclosureContext value={{ openWorkerIds, setWorkerOpen }}>
      {children}
    </ConsultDisclosureContext>
  );
};

export const useConsultDisclosure = (): ConsultDisclosure =>
  use(ConsultDisclosureContext) ??
  panic("A consult card renders inside its turn's ConsultDisclosureScope");

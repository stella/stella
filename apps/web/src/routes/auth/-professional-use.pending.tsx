import type { ReactElement } from "react";

import { framePendingView } from "@/routes/-pending-view.logic";

/**
 * The page's place in the auth layout. The page is a confirmation dialog,
 * which renders in a portal over the layout, so neither phase puts anything
 * in the layout's flow: the pending phase shows the layout alone and the
 * dialog opens once the statement's state is read.
 */
export const ProfessionalUseShell = ({
  dialog,
}: {
  dialog?: ReactElement;
}): ReactElement | null => dialog ?? null;

export const ProfessionalUsePending = framePendingView(() => (
  <ProfessionalUseShell />
));

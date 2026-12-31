import {
  consentClientPending,
  ConsentDecisionPending,
  consentLinePending,
  ConsentPermissionsPending,
  ConsentStepShell,
  consentTitlePending,
} from "@/components/oauth-consent/consent-step.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

export { ConsentStepShell };

export const ConsentPending = framePendingView(() => (
  <ConsentStepShell
    decision={<ConsentDecisionPending />}
    line={consentLinePending}
    title={consentTitlePending}
  >
    {consentClientPending}
    <ConsentPermissionsPending />
  </ConsentStepShell>
));

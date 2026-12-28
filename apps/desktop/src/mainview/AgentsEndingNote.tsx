import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { AgentsPhase } from "./agents-phase";
import {
  isAgentsPhase,
  readAgentsPhase,
  RUNNER_STATE_EVENT,
} from "./agents-phase";
import { useNativeStatus } from "./AgentSubscriptionsSection";
import { SettingsWarning } from "./settings-layout";

/**
 * Says that agents are still at work here after they were turned off, also
 * where the page has nothing else to show. The region is there before its
 * text, or a screen reader would not read out what appears in it.
 */
export const AgentsEndingNote = () => {
  const [phase] = useNativeStatus({
    read: readAgentsPhase,
    event: RUNNER_STATE_EVENT,
    isStatus: isAgentsPhase,
  });
  return (
    <div role="status">
      {phase === null ? null : <PhaseNote phase={phase} />}
    </div>
  );
};

const PhaseNote = ({ phase }: { phase: AgentsPhase }) => {
  const t = useTranslations("agentsEnding");
  switch (phase) {
    case "off":
    case "serving":
      return null;
    case "ending":
      return (
        <p className="text-muted-foreground mt-1 text-sm">{t("ending")}</p>
      );
    case "notEnded":
      return (
        <div className="mt-4">
          <SettingsWarning title={t("stillWorking")}>
            {t("notEndedBody")}
          </SettingsWarning>
        </div>
      );
    default:
      phase satisfies never;
      return panic("Unknown agents phase");
  }
};

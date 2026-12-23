import { useTranslations } from "use-intl";

import type { Permission } from "../shared/permissions";
import { ActivitySetupFlow } from "./ActivitySetupFlow";
import { IntroductionLabel } from "./SetupScreenParts";
import { StepFooter } from "./StepFooter";
import { useActivitySetup } from "./use-activity-setup";

type IntroduceViewProps = {
  activityPermissions: readonly Permission[];
  onDismiss: () => void;
  onOpenActivity: () => void;
};

/** Activity arrived after setup: the same screens as the tour's step,
 *  once, ending in Done. */
export const IntroduceView = ({
  activityPermissions,
  onDismiss,
  onOpenActivity,
}: IntroduceViewProps) => {
  const t = useTranslations("onboarding");
  const controls = useActivitySetup();
  return (
    <>
      {/* Opened on its own, outside the tour: says what arrived. */}
      <IntroductionLabel>{t("introduceActivityTitle")}</IntroductionLabel>
      <ActivitySetupFlow
        controls={controls}
        finishLabel={t("done")}
        label={t("introduceActivityTitle")}
        onLeaveForward={onDismiss}
        permissions={activityPermissions}
        recordingBody={t("introduceActivityBody")}
        renderFooter={({
          backDisabledReason,
          onBack,
          primary,
          recording,
          screens,
          secondary,
        }) => (
          <StepFooter
            backDisabledReason={backDisabledReason}
            onBack={onBack}
            primary={primary}
            screens={screens}
            secondary={
              // The last screen has nothing left to skip; the day itself is in
              // the Activity window.
              secondary ??
              (recording
                ? { label: t("openActivity"), onAct: onOpenActivity }
                : null)
            }
          />
        )}
        skipLabel={t("later")}
      />
    </>
  );
};

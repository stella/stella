type VerificationDecisionModelSetting = {
  enabled: boolean;
  available: boolean;
};

type VerificationDecisionModelSwitchInput = {
  setting: VerificationDecisionModelSetting;
  canEdit: boolean;
  pending: boolean;
};

/** What keeps the switch from being toggled. */
export type VerificationDecisionModelDisabledBy = "permission" | "saving";

const disabledBy = ({
  canEdit,
  pending,
}: VerificationDecisionModelSwitchInput): VerificationDecisionModelDisabledBy | null => {
  if (!canEdit) {
    return "permission";
  }
  return pending ? "saving" : null;
};

/**
 * Whether the switch shows at all. Turning it on needs a reachable decision
 * model; turning it off never does, so a switch left on after the model went
 * away still shows.
 */
export const offersVerificationDecisionModel = ({
  available,
  enabled,
}: VerificationDecisionModelSetting) => available || enabled;

/**
 * How the Anchor Verification decision model switch shows: the stored value,
 * or nothing (`null`) where there is no model to turn on. `unavailable` says
 * that the model behind a switch left on is gone.
 */
export const verificationDecisionModelSwitch = (
  input: VerificationDecisionModelSwitchInput,
) =>
  offersVerificationDecisionModel(input.setting)
    ? {
        checked: input.setting.enabled,
        disabledBy: disabledBy(input),
        unavailable: !input.setting.available,
      }
    : null;

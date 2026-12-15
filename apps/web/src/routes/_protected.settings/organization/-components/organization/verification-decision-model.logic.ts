type VerificationDecisionModelSwitchInput = {
  setting: { enabled: boolean; available: boolean };
  canEdit: boolean;
  pending: boolean;
};

/** What keeps the switch from being toggled. */
export type VerificationDecisionModelDisabledBy =
  "permission" | "saving" | "unavailable";

const disabledBy = ({
  setting,
  canEdit,
  pending,
}: VerificationDecisionModelSwitchInput): VerificationDecisionModelDisabledBy | null => {
  if (!canEdit) {
    return "permission";
  }
  if (pending) {
    return "saving";
  }
  return setting.available || setting.enabled ? null : "unavailable";
};

/**
 * How the Anchor Verification decision model switch shows. It shows the
 * stored value. Turning it on needs a reachable decision model; turning it
 * off never does, so a switch left on after the model went away can still
 * be turned off. `unavailable` says why it cannot be turned on.
 */
export const verificationDecisionModelSwitch = (
  input: VerificationDecisionModelSwitchInput,
) => ({
  checked: input.setting.enabled,
  disabledBy: disabledBy(input),
  unavailable: !input.setting.available,
});

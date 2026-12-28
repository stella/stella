type AvailableSetting = { enabled: boolean; available: boolean };

type AvailableSettingSwitchInput = {
  setting: AvailableSetting;
  canEdit: boolean;
  pending: boolean;
};

/** What keeps the switch from being toggled. */
export type AvailableSettingDisabledBy =
  "permission" | "saving" | "unavailable";

const disabledBy = ({
  setting,
  canEdit,
  pending,
}: AvailableSettingSwitchInput): AvailableSettingDisabledBy | null => {
  if (!canEdit) {
    return "permission";
  }
  if (pending) {
    return "saving";
  }
  return setting.available || setting.enabled ? null : "unavailable";
};

/**
 * How the switch of an AI setting that needs something of the organization's
 * (a decision model, its own AI key) shows. It shows the stored value.
 * Turning it on needs that thing; turning it off never does, so a switch left
 * on after it went away can still be turned off. `unavailable` says why it
 * cannot be turned on.
 */
export const availableSettingSwitch = (input: AvailableSettingSwitchInput) => ({
  checked: input.setting.enabled,
  disabledBy: disabledBy(input),
  unavailable: !input.setting.available,
});

/**
 * Whether the setting has anything to offer: it can be turned on, or it was
 * left on and can still be turned off.
 */
export const offersAvailableSetting = ({
  available,
  enabled,
}: AvailableSetting) => available || enabled;

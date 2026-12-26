import type { ComponentProps, ReactNode } from "react";

import {
  ButtonFace,
  FaceLabelPending,
  FieldTriggerFace,
  FormFace,
  InputFace,
  SwitchFace,
} from "@stll/ui/control-face";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/*
 * The time policy while the organization's settings load: the rows the form
 * draws, with their captions, and the save button.
 */

const TimePolicyRowPending = ({
  children,
  control,
  help,
  label,
}: {
  label: PendingTextKey;
  help: PendingTextKey;
  /** The live row's, where it is not the default. */
  control?: ComponentProps<typeof SettingsRow>["control"];
  /** The control's face. */
  children: ReactNode;
}) => (
  <SettingsRow
    control={control}
    description={<PendingText barClassName="w-72 max-w-full" id={help} />}
    title={<PendingText barClassName="w-32" id={label} />}
  >
    {children}
  </SettingsRow>
);

/** The form while the organization's settings load. */
export const TimePolicyCardPending = () => (
  <FormFace>
    <SettingsSection
      title={
        <PendingText
          barClassName="w-28"
          id="settings.organization.timePolicy.title"
        />
      }
    >
      <TimePolicyRowPending
        control="fill"
        help="settings.organization.timePolicy.minimumUnitHelp"
        label="settings.organization.timePolicy.minimumUnit"
      >
        <FieldTriggerFace className="w-36">
          <FaceLabelPending className="w-16" />
        </FieldTriggerFace>
      </TimePolicyRowPending>
      <TimePolicyRowPending
        control="fill"
        help="settings.organization.timePolicy.editWindowHelp"
        label="settings.organization.timePolicy.editWindow"
      >
        <InputFace className="w-36" />
      </TimePolicyRowPending>
      <TimePolicyRowPending
        control="fill"
        help="settings.organization.timePolicy.lockedThroughHelp"
        label="settings.organization.timePolicy.lockedThrough"
      >
        {/* The month picker beside the year field (`MonthLockPicker`). */}
        <div className="flex items-center gap-2">
          <FieldTriggerFace className="w-36 max-sm:min-w-0 max-sm:flex-1">
            <span className="text-muted-foreground">
              <PendingText
                barClassName="w-16"
                id="workspaces.views.calendar.month"
              />
            </span>
          </FieldTriggerFace>
          <InputFace className="w-28 max-sm:w-24" />
        </div>
      </TimePolicyRowPending>
      <TimePolicyRowPending
        help="settings.organization.timePolicy.narrativeRequiredHelp"
        label="settings.organization.timePolicy.narrativeRequired"
      >
        <SwitchFace />
      </TimePolicyRowPending>
    </SettingsSection>
    <ButtonFace className="self-start" size="default" variant="default">
      <PendingText barClassName="w-24" id="common.saveChanges" />
    </ButtonFace>
  </FormFace>
);

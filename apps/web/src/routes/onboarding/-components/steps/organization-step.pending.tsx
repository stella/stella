import {
  ButtonFace,
  FieldDescriptionFace,
  FieldFace,
  FormFace,
  InputFace,
  LabelFace,
} from "@stll/ui/control-face";
import { SETUP_FOOTER_CLASS_NAME, SetupHeading } from "@stll/ui/setup-frame";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";

export const OrganizationStepPending = () => (
  <>
    <SetupHeading
      reason={<PendingText id="onboarding.orgReason" barClassName="w-52" />}
      title={<PendingText id="onboarding.orgTitle" barClassName="w-48" />}
    />
    <FormFace className="mt-8 flex-1">
      <FieldFace>
        <LabelFace>
          <PendingText id="onboarding.orgNameLabel" barClassName="w-24" />
        </LabelFace>
        <InputFace>
          <PendingText id="onboarding.orgNamePlaceholder" barClassName="w-32" />
        </InputFace>
        <FieldDescriptionFace>
          <PendingText id="onboarding.orgSubtitle" barClassName="w-64" />
        </FieldDescriptionFace>
      </FieldFace>
      <div className={cn(SETUP_FOOTER_CLASS_NAME, "justify-end")}>
        <ButtonFace size="default" variant="default">
          <PendingText id="onboarding.continue" barClassName="w-16" />
        </ButtonFace>
      </div>
    </FormFace>
  </>
);

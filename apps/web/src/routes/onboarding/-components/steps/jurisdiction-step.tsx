import { useTranslations } from "use-intl";

import { Form } from "@stll/ui/form";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";

import { JurisdictionPicker } from "@/features/organization/components/jurisdiction-picker";
import type { CountryCode, PracticeJurisdiction } from "@/lib/jurisdictions";

type JurisdictionStepProps = {
  onBack: () => void;
  onChange: (jurisdictions: PracticeJurisdiction[]) => void;
  onNext: () => void;
  selected: readonly PracticeJurisdiction[];
  suggestedCountryCodes: readonly CountryCode[];
};

/** Where the team practises. Without a country its one way on is Skip. */
export const JurisdictionStep = ({
  onBack,
  onChange,
  onNext,
  selected,
  suggestedCountryCodes,
}: JurisdictionStepProps) => {
  const t = useTranslations();

  return (
    <>
      <SetupHeading
        reason={t("onboarding.jurisdictionSubtitle")}
        title={t("onboarding.jurisdictionTitle")}
      />
      <Form
        // The list gives way first, down to a few rows; then the step scrolls.
        className="mt-6 min-h-72 flex-1"
        onSubmit={(e) => {
          e.preventDefault();
          onNext();
        }}
      >
        {/* Over a phone's keyboard the search comes into view with its first
            results. */}
        <div className="flex min-h-0 grow basis-0 flex-col [&_input]:scroll-mb-40">
          <JurisdictionPicker
            autoFocus
            onChange={onChange}
            selected={selected}
            suggestedCountryCodes={suggestedCountryCodes}
          />
        </div>
        <SetupFooter
          back={{ label: t("common.back"), onAct: onBack }}
          primary={
            selected.length === 0
              ? { label: t("common.skip"), onAct: onNext, skips: true }
              : { label: t("onboarding.continue"), submits: true }
          }
        />
      </Form>
    </>
  );
};

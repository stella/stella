import { useTranslations } from "use-intl";

import { usePresentationPrefs } from "@/lib/account/presentation-prefs/provider";

import { ProfileToggle } from "./profile-controls";

/** The opt-in for each chat step's code and raw result, beside what the
 *  step looked up and found, which every step shows. */
export const ChatTechnicalDetailsRow = () => {
  const t = useTranslations();
  const { prefs, setPrefs } = usePresentationPrefs();

  return (
    <ProfileToggle
      description={t("settings.account.chatTechnicalDetailsDescription")}
      title={t("settings.account.chatTechnicalDetails")}
      checked={prefs.chatTechnicalDetails}
      onChange={(next) => {
        setPrefs(() => ({ chatTechnicalDetails: next }));
      }}
    />
  );
};

import { ScrollView } from "react-native";
import { useTranslations } from "use-intl";

import { DictationSetting } from "@/components/dictation-setting";
import { LinkedScreenHeader } from "@/components/linked-screen-header";
import { useSettingsBackground } from "@/components/picker-row";
import { settingsContent } from "@/components/settings-card";
import { useSession } from "@/connection/session-provider";

const DictationSettingsScreen = () => {
  const background = useSettingsBackground();
  const t = useTranslations("settings");
  const { state } = useSession();
  const session = state.status === "signed-in" ? state.source.session() : null;
  return (
    <>
      <LinkedScreenHeader title={t("dictationTitle")} />
      <ScrollView
        alwaysBounceVertical={false}
        className={`flex-1 ${background}`}
        contentContainerStyle={settingsContent}
        contentInsetAdjustmentBehavior="automatic"
      >
        {state.status === "signed-in" && session ? (
          <DictationSetting
            key={session.signInId}
            session={session}
            source={state.source}
          />
        ) : null}
      </ScrollView>
    </>
  );
};

export default DictationSettingsScreen;

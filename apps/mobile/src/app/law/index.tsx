import { Stack } from "expo-router";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { CaseLawList } from "@/components/case-law-list";
import { screenStyles } from "@/components/empty-state-screen";
import {
  HeaderSearchProvider,
  useHeaderSearch,
} from "@/components/header-search";
import { useSession } from "@/connection/session-provider";
import { useAppColors } from "@/theme";

/**
 * The legal database: the public case law of the signed-in server, opened from More. Its search
 * is its own, in the system's field under the title, not the tabs' one.
 */
const LawScreen = () => {
  const colors = useAppColors();
  const { state } = useSession();
  const session =
    state.status === "signed-in" ? state.source.session() : undefined;

  return (
    <HeaderSearchProvider activeTab="law">
      <LawSearchField />
      <View
        style={[screenStyles.screen, { backgroundColor: colors.background }]}
      >
        {session !== undefined ? (
          <CaseLawList serverUrl={session.serverUrl} />
        ) : null}
      </View>
    </HeaderSearchProvider>
  );
};

export default LawScreen;

const LawSearchField = () => {
  const t = useTranslations("law");
  const colors = useAppColors();
  const { searchBar, setQuery, setSearching } = useHeaderSearch();

  return (
    <Stack.Screen
      options={{
        headerSearchBarOptions: {
          autoCapitalize: "none",
          headerIconColor: colors.text,
          hideWhenScrolling: false,
          hintTextColor: colors.muted,
          onCancelButtonPress: () => {
            setSearching(false);
          },
          onChangeText: (event) => {
            setQuery(event.nativeEvent.text);
          },
          onClose: () => {
            setSearching(false);
          },
          onFocus: () => {
            setSearching(true);
          },
          onOpen: () => {
            setSearching(true);
          },
          onSearchButtonPress: (event) => {
            setQuery(event.nativeEvent.text);
          },
          placeholder: t("searchPlaceholder"),
          // Under the title, where one looks first, not in the bar at the
          // foot of the screen.
          placement: "stacked",
          ref: searchBar,
          shouldShowHintSearchIcon: false,
          textColor: colors.text,
        },
      }}
    />
  );
};

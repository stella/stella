// Passive regression fixture for
// `mobile-bar-insets-owner/mobile-bar-insets-owner`: the header's height is
// read only by the hook that also counts an iPad's tab bar.

import {
  // expect-clean: mobile-bar-insets-owner/mobile-bar-insets-owner
  ThemeProvider,
  // oxlint-disable-next-line mobile-bar-insets-owner/mobile-bar-insets-owner -- named import
  useHeaderHeight,
} from "expo-router/react-navigation";

export { ThemeProvider, useHeaderHeight };

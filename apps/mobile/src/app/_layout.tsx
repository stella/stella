/* oxlint-disable react/style-prop-object -- Expo StatusBar uses `style` as an appearance enum, not a React Native style object. */
import "../../global.css";

import { Suspense } from "react";

import type { ErrorBoundaryProps } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { LoadingScreen } from "@/components/loading-screen";
import { ProtectedScreens } from "@/components/protected-screens";
import { SessionProvider } from "@/connection/session-provider";
import { MobileIntlProvider } from "@/i18n";

// Keep a way back to the tabs when a keyboard, widget or link launches the app.
export const unstable_settings = { anchor: "(tabs)" };

/** The keychain is read once at launch; the spinner covers that read. */
const RootLayout = () => (
  <SafeAreaProvider>
    <MobileIntlProvider>
      <Suspense fallback={<LoadingScreen />}>
        <SessionProvider>
          <ProtectedScreens />
        </SessionProvider>
      </Suspense>
    </MobileIntlProvider>
    <StatusBar style="auto" />
  </SafeAreaProvider>
);

const ErrorFallback = ({ retry }: { retry: () => Promise<void> }) => {
  const t = useTranslations("errors");
  return (
    <View className="bg-background flex-1 items-center justify-center gap-4 px-8">
      <Text accessibilityRole="header" className="text-center" variant="title">
        {t("unexpectedTitle")}
      </Text>
      <Text className="text-center" variant="caption">
        {t("unexpectedHint")}
      </Text>
      <Button
        onPress={() => {
          void retry();
        }}
        size="lg"
      >
        {t("reload")}
      </Button>
    </View>
  );
};

export const ErrorBoundary = ({ retry }: ErrorBoundaryProps) => (
  <SafeAreaProvider>
    <MobileIntlProvider>
      <ErrorFallback retry={retry} />
    </MobileIntlProvider>
    <StatusBar style="auto" />
  </SafeAreaProvider>
);

export default RootLayout;

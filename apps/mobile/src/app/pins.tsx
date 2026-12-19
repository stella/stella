import { useState, useTransition } from "react";

import { Stack } from "expo-router";
import { AppState, ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";

import { pinCode } from "@stll/api-contract/pin-sync";
import type { PinGroups } from "@stll/api-contract/pin-sync";
import { Button } from "@stll/ui/button";
import { useIsMounted, useMountEffect } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import { Text } from "@stll/ui/text";

import { screenStyles } from "@/components/empty-state-screen";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { deviceAccountStore } from "@/native/account-store";
import {
  keyboardPinsActive,
  keyboardPinsAvailable,
  onKeyboardDictation,
  openPins,
  setKeyboardPins,
} from "@/native/keyboard-dictation";
import { readDevicePrivacyPreferences } from "@/state/device-privacy";
import { unlockPins } from "@/state/pin-sync";

const PinsScreen = () => {
  const t = useTranslations("keyboard");
  const { state } = useSession();
  const [active, setActive] = useState(AppState.currentState === "active");
  useMountEffect(() => {
    const subscription = AppState.addEventListener("change", (status) => {
      setActive(status === "active");
    });
    return () => subscription.remove();
  });
  return (
    <ScrollView
      className="bg-background flex-1"
      contentContainerStyle={screenStyles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
    >
      <Stack.Screen options={{ title: t("pins") }} />
      {active && state.status === "signed-in" ? (
        <PinSelection
          key={state.source.session()?.signInId}
          source={state.source}
        />
      ) : null}
    </ScrollView>
  );
};

const PinSelection = ({ source }: { source: AccessTokenSource }) => {
  const { end } = useSession();
  const t = useTranslations("pinSync");
  const keyboard = useTranslations("keyboard");
  const [code, setCode] = useState("");
  const [groups, setGroups] = useState<PinGroups>();
  const [canOffer, setCanOffer] = useState(false);
  const [busy, start] = useTransition();
  const [enabled, setEnabled] = useState(keyboardPinsActive);
  useMountEffect(() =>
    onKeyboardDictation("onStatus", () => {
      setEnabled(keyboardPinsActive());
    }),
  );
  const [error, setError] = useState<
    "failed" | "unavailable" | "keyboardFailed"
  >();
  const mounted = useIsMounted();
  const unlock = () => {
    if (busy) {
      return;
    }
    setCode("");
    start(async () => {
      const session = source.session();
      if (session === undefined) {
        return;
      }
      const preferences = await readDevicePrivacyPreferences(
        deviceAccountStore,
        session,
      );
      setCanOffer(preferences.isOk() && !preferences.value.appLock);
      const outcome = await unlockPins({
        source,
        code,
        fetch,
        decrypt: openPins,
      });
      if (outcome.type === "signedOut") {
        end(source);
        return;
      }
      if (!mounted() || AppState.currentState !== "active") {
        return;
      }
      switch (outcome.type) {
        case "failed":
        case "unavailable":
          setError(outcome.type);
          return;
        case "open":
          setError(undefined);
          setGroups(outcome.groups);
      }
    });
  };
  const publish = (next: PinGroups | null) => {
    if (
      source.session() === undefined ||
      !setKeyboardPins(
        next === null ? null : { label: keyboard("pins"), groups: next },
      )
    ) {
      setError("keyboardFailed");
      return;
    }
    setEnabled(next !== null);
    setError(undefined);
  };
  return (
    <>
      {enabled ? (
        <View className="gap-2">
          <Text variant="caption">{t("enabled")}</Text>
          <Button variant="outline" onPress={() => publish(null)}>
            {t("disable")}
          </Button>
        </View>
      ) : null}
      {error === undefined ? null : <Text variant="error">{t(error)}</Text>}
      {groups === undefined ? (
        <>
          <Text>{t("hint")}</Text>
          <Input
            accessibilityLabel={t("code")}
            placeholder={t("code")}
            value={code}
            onChangeText={setCode}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            maxLength={64}
            editable={!busy}
          />
          <Button
            onPress={unlock}
            disabled={busy || !pinCode.test(code)}
            loading={busy}
          >
            {t("unlock")}
          </Button>
        </>
      ) : (
        <>
          {keyboardPinsAvailable() && canOffer && !enabled ? (
            <Button onPress={() => publish(groups)}>{t("enable")}</Button>
          ) : null}
          <Button
            variant="outline"
            onPress={() => {
              setGroups(undefined);
              if (enabled) {
                publish(null);
              }
            }}
          >
            {t("lock")}
          </Button>
          {Object.entries(groups).map(([groupIndex, group]) => (
            <View key={groupIndex} className="gap-2">
              <Text variant="section">{group.name}</Text>
              {Object.entries(group.pins).map(([pinIndex, pin]) => (
                <View key={pinIndex} className="bg-card rounded-xl p-3">
                  <Text selectable>{pin}</Text>
                </View>
              ))}
            </View>
          ))}
        </>
      )}
    </>
  );
};

export default PinsScreen;

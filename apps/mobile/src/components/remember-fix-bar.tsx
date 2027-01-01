import { useState, useTransition } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { correctionsBetween } from "@stll/transcript/corrections";
import type { Correction } from "@stll/transcript/corrections";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";

import { syncLearned } from "@/components/learned-fixes-sync";
import type { AccessTokenSource } from "@/connection/session";
import { deviceAccountStore } from "@/native/account-store";
import { updateLearnedFixes } from "@/state/dictation-learned";

/** A word half typed is no correction: wait until the typing pauses. */
const PAUSE_MS = 500;

const keyOf = ({ from, to }: Correction) => `${from}\u0000${to}`;

/**
 * Offers to remember a word the person just corrected, as the desktop does:
 * the next dictation then spells it their way, on every device of theirs.
 */
export const RememberFixBar = ({
  base,
  edited,
  source,
}: {
  /** The text as stella gave it. */
  base: string;
  edited: string;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("quickDictation");
  const [found, setFound] = useState<{
    base: string;
    edited: string;
    fixes: readonly Correction[];
  }>();
  const [handled, setHandled] = useState<ReadonlySet<string>>(() => new Set());
  const [failed, setFailed] = useState<string>();
  const [saving, startSaving] = useTransition();

  useExternalSyncEffect(() => {
    const timer = setTimeout(() => {
      setFound({ base, edited, fixes: correctionsBetween(base, edited) });
    }, PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [base, edited]);

  // Found in the text as it is now: one taken back since is no correction.
  const current =
    found?.base === base && found.edited === edited
      ? found.fixes.find((fix) => !handled.has(keyOf(fix)))
      : undefined;
  if (current === undefined) {
    return null;
  }
  const key = keyOf(current);
  const settle = () => {
    setHandled((last) => new Set([...last, key]));
  };
  const remember = () => {
    startSaving(async () => {
      const session = source.session();
      const saved = await Result.tryPromise(async () =>
        session === undefined
          ? undefined
          : await updateLearnedFixes(
              deviceAccountStore,
              session,
              randomUUID,
              () => [{ type: "taught", from: current.from, to: current.to }],
            ),
      );
      if (saved.isErr() || saved.value === undefined) {
        setFailed(key);
        return;
      }
      settle();
      // The phone has it; its other devices hear of it when they can.
      await syncLearned(source).catch(() => undefined);
    });
  };

  return (
    <View
      accessibilityLiveRegion="polite"
      className="bg-muted gap-2 rounded-xl p-3"
    >
      <Text>{t("rememberFix", { from: current.from, to: current.to })}</Text>
      {failed === key ? (
        <Text variant="error">{t("rememberFailed")}</Text>
      ) : null}
      <View className="flex-row justify-end gap-2">
        <Button disabled={saving} onPress={settle} size="sm" variant="ghost">
          {t("rememberNot")}
        </Button>
        <Button disabled={saving} loading={saving} onPress={remember} size="sm">
          {t("remember")}
        </Button>
      </View>
    </View>
  );
};

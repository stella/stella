import { useState } from "react";

import { View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  useDebouncedValue,
  useIsMounted,
  useLatestCallback,
} from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import { Text } from "@stll/ui/text";

import { LucideGlyphs } from "@/components/ui/lucide-glyphs";
import { useAppColors } from "@/theme";

import { sameFind } from "./find";
import type { FindRequest, FindResult } from "./find";

const EMPTY = { query: "", step: 0 };

export const useDocumentFind = () => {
  const t = useTranslations("document.find");
  const format = useFormatter();
  const colors = useAppColors();
  const mounted = useIsMounted();
  const [input, setInput] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [answer, setAnswer] = useState<{
    request: FindRequest;
    result: FindResult | null;
  }>();
  const text = input?.trim() ?? "";
  const debounced = useDebouncedValue(text, 220);
  const find =
    text === "" || text !== debounced ? EMPTY : { query: text, step };
  const onFound = useLatestCallback(
    (request: FindRequest, result: FindResult | null) => {
      if (mounted() && sameFind(request, find)) {
        setAnswer({ request, result });
      }
    },
  );
  const result =
    answer !== undefined && sameFind(find, answer.request)
      ? answer.result
      : undefined;
  const canStep = result !== undefined && result !== null && result.total > 1;
  const next = () => {
    if (canStep) {
      setStep(step + 1);
    }
  };
  const label = () => {
    if (result === undefined) {
      return text === "" ? "" : "…";
    }
    if (result === null) {
      return t("failed");
    }
    if (result.total === 0) {
      return t("noMatches");
    }
    return `${format.number(result.index + 1)} / ${format.number(result.total)}${result.truncated ? "+" : ""}`;
  };
  const change = (value: string | null) => {
    setStep(0);
    setInput(value);
    if ((value?.trim() ?? "") !== text) {
      setAnswer(undefined);
    }
  };
  return {
    find,
    onFound,
    button:
      input === null ? (
        <Button
          testID="reader-find"
          accessibilityLabel={t("title")}
          size="icon-sm"
          variant="ghost"
          onPress={() => change("")}
        >
          <LucideGlyphs color={colors.text} name="search" size={21} />
        </Button>
      ) : null,
    bar:
      input === null ? null : (
        <View className="border-border border-b px-3 py-1">
          <View className="flex-row items-center">
            <Input
              className="flex-1"
              testID="reader-query"
              autoFocus
              autoCorrect={false}
              autoCapitalize="none"
              accessibilityLabel={t("title")}
              placeholder={t("title")}
              value={input}
              onChangeText={change}
              maxLength={256}
              returnKeyType="search"
              onSubmitEditing={next}
            />
            <Button
              accessibilityLabel={t("previous")}
              size="icon"
              disabled={!canStep}
              variant="ghost"
              onPress={() => setStep(step - 1)}
            >
              <LucideGlyphs name="chevron-up" size={22} color={colors.text} />
            </Button>
            <Button
              accessibilityLabel={t("next")}
              size="icon"
              disabled={!canStep}
              variant="ghost"
              onPress={next}
            >
              <LucideGlyphs name="chevron-down" size={22} color={colors.text} />
            </Button>
            <Button
              accessibilityLabel={t("close")}
              size="icon"
              variant="ghost"
              onPress={() => change(null)}
            >
              <LucideGlyphs name="x" size={21} color={colors.text} />
            </Button>
          </View>
          {text === "" ? null : (
            <Text accessibilityLiveRegion="polite" variant="caption">
              {label()}
            </Text>
          )}
        </View>
      ),
  };
};

import { panic } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import {
  type LocalRunToolSubtitle,
  localRunToolSubtitleText,
} from "@stll/api-contract/chat-local-run-steps";
import { getUiLocaleDirection } from "@stll/locales";

import { askedToolTitle } from "@/state/asked-tool-title";

/**
 * A coding agent's step as its row and its approval name it, in the
 * person's language: the one place the phone puts a step's values into its
 * sentences.
 */
export const useLocalRunSubtitleText = () => {
  const direction = getUiLocaleDirection(useLocale());
  const t = useTranslations("chat.localRun");
  return (subtitle: LocalRunToolSubtitle | null): string | null =>
    localRunToolSubtitleText(
      subtitle,
      {
        patternInPath: (values) => t("patternInPath", values),
        commandExited: (values) => t("commandExited", values),
        fileMoved: (values) => t("fileMoved", values),
        browserClick: (values) => t("browserClick", values),
        browserType: (values) => t("browserType", values),
        browserPressKey: (values) => t("browserPressKey", values),
        browserSelect: (values) => t("browserSelect", values),
      },
      direction,
    );
};

/** What every approval card calls the tool it asks about. */
export const useAskedToolTitle = () => {
  const t = useTranslations("chat");
  return (call: { name: string; input: unknown }): string => {
    const title = askedToolTitle(call, t("tool.unknown"));
    switch (title.type) {
      case "name":
        return title.text;
      case "tool":
        return t(`tool.${title.label}`);
      case "step":
        return t(`localRun.title.${title.kind}`);
      default:
        title satisfies never;
        return panic("Unknown title of an asked tool");
    }
  };
};

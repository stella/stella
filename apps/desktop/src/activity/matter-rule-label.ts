import { panic } from "better-result";
import { useFormatter, useTranslations } from "use-intl";

import type { MatchReason } from "./day-review-logic";
import type {
  MatterRule,
  MatterRuleField,
  MatterRuleOp,
} from "./matter-learning";

const RULE_LABEL_KEYS = {
  title: { contains: "ruleTitleContains", startsWith: "ruleTitleStartsWith" },
  documentPath: {
    contains: "ruleDocumentPathContains",
    startsWith: "ruleDocumentPathStartsWith",
  },
  app: { contains: "ruleAppContains", startsWith: "ruleAppStartsWith" },
} as const satisfies Record<
  Exclude<MatterRuleField, "browserHost">,
  Record<Exclude<MatterRuleOp, "domain" | "equals">, string>
>;

/** What a rule matches, in one phrase: "Window title contains “X”". */
export const useRuleLabel = () => {
  const t = useTranslations("activity");
  return ({ field, op, value }: Pick<MatterRule, "field" | "op" | "value">) => {
    if (field === "browserHost") {
      return t("ruleBrowserHost", { value });
    }
    if (op === "domain") {
      return panic("Domain matcher requires a browser host");
    }
    if (op === "equals") {
      return field === "documentPath"
        ? t("ruleDocumentPathEquals", { value })
        : panic("An exact matcher requires a document path");
    }
    return t(RULE_LABEL_KEYS[field][op], { value });
  };
};

/** Why a suggestion names its matter, in one line; `null` when the member
 * chose the matter themselves or nothing named one. */
export const useMatchReasonLabel = () => {
  const t = useTranslations("activity");
  const format = useFormatter();
  const ruleLabel = useRuleLabel();
  return (reason: MatchReason): string | null => {
    switch (reason.type) {
      case "assigned":
      case "none":
        return null;
      case "session":
        return t("matchReasonSession");
      case "rule":
        return t("matchReasonRule", { rule: ruleLabel(reason.rule) });
      case "reference":
        return t("matchReasonReference", { reference: reason.reference });
      case "name":
        return t("matchReasonName", {
          tokens: format.list(
            reason.tokens.map((token) => t("narrativeTitle", { title: token })),
            { type: "conjunction" },
          ),
        });
      case "learned":
        return t("matchReasonLearned", { token: reason.token });
      default:
        reason satisfies never;
        return panic("Unknown match reason");
    }
  };
};

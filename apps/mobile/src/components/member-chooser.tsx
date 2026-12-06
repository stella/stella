import { use } from "react";

import { Result } from "better-result";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { listRowMatches } from "@stll/api-contract/list-search";
import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { CheckIcon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import type { MemberCandidate } from "@/state/matters";
import { useUiColors } from "@/theme";

/**
 * The organization's people, to choose who a matter is shared with: a tap
 * checks or unchecks one. `locked` people are on the matter whatever is
 * tapped, the person themselves among them, so their check cannot be taken
 * off here. A `query` keeps only the people whose name or email match it.
 */
export const MemberChooser = ({
  chosen,
  disabled,
  load,
  locked,
  onToggle,
  query = "",
  self,
  source,
}: {
  chosen: ReadonlySet<string>;
  disabled: boolean;
  load: Promise<Result<MemberCandidate[], ApiError>>;
  locked: ReadonlySet<string>;
  onToggle: (member: MemberCandidate, choose: boolean) => void;
  query?: string;
  /** The signed-in person, named "You" rather than by their own name. */
  self: string | undefined;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matters");
  const tSearch = useTranslations("search");
  const ui = useUiColors();
  const { end } = useSession();
  const loaded = use(load);

  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return <Text variant="error">{t("teamFailed")}</Text>;
  }
  const shown = loaded.value.filter((member) =>
    listRowMatches([member.name, member.email], query),
  );
  if (shown.length === 0) {
    return <Text variant="caption">{tSearch("noResultsTitle")}</Text>;
  }

  return (
    <View className="border-border bg-card rounded-xl border px-3">
      {shown.map((member, index) => {
        const isLocked = locked.has(member.userId);
        const isChosen = isLocked || chosen.has(member.userId);
        return (
          <Button
            accessibilityRole="checkbox"
            accessibilityState={{ checked: isChosen }}
            disabled={disabled || isLocked}
            key={member.userId}
            onPress={() => {
              onToggle(member, !isChosen);
            }}
            size="row"
            variant="ghost"
          >
            <View
              className={`flex-1 flex-row items-center gap-3 ${
                index === shown.length - 1 ? "" : "border-border border-b"
              }`}
            >
              <View className="min-w-0 flex-1 gap-0.5">
                <Text numberOfLines={1} variant="rowTitle">
                  {member.userId === self ? t("you") : member.name}
                </Text>
                <Text numberOfLines={1} variant="caption">
                  {member.email}
                </Text>
              </View>
              {isChosen ? (
                <CheckIcon
                  color={isLocked ? ui.mutedForeground : ui.foreground}
                  size={18}
                />
              ) : null}
            </View>
          </Button>
        );
      })}
    </View>
  );
};

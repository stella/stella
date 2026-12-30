import { useState } from "react";

import { Image, View } from "react-native";

import { Text } from "@stll/ui/text";

import { CircleUserRoundIcon } from "@/icons.gen";
import type { CurrentUserProfile } from "@/state/role";
import { useUiColors } from "@/theme";

const initialsOf = (user: CurrentUserProfile | null): string | null => {
  const source = user?.name?.trim() || user?.email?.trim() || "";
  if (source === "") {
    return null;
  }
  const parts = source.split(/\s+/u).filter(Boolean);
  const first = parts.at(0)?.[0] ?? "";
  const second = parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "";
  const result = `${first}${second}`.toUpperCase();
  return result === "" ? null : result;
};

/**
 * Circular user avatar matching web's `UserIdentityAvatar`: displays the
 * user's profile image when available, falling back cleanly to initials or
 * the outline person glyph.
 */
export const UserAvatar = ({
  size = 28,
  user,
}: {
  readonly size?: number | undefined;
  readonly user: CurrentUserProfile | null;
}) => {
  const ui = useUiColors();
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const uri = user?.image?.trim() || null;

  if (uri !== null && failedUri !== uri) {
    return (
      <Image
        onError={() => {
          setFailedUri(uri);
        }}
        source={{ uri }}
        style={{ borderRadius: size / 2, height: size, width: size }}
      />
    );
  }

  const initials = initialsOf(user);
  if (initials !== null) {
    return (
      <View
        className="bg-muted items-center justify-center rounded-full"
        style={{ height: size, width: size }}
      >
        <Text
          // The circle does not grow with the reader's text size.
          allowFontScaling={false}
          className="text-foreground font-semibold"
          style={{ fontSize: Math.round(size * 0.42), lineHeight: size }}
        >
          {initials}
        </Text>
      </View>
    );
  }

  return <CircleUserRoundIcon color={ui.mutedForeground} size={size * 0.78} />;
};

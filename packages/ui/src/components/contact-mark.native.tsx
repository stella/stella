import { BuildingIcon, UserIcon } from "lucide-react-native";
import { Text, View } from "react-native";
import { graphemeSegments } from "unicode-segmenter/grapheme";
import { useCSSVariable } from "uniwind";

import {
  CONTACT_MARK_RADIUS,
  type ContactMarkContract,
  contactMarkFontSize,
  contactMarkInitials,
  contactMarkTileColor,
} from "./contact-mark.shared";

export type { ContactMarkType } from "./contact-mark.shared";

const MUTED_FOREGROUND = "--color-muted-foreground";
const FOREGROUND = "--color-foreground";

const segment = (text: string) =>
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)
    : graphemeSegments(text);

/**
 * A contact's mark beside its name, as the web draws it: initials on a
 * neutral tile, a circle for a person and a rounded square for an
 * organization. Decorative: the name is always rendered next to it.
 */
export const ContactMark = ({
  type,
  name,
  locale,
  size = 24,
}: ContactMarkContract & { size?: number | undefined }) => {
  const [glyphColor, foreground] = useCSSVariable([
    MUTED_FOREGROUND,
    FOREGROUND,
  ]);
  const initials = contactMarkInitials({ type, name, locale, segment });
  const Glyph = type === "person" ? UserIcon : BuildingIcon;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        alignItems: "center",
        backgroundColor: contactMarkTileColor(foreground),
        borderRadius: size * (CONTACT_MARK_RADIUS[type] / 24),
        height: size,
        justifyContent: "center",
        width: size,
      }}
    >
      {initials === null ? (
        <Glyph
          color={typeof glyphColor === "string" ? glyphColor : "currentColor"}
          size={size * (14 / 24)}
        />
      ) : (
        <Text
          allowFontScaling={false}
          className="text-foreground"
          style={{
            fontSize: size * (contactMarkFontSize(initials, segment) / 24),
            fontWeight: "600",
          }}
        >
          {initials}
        </Text>
      )}
    </View>
  );
};

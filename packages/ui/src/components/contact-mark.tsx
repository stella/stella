import { BuildingIcon, UserIcon } from "../icons";
import { cn } from "../lib/utils";
import {
  CONTACT_MARK_FILL_OPACITY,
  CONTACT_MARK_RADIUS,
  type ContactMarkContract,
  contactMarkFontSize,
  contactMarkInitials,
} from "./contact-mark.shared";

export type { ContactMarkType } from "./contact-mark.shared";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const segment = (text: string) => graphemes.segment(text);

type ContactMarkProps = ContactMarkContract & {
  className?: string | undefined;
};

/**
 * A contact's mark beside its name: initials on a neutral tile, a circle for
 * a person and a rounded square for an organization. The shape carries the
 * type and the tile stays uncoloured, so it reads apart from a matter's
 * coloured tile and from a member's avatar. Decorative: the name it stands
 * for is always rendered next to it.
 */
export const ContactMark = ({
  type,
  name,
  locale,
  className,
}: ContactMarkProps) => {
  const initials = contactMarkInitials({ type, name, locale, segment });
  const Glyph = type === "person" ? UserIcon : BuildingIcon;
  return (
    <svg
      aria-hidden="true"
      className={cn("text-foreground size-6 shrink-0", className)}
      data-contact-type={type}
      data-slot="contact-mark"
      lang={locale}
      viewBox="0 0 24 24"
    >
      <rect
        fill="currentColor"
        fillOpacity={CONTACT_MARK_FILL_OPACITY}
        height={24}
        rx={CONTACT_MARK_RADIUS[type]}
        width={24}
      />
      {initials === null ? (
        <Glyph
          className="text-muted-foreground"
          height={14}
          width={14}
          x={5}
          y={5}
        />
      ) : (
        <text
          dominantBaseline="central"
          fill="currentColor"
          fontSize={contactMarkFontSize(initials, segment)}
          fontWeight={600}
          textAnchor="middle"
          x={12}
          y={12}
        >
          {initials}
        </text>
      )}
    </svg>
  );
};

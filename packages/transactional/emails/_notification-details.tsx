import { Section } from "../components/section";
import { Text } from "../components/text";
import type { SupportedLang } from "../i18n/translate";
import { notificationDetailLabel } from "../push/notification-details";
import type { NotificationDetails } from "../push/notification-details";
import { brand } from "./_shared";

/**
 * What a notification is about, one labelled line per detail. Renders
 * nothing when the organization keeps details out of emails. Values are
 * text children, so markup in a title is escaped, never rendered.
 */
export const NotificationDetailsBlock = ({
  details,
  lang,
}: {
  details: NotificationDetails;
  lang: SupportedLang;
}) =>
  details === null || details.length === 0 ? null : (
    <Section style={styles.details}>
      {details.map(({ field, value }) => (
        <Text key={field} style={styles.detail}>
          <span style={styles.label}>
            {notificationDetailLabel(lang, field)}:
          </span>{" "}
          {value}
        </Text>
      ))}
    </Section>
  );

const styles = {
  details: {
    backgroundColor: brand.backgroundCodeBlock,
    borderRadius: "8px",
    margin: "16px 0 0",
    padding: "12px 16px",
  },
  detail: {
    color: brand.textPrimary,
    fontSize: "14px",
    lineHeight: "20px",
    margin: "4px 0",
    overflowWrap: "anywhere",
  },
  label: {
    color: brand.textMuted,
  },
} satisfies Record<string, React.CSSProperties>;

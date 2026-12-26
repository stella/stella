import type { Translate } from "@/components/panel";
import { listedAttachments } from "@/lib/mail-snapshot";
import type { DraftCheck, MailAddress, MailSnapshot } from "@/types";

const ATTACHMENT_WORDS = [
  "attach",
  "attached",
  "attachment",
  "enclosed",
  "příloze",
  "priloze",
] as const;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;
/** Read as months only beside a day or a year: "Sept" alone is no date. */
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Jun",
  "Jul",
  "Aug",
  "Sept",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;
const RELATIVE_DAYS = ["Today", "Tomorrow"] as const;

/**
 * The most spaces between two parts of one date. Every repetition below has
 * a bound, so each start of a match costs the same however long the text is.
 */
const MAX_GAP = 8;
const SPACE = String.raw`[^\S\n]`;
const GAP = `${SPACE}{1,${MAX_GAP}}`;
const DAY = String.raw`\d{1,2}(?:st|nd|rd|th)?(?!\d)`;
const DAYS = String.raw`${DAY}(?:${SPACE}{0,${MAX_GAP}}[-–]${SPACE}{0,${MAX_GAP}}${DAY}|${GAP}(?:and|to)${GAP}${DAY})?`;
const YEAR = String.raw`\d{4}(?!\d)`;
const MONTH = String.raw`(?:(?:${MONTHS.join("|")})\b|(?:${SHORT_MONTHS.join("|")})\b\.?)`;
const WEEKDAY = `(?:${WEEKDAYS.join("|")})`;
const NUMERIC_DATE = String.raw`\d{4}-\d{1,2}-\d{1,2}\b|\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?\b`;

/**
 * Dates as a draft writes them, each with every part it names, so the longest
 * form comes first: "Friday, 8 January 2027", "January 8, 2027", "January
 * 2027", then a numeric date, and a month or weekday that stands alone.
 */
const DATE_PATTERN = new RegExp(
  [
    String.raw`\b(?:${WEEKDAY},?${GAP}(?:the${GAP})?)?(?:${[
      `${DAYS}${GAP}(?:of${GAP})?${MONTH}(?:,?${GAP}${YEAR})?`,
      `${MONTH}${GAP}${DAYS}(?:,?${GAP}${YEAR})?`,
      NUMERIC_DATE,
    ].join("|")})`,
    String.raw`\b${MONTH}${GAP}${YEAR}`,
    String.raw`\b(?:${[...MONTHS, ...WEEKDAYS, ...RELATIVE_DAYS].join("|")})\b`,
  ].join("|"),
  "giu",
);

const NUMBERED_PART_BEFORE = new RegExp(
  String.raw`\b(?:articles?|clauses?|items?|paragraphs?|points?|sections?)${GAP}$`,
  "iu",
);
/** Longer than any numbered part with its gap, so it never cuts into one. */
const NUMBERED_PART_WINDOW = 32;

/**
 * Whether a match that ends in "may" holds the verb: "we may", "clause 8 may
 * apply". Any other day beside it makes a date: one too many costs a look,
 * one missing costs a deadline.
 */
const isVerbMay = ({ 0: match, index, input }: RegExpExecArray): boolean =>
  match === "may" ||
  (/\d/u.test(match) &&
    match.toLowerCase().endsWith("may") &&
    NUMBERED_PART_BEFORE.test(
      input.slice(Math.max(0, index - NUMBERED_PART_WINDOW), index),
    ));

const sentenceSplitPattern = /(?<=[.!?])\s+/u;

const normalizeDomain = (email: string): string | null => {
  const domain = email.split("@").at(1)?.toLowerCase();
  return domain?.includes(".") ? domain : null;
};

const getExternalRecipients = ({
  recipients,
  userEmail,
}: {
  recipients: MailAddress[];
  userEmail: string | null;
}): MailAddress[] => {
  const userDomain = userEmail ? normalizeDomain(userEmail) : null;
  if (!userDomain) {
    return [];
  }

  return recipients.filter((recipient) => {
    const domain = normalizeDomain(recipient.email);
    return domain !== null && domain !== userDomain;
  });
};

/** Whether the text names an attachment ("attached", "enclosed", "v příloze"). */
const mentionsAttachment = (text: string): boolean => {
  const haystack = text.toLowerCase();
  return ATTACHMENT_WORDS.some((word) => haystack.includes(word));
};

export const hasAttachmentMention = (snapshot: MailSnapshot): boolean =>
  mentionsAttachment(`${snapshot.subject}\n${snapshot.bodyText}`);

export const extractQuestions = (snapshot: MailSnapshot): string[] =>
  snapshot.bodyText
    .split(sentenceSplitPattern)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.endsWith("?"))
    .slice(0, 5);

const MAX_DATES = 8;

/** The dates the text names, as written and in its order, first eight. */
const extractDates = (text: string): string[] => {
  const dates = new Set<string>();
  for (const match of text.matchAll(DATE_PATTERN)) {
    if (isVerbMay(match)) {
      continue;
    }
    dates.add(match[0]);
    if (dates.size === MAX_DATES) {
      break;
    }
  }
  return [...dates];
};

export const extractPotentialDates = (snapshot: MailSnapshot): string[] =>
  extractDates(snapshot.bodyText);

/**
 * What to look at before sending a drafted reply. The checks read the draft,
 * not the email it answers, and say nothing when nothing needs a look.
 *
 * - Recipients outside the user's domain are flagged only while composing,
 *   where the user chose them; a reply goes back to the person who wrote.
 * - A draft that names an attachment is flagged when the reply will carry
 *   no attached file: a reply from read mode never does, and an inline
 *   image does not count.
 * - Dates in the draft are listed so the user confirms them.
 */
export const runReplyChecks = ({
  draft,
  snapshot,
  t,
}: {
  draft: string;
  snapshot: MailSnapshot;
  t: Translate;
}): DraftCheck[] => {
  const checks: DraftCheck[] = [];

  if (snapshot.mode === "compose") {
    const externalRecipients = getExternalRecipients({
      recipients: [...snapshot.to, ...snapshot.cc, ...snapshot.bcc],
      userEmail: snapshot.userEmail,
    });
    if (externalRecipients.length > 0) {
      checks.push({
        description: externalRecipients
          .map((recipient) => recipient.email)
          .join(", "),
        title: t("externalRecipients"),
        type: "warning",
      });
    }
  }

  // An inline image is part of the body, not the file the draft names. A
  // draft whose attachments Outlook cannot list (before Mailbox 1.8) counts
  // as carrying none, so the reminder still shows.
  const replyHasAttachments =
    snapshot.mode === "compose" &&
    listedAttachments(snapshot).some((attachment) => !attachment.isInline);
  if (mentionsAttachment(draft) && !replyHasAttachments) {
    checks.push({
      description: t("draftMentionsAttachmentDescription"),
      title: t("draftMentionsAttachment"),
      type: "warning",
    });
  }

  const dates = extractDates(draft);
  if (dates.length > 0) {
    checks.push({
      description: dates.join(", "),
      title: t("draftDates"),
      type: "info",
    });
  }

  return checks;
};

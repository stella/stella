import { normalizeUnicode } from "@stll/text-normalize";

import { DRAFT_WORDS, withoutMarks } from "@/draft-words";
import { listedAttachments } from "@/lib/mail-snapshot";
import type { DraftCheck, MailAddress, MailSnapshot } from "@/types";

const LANGUAGES = Object.values(DRAFT_WORDS);
const { en, hu, lt } = DRAFT_WORDS;

/** Letters and digits of any script; `\b` knows only the Latin ones. */
const WORD_START = String.raw`(?<![\p{L}\p{M}\p{Nd}])`;
const WORD_END = String.raw`(?![\p{L}\p{M}\p{Nd}])`;

/**
 * The most spaces between two parts of one date. Also used between
 * the words of a phrase such as "pièce jointe".
 */
const MAX_GAP = 8;
const SPACE = String.raw`[^\S\n]`;
const GAP = `${SPACE}{1,${MAX_GAP}}`;

/**
 * These endings as one pattern that reads each shared beginning once. The
 * lists hold hundreds of words, and a plain "a|b|c" would try every one of
 * them at every word of the text.
 */
const anyEnding = (endings: readonly string[]): string => {
  const byLetter = new Map<string, string[]>();
  for (const ending of endings) {
    const letter = ending.slice(0, 1);
    if (letter !== "") {
      byLetter.set(letter, [
        ...(byLetter.get(letter) ?? []),
        ending.slice(letter.length),
      ]);
    }
  }
  if (byLetter.size === 0) {
    return "";
  }
  const branches = [...byLetter].map(([letter, rest]) => {
    if (letter === "*") {
      return String.raw`\p{L}*`;
    }
    const token = letter === " " ? GAP : letter;
    return token + anyEnding(rest);
  });
  return `(?:${branches.join("|")})${endings.includes("") ? "?" : ""}`;
};

/** One of these words, also written without its marks: "unora" for "února". */
const anyOf = (words: readonly string[]): string =>
  anyEnding(
    words.flatMap((word) => [
      word,
      normalizeUnicode(word, "NFD"),
      withoutMarks(word),
    ]),
  );

const ATTACHMENT_PATTERN = new RegExp(
  WORD_START +
    anyOf(LANGUAGES.flatMap(({ attachment }) => attachment)) +
    WORD_END,
  "iu",
);

/** The Latin comma and the Arabic one. */
const COMMA = "[,،]";
const MAYBE_GAP = `${SPACE}{0,${MAX_GAP}}`;
// Only a Hungarian ending belongs to the day. In "June 15-July 2"
// the hyphen instead separates two dates.
const HUNGARIAN_ENDING = anyOf([
  "án",
  "én",
  "jén",
  "ig",
  "áig",
  "éig",
  "jéig",
  "tól",
  "től",
  "ától",
  "étől",
  "jétől",
  "ra",
  "re",
  "ára",
  "ére",
  "jére",
  "i",
  "ai",
  "ei",
  "jei",
]);
const DAY_SUFFIX = String.raw`(?:st|nd|rd|th|er)${WORD_END}|\.?[ºª°]|-${HUNGARIAN_ENDING}${WORD_END}`;
/** "8", "8th", "1er", "1.º", Hungarian "8-án". */
const BARE_DAY = String.raw`\p{Nd}{1,2}(?!\p{Nd})(?:${DAY_SUFFIX})?`;
/** The same, and "8." where a month follows. */
const DAY = String.raw`\p{Nd}{1,2}(?!\p{Nd})(?:${DAY_SUFFIX}|\.)?`;
const DAY_LINK =
  "(?:and|to|a|až|do|i|und|bis|et|au|y|al|e|és|ja|kuni|ir|iki|un|līdz|و|إلى)";
const daysOf = (day: string): string =>
  `${day}(?:${MAYBE_GAP}[-–]${MAYBE_GAP}${day}|${GAP}${DAY_LINK}${GAP}${day})?`;
const DAYS = daysOf(DAY);
/** After the month a full stop ends the sentence, not the day. */
const LAST_DAYS = daysOf(BARE_DAY);
/** "2027", Lithuanian "2027 m.", Latvian "2027. gada". */
const YEAR = String.raw`\p{Nd}{4}(?!\p{Nd})`;
const YEAR_FIRST = String.raw`${YEAR}(?:\.?${GAP}(?:m\.|gada)|\.)?`;
const month = (languages: readonly (typeof LANGUAGES)[number][]): string =>
  `(?:${anyOf(languages.flatMap(({ shortMonths }) => shortMonths))}${WORD_END}\\.?|${anyOf(
    languages.flatMap(({ months }) => months),
  )}${WORD_END})`;
const ANY_MONTH = month(LANGUAGES);
/** The languages that write the day after its month: "január 8". */
const LEADING_MONTH = month([en, hu, lt]);
const WEEKDAY = anyOf(LANGUAGES.flatMap(({ weekdays }) => weekdays));
const DAY_NUMBER = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
const MONTH_NUMBER = String.raw`(?:0?[1-9]|1[0-2])`;
const NUMERIC_DATE = [
  // "2027. 01. 08." and "8. 1. 2027", also without the year.
  String.raw`\d{4}\.${MAYBE_GAP}${MONTH_NUMBER}\.${MAYBE_GAP}${DAY_NUMBER}(?!\d)`,
  String.raw`${DAY_NUMBER}\.${MAYBE_GAP}${MONTH_NUMBER}\.${MAYBE_GAP}(?:${YEAR}|\d{2})${WORD_END}`,
  String.raw`${DAY_NUMBER}\.${GAP}${MONTH_NUMBER}\.`,
  String.raw`\p{Nd}{4}-\p{Nd}{1,2}-\p{Nd}{1,2}${WORD_END}`,
  String.raw`\p{Nd}{1,2}\u200F?[./-]\p{Nd}{1,2}(?:\u200F?[./-]\p{Nd}{2,4})?${WORD_END}`,
].join("|");

/**
 * Dates as a draft writes them, each with every part it names, so the longest
 * form comes first: "Friday, 8 January 2027", "8 de enero de 2027", "2027.
 * január 8-án", "January 8, 2027", "January 2027", then a numeric date, and a
 * weekday that stands alone. A month alone counts in English only: elsewhere
 * too many of them are words of another language.
 */
const DATE_PATTERN = new RegExp(
  [
    String.raw`${WORD_START}(?:${WEEKDAY}${COMMA}?${GAP}(?:(?:the|le|el|den|dem|der)${GAP})?)?(?:${[
      `${YEAR_FIRST}${GAP}(?:${DAYS}${GAP}${ANY_MONTH}|${LEADING_MONTH}${GAP}${LAST_DAYS}(?:${GAP}d\\.)?)`,
      `${DAYS}(?:${GAP}|(?<=\\.))(?:(?:of|de)${GAP})?${ANY_MONTH}(?:(?:${COMMA}|${GAP}de)?${GAP}${YEAR})?`,
      `${LEADING_MONTH}${GAP}${LAST_DAYS}(?:${GAP}d\\.|${COMMA}?${GAP}${YEAR})?`,
      // Italian and Portuguese abbreviations that are also English verbs.
      `${DAYS}${GAP}(?:de${GAP})?(?:set|out)\\.?${GAP}(?:de${GAP})?${YEAR}`,
      NUMERIC_DATE,
    ].join("|")})`,
    `${WORD_START}${ANY_MONTH}${GAP}(?:de${GAP})?${YEAR}`,
    `${WORD_START}(?:${anyOf(en.months)}|${WEEKDAY}|${LANGUAGES.flatMap(
      ({ relativeDays }) =>
        relativeDays.flatMap((day) => [day, normalizeUnicode(day, "NFD")]),
    ).join("|")})${WORD_END}`,
  ].join("|"),
  "giu",
);

const NUMBERED_PART_BEFORE = new RegExp(
  String.raw`\b(?:articles?|clauses?|items?|paragraphs?|points?|sections?)${GAP}$`,
  "iu",
);
/** "la mañana", "Guten Morgen": the morning, not tomorrow. */
const MORNING_BEFORE = new RegExp(
  String.raw`(?:^|\P{L})(?:la|esta|cada|una|guten|am|jeden|diesen)${GAP}$`,
  "iu",
);
/** Longer than any word looked for before a match, with its gap. */
const BEFORE_WINDOW = 32;

/**
 * Whether a match is another word than a date. "May" is the verb in "we may"
 * and "clause 8 may apply"; any other day beside it makes a date: one too
 * many costs a look, one missing costs a deadline.
 */
const isAnotherWord = ({ 0: match, index, input }: RegExpExecArray) => {
  const before = input.slice(Math.max(0, index - BEFORE_WINDOW), index);
  const word = normalizeUnicode(match, "NFC").toLowerCase();
  if (word === "morgen" || word === "mañana") {
    return MORNING_BEFORE.test(before);
  }
  return (
    match === "may" ||
    (/\d/u.test(match) &&
      word.endsWith("may") &&
      NUMBERED_PART_BEFORE.test(before))
  );
};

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

/** Whether the text names an attachment ("attached", "v příloze", "anbei"). */
const mentionsAttachment = (text: string): boolean =>
  ATTACHMENT_PATTERN.test(
    normalizeUnicode(text, "NFC").replaceAll(/[\u064B-\u065F]/gu, ""),
  );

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
    if (isAnotherWord(match)) {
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
}: {
  draft: string;
  snapshot: MailSnapshot;
}): DraftCheck[] => {
  const checks: DraftCheck[] = [];

  if (snapshot.mode === "compose") {
    const externalRecipients = getExternalRecipients({
      recipients: [...snapshot.to, ...snapshot.cc, ...snapshot.bcc],
      userEmail: snapshot.userEmail,
    });
    if (externalRecipients.length > 0) {
      checks.push({
        emails: externalRecipients.map((recipient) => recipient.email),
        type: "external",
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
    checks.push({ type: "attachment" });
  }

  const dates = extractDates(draft);
  if (dates.length > 0) {
    checks.push({ dates, type: "dates" });
  }

  return checks;
};

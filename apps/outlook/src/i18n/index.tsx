import type { PropsWithChildren } from "react";

import { IntlProvider } from "use-intl";
import { createTranslator } from "use-intl/core";

import { getOfficeDisplayLanguage } from "@/lib/office";

const DEFAULT_OUTLOOK_LOCALE = "en";
const SUPPORTED_OUTLOOK_LOCALES = [DEFAULT_OUTLOOK_LOCALE] as const;
type OutlookLocale = (typeof SUPPORTED_OUTLOOK_LOCALES)[number];

export const resolveOutlookLocale = (
  candidates: readonly string[],
): OutlookLocale => {
  for (const candidate of candidates) {
    const language = candidate.toLowerCase().split(/[-_]/u).at(0);
    if (language === DEFAULT_OUTLOOK_LOCALE) {
      return language;
    }
  }
  return DEFAULT_OUTLOOK_LOCALE;
};

const outlookLocale = (): OutlookLocale => {
  const officeLanguage = getOfficeDisplayLanguage();
  const browserLanguages =
    typeof navigator === "undefined" ? [] : navigator.languages;
  return resolveOutlookLocale([
    ...(officeLanguage ? [officeLanguage] : []),
    ...browserLanguages,
  ]);
};

const messages = {
  outlook: {
    answersUse: "Answers use this email and the matter's documents",
    answersUseEmail: "Answers use this email",
    answersNotice:
      "Summaries, questions and drafts send this email's text to your organization's AI provider. Questions also send passages from the matter's documents. Check every answer before you rely on it.",
    answersNoticeEmail:
      "Summaries, questions and drafts send this email's text to your organization's AI provider. Check every answer before you rely on it.",
    answersNoticeTitle: "How answers are made",
    aiErrorFallback: "stella could not answer. Try again in a moment.",
    addToQuestion: "Add",
    answerReady: "The answer is ready",
    ask: "Ask",
    askLabel: "Ask about this email",
    attachmentReadError:
      "Outlook could not read all attachments. Update Outlook or reopen the add-in, then try again.",
    attachmentsUnread: "Outlook did not hand over the attachments",
    cancel: "Cancel",
    cannotBeFiled: "Cannot be filed from this Outlook",
    changeMatter: "Change",
    chooseMatter: "Choose",
    clearSearch: "Clear search",
    copied: "Copied",
    copiedToClipboard: "Copied to the clipboard",
    copy: "Copy",
    copyAgain: "Copy again",
    createInStella: "Create in stella",
    dialogOriginUnsupported:
      "This version of Outlook cannot open stella's secure sign-in window. Update Outlook, then reopen the add-in.",
    draftChanged:
      "This draft had changed, so nothing was done. Look at it and press again.",
    draftDates:
      "{count, plural, one {Date} other {Dates}} in the text: <dates>{list}</dates>",
    draftEmail: "Draft this email",
    draftEmailIntent: "Write this email.",
    draftLabel: "Draft",
    draftNoAttachment: "Mentions an attachment, none is attached",
    draftPlacementError: "The text was neither inserted nor copied",
    draftPlacementUnconfirmed:
      "Outlook did not say whether it inserted the text. Look at your draft before you insert it again.",
    draftReady: "The draft is ready",
    draftReply: "Draft reply",
    draftReplyIntent: "Write a reply that answers everything the email asks.",
    earlierDraftInserted:
      "An earlier version is already in your draft. Remove it there before you insert this one.",
    emailLoadError: "The email did not load",
    emailTooLarge: "It is too large for stella.",
    emailWithAttachments:
      "{count, plural, =0 {Email} one {Email and # attachment} other {Email and # attachments}}",
    enterDraftText: "Enter the text first.",
    enterQuestion: "Type a question about this email.",
    file: "File",
    fileNeedsNewerOutlook:
      "It does not hand over attachments. The email can be uploaded to the matter in stella. Summaries and drafts work here.",
    fileNeedsNewerOutlookTitle: "This version of Outlook is too old",
    filed: "Filed",
    filedWithAttachments: "Filed with its attachments",
    filedWithout:
      "{email}, <missing>without {count, plural, one {# picture} other {# pictures}}</missing>",
    filedWithoutDetail:
      "Not in the filed email: {names}. This Outlook does not hand over the original email, so stella put it together from its text and attachments.",
    filedWithoutTitle: "Pictures in the text are not included",
    filing: "Filing",
    finish: "Finish",
    goesOutside: "Goes outside your firm: <emails>{list}</emails>",
    insert: "Insert",
    inserted: "Inserted",
    itemMovedOn:
      "Outlook had already moved on to this email, so nothing was done.",
    loading: "Loading email",
    loadingMatters: "Loading matters",
    matter: "Matter",
    matterLoadError: "Matters did not load",
    matterSearch: "Search matters",
    matters: "Matters",
    moreActions: "More actions",
    noAnswer: "No answer came back",
    noEmail: "No email open",
    noFileColumn:
      "This matter has no file column. Add one in stella, then try again.",
    noMatter: "No matter chosen",
    noMatterMatches: "No matter matches “{query}”",
    noMatters: "No matters yet",
    notConfirmed: "Uploaded, not confirmed yet",
    notFiled: "This email was not filed",
    open: "Open",
    openAgain: "Open again",
    openAsReply: "Open as reply",
    openMatter: "Open matter",
    openStella: "Open stella",
    outlookSilent: "Outlook did not answer, so nothing was done. Try again.",
    placingDraft: "Outlook is taking the text.",
    ranOnYourComputer: "Ran on your computer · {harness}",
    recentMatters: "Recent matters",
    refresh: "Refresh",
    replyOpened: "Reply opened",
    showMoreMatters: "Show {count, number} more",
    signInCancelled:
      "The sign-in window was closed before signing in finished.",
    signInCta: "Sign in",
    signInDenied:
      "Access was not granted. Sign in again and allow access to continue.",
    signInFailedDescription:
      "stella could not complete sign-in. Try again in a moment.",
    signInOutsideOutlook: "Open stella from Outlook to sign in.",
    signInReason:
      "Attachments go too, and answers draw on the matter's documents.",
    signInTerms:
      "By continuing, you agree to our <terms>Terms of Service</terms>.",
    signInTitle: "File emails to their matter",
    signOut: "Sign out",
    sources: "Sources",
    subjectFallback: "(No subject)",
    suggested: "Suggested",
    suggestedMatter: "Suggested matter",
    summarize: "Summarize",
    thisDraft: "This draft",
    tryAgain: "Try again",
    withoutPictures:
      "Without {count, plural, one {# picture} other {# pictures}}",
    working: "Working on it",
  },
} as const;

export const translator = createTranslator({
  locale: DEFAULT_OUTLOOK_LOCALE,
  messages,
  namespace: "outlook",
});

export const OutlookIntlProvider = ({ children }: PropsWithChildren) => (
  <IntlProvider locale={outlookLocale()} messages={messages}>
    {children}
  </IntlProvider>
);

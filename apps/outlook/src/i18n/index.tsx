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
    aiDataNotice:
      "Summaries, questions and drafts send this email's text to your organization's AI provider. Questions also send passages from the matter's documents. Check every answer before you rely on it.",
    aiDataNoticeLabel: "How answers are made",
    aiErrorFallback: "stella could not answer. Try again in a moment.",
    aiUnavailable: "AI is unavailable right now",
    ask: "Ask",
    askLabel: "Ask about this email",
    askPlaceholder: "Ask about this email, or say what the reply should say",
    assistTitle: "Ask stella",
    attachmentCount:
      "{count, plural, one {# attachment} other {# attachments}}",
    attachmentReadError:
      "Outlook could not read all attachments. No email was saved. Update Outlook or reopen the add-in, then try again.",
    attachmentsSkipped: "Not included",
    cancel: "Cancel",
    changeMatter: "Change",
    checked: "Before you send",
    chooseMatter: "Matter",
    chooseMatterHint: "Pick the matter this email belongs to.",
    clearSearch: "Clear search",
    copied: "Copied",
    copiedToClipboard: "Copied to clipboard.",
    copy: "Copy",
    dialogOriginUnsupported:
      "This version of Outlook cannot open stella's secure sign-in window. Update Outlook, then reopen the add-in.",
    draftChanged:
      "This draft had changed, so nothing was done. Look at it and press again.",
    draftDates: "Dates in the draft",
    draftDefaultIntent: "Write a reply that answers everything the email asks.",
    draftLabel: "Draft",
    draftMentionsAttachment: "The draft mentions an attachment",
    draftMentionsAttachmentDescription:
      "Attach it to the reply before you send.",
    draftPlacementError: "Could not insert or copy the draft",
    draftPlacementUnconfirmed:
      "Outlook did not say whether it inserted the text. Look at your draft before you insert it again.",
    draftReply: "Draft reply",
    earlierDraftInserted:
      "An earlier version is already in your draft. Remove it there before you insert this one.",
    enterDraftText: "Enter the reply text first.",
    enterQuestion: "Type a question about this email.",
    emailTooLarge: "This email is too large to save to stella.",
    externalRecipients: "External recipients",
    fileAttachmentsUnreadable:
      "Outlook could not give stella this email's attachments, so it cannot be saved yet. Reopen the add-in and try again.",
    fileEmail: "File email",
    fileNeedsNewerOutlook:
      "This version of Outlook cannot give stella the email's attachments, so stella cannot save it from here. Upload the email to the matter in stella instead. Summaries and drafts still work.",
    fileUnavailable: "Cannot save this email here",
    filed: "Filed",
    filedWithAttachments: "Filed with its attachments",
    filedWithoutSomeAttachments: "Filed without some of its attachments",
    finishSaving: "Finish saving",
    groundedIn: "Answers draw on documents in <matter>{matterName}</matter>",
    groundedInEmailOnly:
      "Answers draw on this email only. Pick a matter to include its documents.",
    insertIntoDraft: "Insert into draft",
    insertIntoReply: "Insert into reply",
    insertedIntoDraft: "Inserted into draft.",
    itemMovedOn:
      "Outlook had already moved on to this email, so nothing was done.",
    loadError: "Could not load the Outlook item.",
    loading: "Loading email",
    loadingMatters: "Loading matters",
    matterLoadError: "Could not load matters",
    matterSearch: "Search matters",
    moreActions: "More actions",
    noBodyToSummarize: "This email has no text to summarize.",
    noFileColumn:
      "This matter has no file column. Add one in stella, then try again.",
    noMatterResults: "No matters matched.",
    noMatters: "You have no active matters in stella yet.",
    openSavedEmail: "Open in stella",
    openSource: "Open {title} in stella",
    openStella: "Open stella",
    openedReplyDraft: "Opened a reply draft.",
    outlookSilent: "Outlook did not answer, so nothing was done. Try again.",
    placingDraft: "Placing the reply text…",
    ranOnYourComputer: "Ran on your computer · {harness}",
    refresh: "Refresh",
    saveErrorFallback: "Could not save email",
    savingEmail: "Saving the email…",
    saveFailed: "Save failed",
    saveNotFinalized:
      "The email was uploaded but stella has not confirmed it yet. Try again to finish saving.",
    savedRebuilt:
      "Outlook could not provide the original message, so it was rebuilt from its fields; inline images are not included.",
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
      "Attachments go too, and replies draw on the matter's documents.",
    signInTerms:
      "By continuing, you agree to our <terms>Terms of Service</terms>.",
    signInTitle: "File emails to their matter",
    signOut: "Sign out",
    sources: "Sources",
    subjectFallback: "(No subject)",
    suggested: "Suggested",
    summarize: "Summarize",
    tryAgain: "Try again",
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

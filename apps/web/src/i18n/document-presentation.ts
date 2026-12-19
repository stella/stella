import type { QueryClient } from "@tanstack/react-query";
import { createIsomorphicFn } from "@tanstack/react-start";

import { resolveUiLocale } from "@stll/locales";

import {
  initializeRenderedLocale,
  loadLocaleMessages,
} from "@/i18n/i18n-store";
import type { LocaleMessages, SupportedLanguage } from "@/i18n/i18n-store";
import type { PresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { initializeBrowserPresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import { readRequestPresentationPrefs } from "@/lib/account/presentation-prefs/server";

export const loadClientDocumentPresentation = async (
  queryClient: QueryClient,
) =>
  await (
    await import("@/i18n/client-document-locale")
  ).loadClientDocumentPresentation(queryClient);

/** Restore the server snapshot before React hydrates the document. */
export const restoreHydratedDocumentPresentation = async (presentation: {
  locale: SupportedLanguage;
  prefs: PresentationPrefs;
}) => {
  const messages = await loadLocaleMessages(presentation.locale);
  initializeBrowserPresentationPrefs(presentation.prefs);
  initializeRenderedLocale({
    locale: presentation.locale,
    prefs: presentation.prefs,
    messages,
  });
};

export const documentPresentationSnapshot = (prefs: PresentationPrefs) => ({
  locale: resolveUiLocale(prefs.visitorLocale) ?? "en",
  prefs,
});

// Only static catalogs are shared, bounded by the supported locales. Replace
// the loading promise so it cannot retain the first request's async context.
const serverCatalogs = new Map<
  SupportedLanguage,
  LocaleMessages | Promise<LocaleMessages>
>();

const serverMessages = async (locale: SupportedLanguage) => {
  const cached = serverCatalogs.get(locale);
  if (cached !== undefined) {
    return await cached;
  }
  const loading = loadLocaleMessages(locale)
    .then((messages) => {
      serverCatalogs.set(locale, messages);
      return messages;
    })
    .catch((error: unknown) => {
      serverCatalogs.delete(locale);
      throw error;
    });
  serverCatalogs.set(locale, loading);
  return await loading;
};

// Public SSR is anonymous and must not render an identity-derived locale into
// a cacheable document. The browser resolves the profile after hydration.
export const loadServerDocumentPresentation = async (
  prefs: PresentationPrefs,
) => {
  const { locale } = documentPresentationSnapshot(prefs);
  const messages = await serverMessages(locale);
  initializeRenderedLocale({ locale, messages, prefs });
  return prefs;
};

export const loadDocumentPresentation = createIsomorphicFn()
  .client(loadClientDocumentPresentation)
  .server(
    async () =>
      await loadServerDocumentPresentation(readRequestPresentationPrefs()),
  );

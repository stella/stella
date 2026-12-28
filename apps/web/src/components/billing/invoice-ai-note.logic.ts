import type { InvoiceLanguage } from "@stll/api-contract";

import type { InvoiceActivity } from "@/lib/workspaces/queries/invoices";

// The invoice language can differ from the language of the editor.
const wording = {
  en: {
    both: "We used AI to help with document review and research on this matter.",
    work: "We used AI to help with work on this matter.",
    review: "We used AI to help with document review on this matter.",
    research: "We used AI to help with research on this matter.",
  },
  cs: {
    both: "V této věci jsme použili AI jako pomoc při kontrole dokumentů a rešerši.",
    work: "V této věci jsme použili AI jako pomoc při práci.",
    review: "V této věci jsme použili AI jako pomoc při kontrole dokumentů.",
    research: "V této věci jsme použili AI jako pomoc při rešerši.",
  },
  de: {
    both: "In dieser Angelegenheit haben wir KI zur Unterstützung bei der Dokumentenprüfung und Recherche eingesetzt.",
    work: "In dieser Angelegenheit haben wir KI zur Unterstützung bei der Arbeit eingesetzt.",
    review:
      "In dieser Angelegenheit haben wir KI zur Unterstützung bei der Dokumentenprüfung eingesetzt.",
    research:
      "In dieser Angelegenheit haben wir KI zur Unterstützung bei der Recherche eingesetzt.",
  },
  fr: {
    both: "Nous avons utilisé l’IA pour nous aider à analyser des documents et à effectuer des recherches dans ce dossier.",
    work: "Nous avons utilisé l’IA pour nous aider dans notre travail dans ce dossier.",
    review:
      "Nous avons utilisé l’IA pour nous aider à analyser des documents dans ce dossier.",
    research:
      "Nous avons utilisé l’IA pour nous aider à effectuer des recherches dans ce dossier.",
  },
  es: {
    both: "Usamos IA como apoyo para la revisión de documentos y la investigación en este asunto.",
    work: "Usamos IA como apoyo para el trabajo en este asunto.",
    review:
      "Usamos IA como apoyo para la revisión de documentos en este asunto.",
    research: "Usamos IA como apoyo para la investigación en este asunto.",
  },
  ar: {
    both: "استخدمنا الذكاء الاصطناعي للمساعدة في مراجعة المستندات والبحث في هذه القضية.",
    work: "استخدمنا الذكاء الاصطناعي للمساعدة في العمل في هذه القضية.",
    review:
      "استخدمنا الذكاء الاصطناعي للمساعدة في مراجعة المستندات في هذه القضية.",
    research: "استخدمنا الذكاء الاصطناعي للمساعدة في البحث في هذه القضية.",
  },
  et: {
    both: "Kasutasime selles asjas tehisintellekti abiks dokumentide läbivaatamisel ja uurimistöös.",
    work: "Kasutasime selles asjas tehisintellekti abiks töös.",
    review:
      "Kasutasime selles asjas tehisintellekti abiks dokumentide läbivaatamisel.",
    research: "Kasutasime selles asjas tehisintellekti abiks uurimistöös.",
  },
  hu: {
    both: "Ebben az ügyben mesterséges intelligenciát használtunk a dokumentumok áttekintésének és a kutatásnak támogatására.",
    work: "Ebben az ügyben mesterséges intelligenciát használtunk a munka támogatására.",
    review:
      "Ebben az ügyben mesterséges intelligenciát használtunk a dokumentumok áttekintésének támogatására.",
    research:
      "Ebben az ügyben mesterséges intelligenciát használtunk a kutatásnak támogatására.",
  },
  lt: {
    both: "Šioje byloje pasitelkėme DI, kad padėtų peržiūrėti dokumentus ir atlikti tyrimą.",
    work: "Šioje byloje pasitelkėme DI, kad padėtų atlikti darbus.",
    review: "Šioje byloje pasitelkėme DI, kad padėtų peržiūrėti dokumentus.",
    research: "Šioje byloje pasitelkėme DI, kad padėtų atlikti tyrimą.",
  },
  lv: {
    both: "Šajā lietā izmantojām MI, lai palīdzētu pārskatīt dokumentus un veikt izpēti.",
    work: "Šajā lietā izmantojām MI, lai palīdzētu veikt darbu.",
    review: "Šajā lietā izmantojām MI, lai palīdzētu pārskatīt dokumentus.",
    research: "Šajā lietā izmantojām MI, lai palīdzētu veikt izpēti.",
  },
  pl: {
    both: "W tej sprawie korzystaliśmy z AI jako wsparcia przy przeglądzie dokumentów i analizie.",
    work: "W tej sprawie korzystaliśmy z AI jako wsparcia w pracy.",
    review:
      "W tej sprawie korzystaliśmy z AI jako wsparcia przy przeglądzie dokumentów.",
    research: "W tej sprawie korzystaliśmy z AI jako wsparcia przy analizie.",
  },
  "pt-BR": {
    both: "Usamos IA para ajudar na revisão de documentos e na pesquisa neste caso.",
    work: "Usamos IA para ajudar no trabalho neste caso.",
    review: "Usamos IA para ajudar na revisão de documentos neste caso.",
    research: "Usamos IA para ajudar na pesquisa neste caso.",
  },
  sk: {
    both: "V tejto veci sme použili AI ako pomoc pri kontrole dokumentov a rešerši.",
    work: "V tejto veci sme použili AI ako pomoc pri práci.",
    review: "V tejto veci sme použili AI ako pomoc pri kontrole dokumentov.",
    research: "V tejto veci sme použili AI ako pomoc pri rešerši.",
  },
} satisfies Record<
  InvoiceLanguage,
  Record<"both" | "review" | "research" | "work", string>
>;

export const invoiceNote = (
  activity: InvoiceActivity,
  language: InvoiceLanguage,
) => {
  const words = wording[language];
  const review = activity.some((row) => row.purpose === "doc_review");
  const research = activity.some((row) => row.purpose === "case_law");
  if (review) {
    return research ? words.both : words.review;
  }
  return research ? words.research : words.work;
};

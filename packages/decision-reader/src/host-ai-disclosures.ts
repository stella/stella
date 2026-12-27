import { AI_DISCLOSURES } from "@stll/api-contract/ai-disclosure";
import type { AiDisclosureContext } from "@stll/api-contract/ai-disclosure";
import type { UiLocale } from "@stll/locales";

/** The contexts a host marks on its own surface, outside the shared reader. */
export type HostAiDisclosureContext = {
  [
    C in AiDisclosureContext
  ]: (typeof AI_DISCLOSURES)[C]["surface"] extends "desktop" ? C : never;
}[AiDisclosureContext];

/**
 * What a host's own surface tells a person about generated content, in every
 * UI locale. The English sentence is the one agents receive, so the two
 * cannot drift; a missing locale or context does not type-check. Only
 * `HostAiLabel` reads it, so no call site words a disclosure itself.
 */
export const HOST_AI_DISCLOSURES = {
  billingDrafts: {
    en: AI_DISCLOSURES.billingDrafts.text,
    ar: "مسودات الذكاء الاصطناعي اقتراحات يُنشئها stella من الإدخال الذي تراجعه وإدخالاتك السابقة في الملف القانوني، ومن إرشادات الفوترة في مؤسستك إن أضافتها. راجع كل إدخال قبل إنشائه.",
    cs: "Návrhy AI jsou doporučení, která stella vytváří z kontrolovaného záznamu, vašich dřívějších záznamů ve spisu a fakturačních pravidel kanceláře, pokud je přidala. Každý záznam před vytvořením zkontrolujte.",
    de: "KI-Entwürfe sind Vorschläge, die stella aus dem geprüften Eintrag, Ihren früheren Einträgen zur Akte und, sofern Ihre Kanzlei sie hinzugefügt hat, ihren Abrechnungsrichtlinien erstellt. Prüfen Sie jeden Eintrag, bevor Sie ihn anlegen.",
    es: "Las propuestas de IA son sugerencias que stella genera a partir del registro que revisas, tus registros anteriores del asunto y, si tu despacho las ha añadido, sus normas de facturación. Revisa cada registro antes de crearlo.",
    et: "AI kavandid on soovitused, mille stella loob ülevaadatavast kandest, teie varasematest kannetest selles toimikus ja teie organisatsiooni arveldusjuhistest, kui need on lisatud. Vaadake iga kanne enne loomist üle.",
    fr: "Les propositions d’IA sont des suggestions que stella génère à partir de l’entrée que vous vérifiez, de vos entrées précédentes sur le dossier et, si votre cabinet les a ajoutées, de ses règles de facturation. Vérifiez chaque entrée avant de la créer.",
    hu: "Az AI-javaslatok olyan ajánlások, amelyeket a stella az ellenőrzött bejegyzésből, az ügyben korábban rögzített bejegyzéseiből és – ha a szervezete hozzáadta őket – a számlázási irányelvekből készít. Létrehozás előtt ellenőrizzen minden bejegyzést.",
    it: "Le bozze AI sono suggerimenti che stella genera dalla registrazione che stai rivedendo, dalle tue registrazioni precedenti sulla pratica e, se lo studio le ha aggiunte, dalle sue linee guida di fatturazione. Rivedi ogni registrazione prima di crearla.",
    lt: "DI juodraščiai yra pasiūlymai, kuriuos stella sukuria pagal peržiūrimą įrašą, jūsų ankstesnius įrašus byloje ir, jei kontora jas pridėjo, jos atsiskaitymo gaires. Prieš kurdami peržiūrėkite kiekvieną įrašą.",
    lv: "AI melnraksti ir ieteikumi, ko stella izveido no pārskatāmā ieraksta, jūsu agrākajiem ierakstiem lietā un, ja jūsu organizācija tās ir pievienojusi, tās norēķinu vadlīnijām. Pirms izveides pārskatiet katru ierakstu.",
    pl: "Propozycje AI to sugestie, które stella tworzy na podstawie sprawdzanego wpisu, Twoich wcześniejszych wpisów w sprawie oraz zasad rozliczeń kancelarii, jeśli je dodała. Sprawdź każdy wpis przed jego utworzeniem.",
    "pt-BR":
      "As sugestões de IA são propostas que a stella gera a partir do lançamento que você está revisando, dos seus lançamentos anteriores no caso e, quando o escritório as adicionou, das regras de faturamento. Revise cada lançamento antes de criá-lo.",
    sk: "Návrhy AI sú odporúčania, ktoré stella vytvára z kontrolovaného záznamu, vašich skorších záznamov v spise a fakturačných pravidiel kancelárie, ak ich pridala. Každý záznam pred vytvorením skontrolujte.",
  },
} as const satisfies Record<
  HostAiDisclosureContext,
  Readonly<Record<UiLocale, string>>
>;

/** The bold line over a host disclosure, the reader catalogue's
 *  `aiDisclosure.title` in every UI locale. */
export const HOST_AI_DISCLOSURE_TITLES = {
  en: "Written by AI",
  cs: "Vytvořila AI",
  sk: "Vytvorila AI",
  de: "Von KI verfasst",
  es: "Redactado por IA",
  fr: "Rédigé par l’IA",
  it: "Scritto dall’AI",
  pl: "Tekst napisany przez AI",
  hu: "AI által írt szöveg",
  "pt-BR": "Escrito por IA",
  et: "AI kirjutatud",
  lt: "Parašė DI",
  lv: "AI rakstīts teksts",
  ar: "من كتابة الذكاء الاصطناعي",
} as const satisfies Readonly<Record<UiLocale, string>>;

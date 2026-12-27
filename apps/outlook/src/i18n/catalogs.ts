import type { UiLocale } from "@stll/locales";

import { outlook as ar } from "./langs/ar.json";
import { outlook as cs } from "./langs/cs.json";
import { outlook as de } from "./langs/de.json";
import { outlook as en } from "./langs/en.json";
import { outlook as es } from "./langs/es.json";
import { outlook as et } from "./langs/et.json";
import { outlook as fr } from "./langs/fr.json";
import { outlook as hu } from "./langs/hu.json";
import { outlook as it } from "./langs/it.json";
import { outlook as lt } from "./langs/lt.json";
import { outlook as lv } from "./langs/lv.json";
import { outlook as pl } from "./langs/pl.json";
import { outlook as ptBR } from "./langs/pt-BR.json";
import { outlook as sk } from "./langs/sk.json";

export type OutlookMessages = { outlook: typeof en };

/**
 * Every language stella ships, keyed by the one list in `@stll/locales`, so
 * the pane cannot gain or lose one alone. Each catalogue is typed by the
 * English one, so a missing key fails typecheck.
 *
 * Only the pane's part of a file is imported: the bundler puts a file imported
 * whole into the sign-in window's pages too (`sign-in-window.ts`).
 */
export const CATALOGS = {
  ar: { outlook: ar },
  cs: { outlook: cs },
  de: { outlook: de },
  en: { outlook: en },
  es: { outlook: es },
  et: { outlook: et },
  fr: { outlook: fr },
  hu: { outlook: hu },
  it: { outlook: it },
  lt: { outlook: lt },
  lv: { outlook: lv },
  pl: { outlook: pl },
  "pt-BR": { outlook: ptBR },
  sk: { outlook: sk },
} as const satisfies Record<UiLocale, OutlookMessages>;

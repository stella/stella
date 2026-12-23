// parser-output-unchanged: The BOE request interval applies only to the new host.
// parser-output-unchanged: Italian archive registration leaves existing sources and their publisher policies unchanged.
// parser-output-unchanged: The HUDOC publisher gate leaves the existing publishers' pacing policies unchanged.
// parser-output-unchanged: Polish VAT and KRS reserve new source-specific request slots. Existing case-law adapters keep their request budgets and parse the same payloads.
// parser-output-unchanged: the Finanční správa and Ministry of the Interior gate entries are new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the cz-ns-sbirka adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the br-tjdft adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the TST adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the ÚOHS adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the EU Publications Office gate paces one request per second; request timing only, parsed output is unchanged.
// parser-output-unchanged: the SÚIP gate entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the Czech ÚOOÚ gate interval changes pacing only; parsed output is unchanged.
// parser-output-unchanged: the Slovak ÚOOÚ gate entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the Companies House gate adds a pacing entry for a separate publisher; existing adapters still use their own entries.
// parser-output-unchanged: the GLEIF and FDIC gates add pacing entries for separate publishers; existing adapters still use their own entries.
// parser-output-unchanged: the EUREKA gate interval changes request timing only; other adapters still use their own entries, and parsed output is unchanged.
// parser-output-unchanged: a lookup from a URL to its gate for the capture script; adapters read their own entries as before, so parsed output is unchanged.
// parser-output-unchanged: the RIS gate gains request hours and a single connection; request timing only, parsed output is unchanged.
import { DAY_IN_MS } from "@stll/time";

/**
 * The hours a gate admits requests in, on the publisher's wall clock.
 * Saturdays, Sundays and national public holidays are open all day.
 */
export type PublisherRequestHours = {
  readonly timeZone: string;
  /** The hour the nightly window opens; it runs past midnight. */
  readonly opensAtHour: number;
  /** The hour the nightly window closes. */
  readonly closesAtHour: number;
  /** ISO 3166-1 alpha-2 country whose public holidays are open. */
  readonly holidayJurisdiction: string;
};

type PublisherGate = {
  /** Named in gate errors and logs; the publisher, not the adapter. */
  readonly publisher: string;
  /** Minimum gap between two requests to this publisher, in milliseconds. */
  readonly intervalMs: number;
  /**
   * The hosts this publisher serves from, as a request names them. A URL the
   * publisher hands back is only followed onto one of these; see
   * `publisher-target.ts`.
   */
  readonly hosts: readonly string[];
  /**
   * Domains whose every host is this publisher's, for one that redirects to
   * delivery hosts it names as it likes.
   */
  readonly domains?: readonly string[];
  /**
   * Opts the gate into adaptive pacing: `intervalMs` becomes a floor the gate
   * widens, up to this limit, while the publisher stops answering. Only a
   * checked case-law gate paces adaptively.
   */
  readonly adaptivePace?: { readonly maxIntervalMs: number };
  /**
   * One connection at a time across every process, only within these hours,
   * and a pause for all of its sources after a refusal. Such a gate admits
   * requests only through `withPublisherConnection`; the plain reservation
   * rejects it by type.
   */
  readonly exclusiveAccess?: {
    readonly hours: PublisherRequestHours;
    /** How long a refusal without a longer Retry-After pauses every source. */
    readonly refusalPauseMs: number;
  };
};

/**
 * A politeness floor, not a publisher statement.
 *
 * Two requests a second sustained is well under what any of these endpoints
 * has refused, and it is small enough that a loop which starts spinning costs
 * a number an operator can reason about instead of whatever the network
 * allows. A publisher that states a limit gets its own entry; a publisher
 * that agrees to an interval gets that interval verbatim.
 */
const POLITE_INTERVAL_MS = 500;

/**
 * The ceiling nalus.usoud.cz states to an over-quota client: "The maximum
 * allowed limit for automated scrapers is 5,000 requests per day."
 */
export const NALUS_DAILY_REQUEST_LIMIT = 5000;

/** The share of the stated NALUS limit this worker spends; the rest is margin. */
const NALUS_REQUEST_BUDGET_SHARE = 0.96;

/**
 * Every corpus publisher, with what one request to it costs in
 * waiting. Several adapters may name the same gate: one publisher serving ten
 * Austrian tribunals is one budget, not ten.
 */
export const PUBLISHER_GATES = {
  "gb-companies-house": {
    publisher: "Companies House",
    // The total API quota is 600 requests per five minutes. Leave at least
    // half available for standard profile and name requests sharing the key.
    intervalMs: 1000,
    hosts: ["api.company-information.service.gov.uk"],
  },
  /** 30 requests a minute across all workers. */
  gleif: {
    publisher: "GLEIF",
    intervalMs: 2000,
    hosts: ["api.gleif.org"],
  },
  /** FDIC BankFind: 20 requests a minute across all workers. */
  "us-fdic": {
    publisher: "FDIC",
    intervalMs: 3000,
    hosts: ["api.fdic.gov"],
  },
  /**
   * uoou.gov.cz states no limit. A full walk is about a thousand requests;
   * a 5 s gap keeps it under two hours across bounded runs.
   */
  "uoou-cz": { publisher: "ÚOOÚ", intervalMs: 5000, hosts: ["uoou.gov.cz"] },
  /**
   * dataprotection.gov.sk states no limit. A full walk is one index request
   * plus one per annual report, so a 5 s gap keeps it under two minutes.
   */
  "uoou-sk": {
    publisher: "ÚOOÚ SR",
    intervalMs: 5000,
    hosts: ["dataprotection.gov.sk"],
  },
  /**
   * suip.gov.cz states no limit; robots.txt only disallows its REST endpoints.
   * A full walk is about 120 requests.
   */
  "suip-cz": { publisher: "SÚIP", intervalMs: 5000, hosts: ["suip.gov.cz"] },
  /**
   * financnisprava.gov.cz states no limit; robots.txt disallows only search,
   * view-mode switches and form folders. A full walk of both pokyn series is
   * about 45 year pages and 450 documents; a 2 s gap keeps it near 16 minutes.
   */
  "financnisprava-cz": {
    publisher: "Finanční správa",
    intervalMs: 2000,
    hosts: ["financnisprava.gov.cz"],
  },
  /**
   * mv.gov.cz states no limit and its robots.txt disallows nothing. A listing
   * walk is one page; with full texts, one request per závěr.
   */
  "mv-cz": {
    publisher: "Ministerstvo vnitra",
    intervalMs: 5000,
    hosts: ["mv.gov.cz"],
  },
  "bfdi-de": {
    publisher: "BfDI",
    intervalMs: 30_000,
    hosts: ["www.bfdi.bund.de"],
  },
  "uohs-cz": { publisher: "ÚOHS", intervalMs: 1000, hosts: ["uohs.gov.cz"] },
  /**
   * jurisdf.tjdft.jus.br. The search answers `x-ratelimit-limit: 60` per
   * 60-second window; a gap of a little over a second keeps a window that
   * does not start on a request below that count.
   */
  "tjdft-jus-br": {
    publisher: "TJDFT",
    intervalMs: 1100,
    hosts: ["jurisdf.tjdft.jus.br"],
  },
  /**
   * The TST jurisprudence backend. It states no limit; one request a second
   * is politeness, and each answer can run to megabytes of full text.
   */
  "tst-jus-br": {
    publisher: "TST",
    intervalMs: 1000,
    hosts: ["jurisprudencia-backend2.tst.jus.br"],
  },
  "edpb-eu": {
    publisher: "European Data Protection Board",
    intervalMs: 1000,
    hosts: ["www.edpb.europa.eu"],
  },
  "commission-eu": {
    publisher: "European Commission archives",
    intervalMs: 1000,
    hosts: ["ec.europa.eu"],
  },
  /**
   * nalus.usoud.cz. 4,800 requests a day against the 5,000 the court allows,
   * and it redirects a client past the ceiling to a limit page rather than
   * refusing the request outright — see `cz-us-throttle.ts`.
   */
  "nalus-usoud": {
    publisher: "NALUS",
    intervalMs: Math.ceil(
      DAY_IN_MS / (NALUS_DAILY_REQUEST_LIMIT * NALUS_REQUEST_BUDGET_SHARE),
    ),
    hosts: ["nalus.usoud.cz"],
  },
  /** ris.bka.gv.at and data.bka.gv.at. */
  "ris-bka": {
    publisher: "RIS",
    intervalMs: 2000,
    hosts: ["data.bka.gv.at", "ogd.ris.bka.gv.at", "www.ris.bka.gv.at"],
    exclusiveAccess: {
      hours: {
        timeZone: "Europe/Vienna",
        opensAtHour: 20,
        closesAtHour: 5,
        holidayJurisdiction: "AT",
      },
      refusalPauseMs: 6 * 60 * 60 * 1000,
    },
  },
  /** findok.bmf.gv.at. */
  "findok-bmf": {
    publisher: "Findok",
    intervalMs: 1500,
    hosts: ["findok.bmf.gv.at"],
  },
  /**
   * sn.pl. A dozen requests in quick succession earned the upstream's 429
   * dressed as `{"error":"Brak tokenu"}`; the same pacing then answered
   * normally. A sustained request a second was still refused every few
   * minutes, each refusal clearing within one.
   */
  "sn-pl": {
    publisher: "Sąd Najwyższy",
    intervalMs: 1500,
    hosts: ["sn.pl"],
  },
  /** orzeczenia.uzp.gov.pl. */
  "uzp-pl": {
    publisher: "Urząd Zamówień Publicznych",
    intervalMs: 1000,
    hosts: ["orzeczenia.uzp.gov.pl"],
  },
  "boe-es": {
    publisher: "Agencia Estatal Boletín Oficial del Estado",
    intervalMs: 3000,
    hosts: ["www.boe.es"],
  },
  /** ipo.trybunal.gov.pl. */
  "corte-costituzionale-it": {
    publisher: "Corte costituzionale",
    intervalMs: 5000,
    hosts: ["dati.cortecostituzionale.it"],
  },
  "trybunal-pl": {
    publisher: "Trybunał Konstytucyjny",
    intervalMs: 1500,
    hosts: ["ipo.trybunal.gov.pl"],
  },
  /** A 2 s gap keeps WL2 under its 50,000-requests-per-day limit. */
  "wl2-mf-pl": {
    publisher: "Ministerstwo Finansów",
    intervalMs: 2000,
    hosts: ["wykazpodatnikowvat.mf.gov.pl"],
  },
  /** One enrichment request per second is a politeness budget. */
  "krs-pl": {
    publisher: "Krajowy Rejestr Sądowy",
    intervalMs: 1000,
    hosts: ["api-krs.ms.gov.pl"],
  },
  /** apiorzeczenia.wroclaw.sa.gov.pl, the common courts' judgments API. */
  "ms-gov-pl": {
    publisher: "Ministerstwo Sprawiedliwości",
    intervalMs: 1000,
    hosts: ["apiorzeczenia.wroclaw.sa.gov.pl"],
  },
  /** rozhodnuti.nsoud.cz. */
  "nsoud-cz": {
    publisher: "Nejvyšší soud",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["rozhodnuti.nsoud.cz"],
  },
  /**
   * The court's collection site, a separate server from its database. It
   * states no limit; one request a second is the pace a reader browsing the
   * archive keeps, and a full walk of about ten thousand entries is under
   * three hours.
   */
  "nsoud-sbirka-cz": {
    publisher: "Nejvyšší soud",
    intervalMs: 1000,
    hosts: ["sbirka.nsoud.cz"],
  },
  /**
   * The insolvency register's public web service and its document servlet.
   * Its operating terms let the Ministry block a user sending more than
   * 3,000 requests a day or 50 a minute; forty seconds apart is 2,160 a day.
   * Register lookups spend the rest through their own budget
   * (`lib/business-registries/isir-lookup-budget.ts`).
   */
  "isir-justice-cz": {
    publisher: "Ministerstvo spravedlnosti",
    intervalMs: 40_000,
    hosts: ["isir.justice.cz"],
  },
  /** NSS search portal and the court's original-document registry. */
  "nssoud-cz": {
    publisher: "Nejvyšší správní soud",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["vyhledavac.nssoud.cz", "www.nssoud.cz"],
  },
  /** rozhodnuti.justice.cz. */
  "justice-cz": {
    publisher: "Justice.cz",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["rozhodnuti.justice.cz"],
  },
  /** obcan.justice.sk. */
  "justice-sk": {
    publisher: "Justice.sk",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["obcan.justice.sk"],
  },
  "nsud-sk": {
    publisher: "Najvyšší súd SR",
    intervalMs: 2000,
    hosts: ["www.nsud.sk"],
  },
  "nssud-sk": {
    publisher: "Najvyšší správny súd SR",
    intervalMs: 2000,
    hosts: ["www.nssud.sk"],
  },
  /**
   * www.usoud.cz, the court's own site rather than its decision database:
   * the judge roster and the pages it links. A budget of its own because it
   * is a different host with a different limit, and one the roster import
   * would otherwise spend uncounted.
   */
  "usoud-cz": {
    publisher: "Ústavní soud",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["www.usoud.cz"],
  },
  /** www.ustavnysud.sk. */
  "ustavnysud-sk": {
    publisher: "Ústavný súd SR",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["www.ustavnysud.sk"],
  },
  /** www.saos.org.pl. */
  "saos-pl": {
    publisher: "SAOS",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["www.saos.org.pl"],
  },
  /**
   * huggingface.co and the CDN it redirects file reads to. Few requests: a
   * shard is a dozen ranged reads of a pinned file.
   */
  "huggingface-datasets": {
    publisher: "Hugging Face",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["huggingface.co"],
    domains: ["huggingface.co", "hf.co"],
  },
  /**
   * orzeczenia.uodo.gov.pl. Politeness, not a publisher statement: the portal
   * states no limit, and this keeps it under one request a second.
   */
  "uodo-gov-pl": {
    publisher: "Prezes UODO",
    intervalMs: 1000,
    hosts: ["orzeczenia.uodo.gov.pl"],
  },
  /**
   * decyzje.uokik.gov.pl. Politeness, not a publisher statement: the register
   * states no limit, and two seconds between requests keeps a crawl
   * sequential and slow.
   */
  "uokik-gov-pl": {
    publisher: "Prezes UOKiK",
    intervalMs: 2000,
    hosts: ["decyzje.uokik.gov.pl"],
  },
  "fcl-uk": {
    publisher: "Find Case Law",
    intervalMs: 500,
    hosts: ["caselaw.nationalarchives.gov.uk"],
  },
  /** eakta.birosag.hu. */
  "birosag-hu": {
    publisher: "Országos Bírósági Hivatal",
    intervalMs: POLITE_INTERVAL_MS,
    hosts: ["eakta.birosag.hu"],
  },
  /**
   * eureka.mf.gov.pl. The service states no limit, and under load it stops
   * answering rather than refusing. A one-second gap sustained for long
   * enough is more than it answers, so the floor is three seconds and the
   * adaptive pace widens it while requests go unanswered. A pl-kis crawl page
   * sends a listing and up to two requests for each of its ten rows within a
   * ten-minute page timeout; at the widest interval those 21 requests take
   * seven minutes, so a page still completes once the service answers.
   */
  "eureka-mf": {
    publisher: "EUREKA",
    intervalMs: 3000,
    hosts: ["eureka.mf.gov.pl"],
    adaptivePace: { maxIntervalMs: 20_000 },
  },
  "hudoc-echr": {
    publisher: "HUDOC",
    intervalMs: 3000,
    hosts: ["hudoc.echr.coe.int"],
  },
  /** The SPARQL endpoint and Cellar, and the portal that serves their pages. */
  "cellar-eu": {
    publisher: "EU Publications Office",
    intervalMs: 1000,
    hosts: ["publications.europa.eu", "eur-lex.europa.eu"],
  },
} as const satisfies Record<string, PublisherGate>;

export type PublisherGateId = keyof typeof PUBLISHER_GATES;

/** Gates that admit requests only through `withPublisherConnection`. */
export type ExclusivePublisherGateId = {
  [Id in PublisherGateId]: (typeof PUBLISHER_GATES)[Id] extends {
    exclusiveAccess: object;
  }
    ? Id
    : never;
}[PublisherGateId];

/** Gates a caller may reserve a slot on and send by itself. */
export type SharedPublisherGateId = Exclude<
  PublisherGateId,
  ExclusivePublisherGateId
>;

/** The exclusive access a gate enforces, if any. */
export const publisherExclusiveAccess = (
  gateId: PublisherGateId,
): PublisherGate["exclusiveAccess"] => {
  const gate: PublisherGate = PUBLISHER_GATES[gateId];
  return gate.exclusiveAccess;
};

export const isExclusivePublisherGate = (
  gateId: PublisherGateId,
): gateId is ExclusivePublisherGateId =>
  publisherExclusiveAccess(gateId) !== undefined;

/** The adaptive pacing a gate opted into, if any. */
export const publisherGatePaceLimit = (
  gateId: PublisherGateId,
): PublisherGate["adaptivePace"] => {
  const gate: PublisherGate = PUBLISHER_GATES[gateId];
  return gate.adaptivePace;
};

const isPublisherGateId = (value: string): value is PublisherGateId =>
  Object.hasOwn(PUBLISHER_GATES, value);

/** The gate of the publisher that serves a URL; undefined for any other host. */
export const publisherGateForUrl = ({
  host,
}: URL): PublisherGateId | undefined =>
  Object.keys(PUBLISHER_GATES)
    .filter(isPublisherGateId)
    .find((gateId) => {
      const { domains = [], hosts }: PublisherGate = PUBLISHER_GATES[gateId];
      return (
        hosts.includes(host) ||
        domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
      );
    });

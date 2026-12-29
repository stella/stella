/**
 * The catalogue of claims a German payment order names by number
 * (Hauptforderungs-Katalog), as the payment-order courts publish it:
 * https://www.mahngerichte.de/verzeichnisse/katalognummern/ (27 December 2026).
 * The names are the courts' own; numbers without a name are not assigned.
 */
export const CLAIM_CATALOGUE = {
  1: "Anzeigen in Zeitungen u.a.",
  2: "Ärztliche oder zahnärztliche Leistung",
  3: "Bürgschaft",
  4: "Darlehensrückzahlung",
  5: "Dienstleistungsvertrag",
  6: "Frachtkosten",
  7: "Geschäftsbesorgung durch Selbständige (z. B. Rechtsanwälte, Steuerberater)",
  8: "Handwerkerleistung",
  9: "Heimunterbringung",
  10: "Hotelkosten (z. B. Übernachtung, Verzehr, Getränke)",
  11: "Kaufvertrag",
  12: "Kontokorrentabrechnung",
  13: "Krankenhauskosten – Pflege/Behandlung –",
  14: "Lagerkosten",
  15: "Leasing/Mietkauf",
  16: "Lehrgangs-/Unterrichtskosten",
  17: "Miete für Geschäftsraum einschl. Nebenkosten",
  18: "Miete für Kraftfahrzeug",
  19: "Miete für Wohnraum einschl. Nebenkosten",
  20: "Mietnebenkosten – auch Renovierungskosten –",
  21: "Miete (sonstige)",
  22: "Mitgliedsbeitrag",
  23: "Pacht",
  24: "Rechtsanwalts-/Rechtsbeistandshonorar",
  25: "Rentenrückstände",
  26: "Reparaturleistung",
  27: "Rückgriff aus Versicherungsvertrag wegen Unfall/Vorfall",
  28: "Schadenersatz aus … -Vertrag",
  29: "Schadenersatz aus Unfall/Vorfall",
  30: "Scheck/Wechsel",
  31: "Scheck-/Wechselprovision (1/3 %)",
  32: "Scheck-/Wechselunkosten – Spesen/Protest –",
  33: "Schuldanerkenntnis",
  34: "Speditionskosten",
  35: "Tilgungs-/Zinsraten",
  36: "Überziehung des Bankkontos",
  37: "Ungerechtfertigte Bereicherung",
  38: "Unterhaltsrückstände",
  39: "Vergleich, außergerichtlicher",
  40: "Vermittlungs-/Maklerprovision",
  41: "Versicherungsprämie/-beitrag",
  42: "Versorgungsleistung – Strom, Wasser, Gas, Wärme –",
  43: "Warenlieferung/-en",
  44: "Werkvertrag/Werklieferungsvertrag",
  45: "Zeitungs-/Zeitschriftenbezug",
  46: "Zinsrückstände/Verzugszinsen",
  61: "Wahlleistungen bei stationärer Behandlung",
  70: "Kindertagesstättenbeitrag",
  75: "Reisevertrag",
  76: "Telekommunikationsleistungen",
  77: "Krankentransportkosten",
  78: "Tierärztliche Leistung",
  79: "Verpflegungskosten",
  80: "Rückgriff aus Bürgschaft oder Garantie",
  90: "Wohngeld/Hausgeld für Wohnungseigentümergemeinschaft",
  95: "Beiträge zur privaten Pflegeversicherung",
} as const;

export type ClaimNumber = keyof typeof CLAIM_CATALOGUE;

/** What a catalogue number obliges the application to add. */
export type ClaimRequirement =
  | "premises"
  | "contract-type"
  | "description"
  | "document-number"
  | "period"
  | "social-court";

/** From the notes in the catalogue and in the record layout (C20 to C22). */
export const CLAIM_REQUIREMENTS: Partial<
  Record<ClaimNumber, ClaimRequirement>
> = {
  17: "premises",
  19: "premises",
  20: "premises",
  28: "contract-type",
  36: "document-number",
  42: "document-number",
  61: "description",
  70: "period",
  90: "premises",
  95: "social-court",
};

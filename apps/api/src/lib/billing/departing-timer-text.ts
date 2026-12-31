import type { InvoiceLanguage } from "@stll/api-contract";

type DepartingTimerText = {
  /** The narrative of a timer that had none. */
  recordedTime: string;
  /** The day of the work, on an entry that stands on another one. It may reach
   *  the client's invoice, so it gives no reason; the audit has it. */
  dateWorked: (workedOn: string) => string;
};

/** What an entry made from a timer says, in the language it is billed in. */
export const DEPARTING_TIMER_TEXT = {
  ar: {
    recordedTime: "وقت مسجل",
    dateWorked: (workedOn) => `تاريخ العمل: ${workedOn}`,
  },
  cs: {
    recordedTime: "Zaznamenaný čas",
    dateWorked: (workedOn) => `Datum práce: ${workedOn}`,
  },
  de: {
    recordedTime: "Erfasste Zeit",
    dateWorked: (workedOn) => `Tag der Tätigkeit: ${workedOn}`,
  },
  en: {
    recordedTime: "Recorded time",
    dateWorked: (workedOn) => `Date worked: ${workedOn}`,
  },
  es: {
    recordedTime: "Tiempo registrado",
    dateWorked: (workedOn) => `Fecha del trabajo: ${workedOn}`,
  },
  et: {
    recordedTime: "Salvestatud aeg",
    dateWorked: (workedOn) => `Töö kuupäev: ${workedOn}`,
  },
  fr: {
    recordedTime: "Temps enregistré",
    dateWorked: (workedOn) => `Date du travail : ${workedOn}`,
  },
  hu: {
    recordedTime: "Rögzített idő",
    dateWorked: (workedOn) => `A munkavégzés napja: ${workedOn}`,
  },
  lt: {
    recordedTime: "Užfiksuotas laikas",
    dateWorked: (workedOn) => `Darbo data: ${workedOn}`,
  },
  lv: {
    recordedTime: "Reģistrētais laiks",
    dateWorked: (workedOn) => `Darba datums: ${workedOn}`,
  },
  pl: {
    recordedTime: "Zarejestrowany czas",
    dateWorked: (workedOn) => `Data pracy: ${workedOn}`,
  },
  "pt-BR": {
    recordedTime: "Tempo registrado",
    dateWorked: (workedOn) => `Data do trabalho: ${workedOn}`,
  },
  sk: {
    recordedTime: "Zaznamenaný čas",
    dateWorked: (workedOn) => `Dátum práce: ${workedOn}`,
  },
} as const satisfies Record<InvoiceLanguage, DepartingTimerText>;

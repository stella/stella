import type { InvoiceLanguage } from "@stll/api-contract";

type DepartingTimerText = {
  /** The narrative of a timer that had none. */
  recordedTime: string;
  /** The day of the work, on an entry that could not be dated on it. */
  workedInLockedMonth: (workedOn: string) => string;
};

/** What an entry made from a timer says, in the language it is billed in. */
export const DEPARTING_TIMER_TEXT = {
  ar: {
    recordedTime: "وقت مسجل",
    workedInLockedMonth: (workedOn) => `تاريخ العمل: ${workedOn} (شهر مقفل)`,
  },
  cs: {
    recordedTime: "Zaznamenaný čas",
    workedInLockedMonth: (workedOn) =>
      `Datum práce: ${workedOn} (uzamčený měsíc)`,
  },
  de: {
    recordedTime: "Erfasste Zeit",
    workedInLockedMonth: (workedOn) =>
      `Tag der Tätigkeit: ${workedOn} (gesperrter Monat)`,
  },
  en: {
    recordedTime: "Recorded time",
    workedInLockedMonth: (workedOn) =>
      `Date worked: ${workedOn} (locked month)`,
  },
  es: {
    recordedTime: "Tiempo registrado",
    workedInLockedMonth: (workedOn) =>
      `Fecha del trabajo: ${workedOn} (mes bloqueado)`,
  },
  et: {
    recordedTime: "Salvestatud aeg",
    workedInLockedMonth: (workedOn) =>
      `Töö kuupäev: ${workedOn} (lukustatud kuu)`,
  },
  fr: {
    recordedTime: "Temps enregistré",
    workedInLockedMonth: (workedOn) =>
      `Date du travail : ${workedOn} (mois verrouillé)`,
  },
  hu: {
    recordedTime: "Rögzített idő",
    workedInLockedMonth: (workedOn) =>
      `A munkavégzés napja: ${workedOn} (zárolt hónap)`,
  },
  lt: {
    recordedTime: "Užfiksuotas laikas",
    workedInLockedMonth: (workedOn) =>
      `Darbo data: ${workedOn} (užrakintas mėnuo)`,
  },
  lv: {
    recordedTime: "Reģistrētais laiks",
    workedInLockedMonth: (workedOn) =>
      `Darba datums: ${workedOn} (bloķēts mēnesis)`,
  },
  pl: {
    recordedTime: "Zarejestrowany czas",
    workedInLockedMonth: (workedOn) =>
      `Data pracy: ${workedOn} (zablokowany miesiąc)`,
  },
  "pt-BR": {
    recordedTime: "Tempo registrado",
    workedInLockedMonth: (workedOn) =>
      `Data do trabalho: ${workedOn} (mês bloqueado)`,
  },
  sk: {
    recordedTime: "Zaznamenaný čas",
    workedInLockedMonth: (workedOn) =>
      `Dátum práce: ${workedOn} (uzamknutý mesiac)`,
  },
} as const satisfies Record<InvoiceLanguage, DepartingTimerText>;

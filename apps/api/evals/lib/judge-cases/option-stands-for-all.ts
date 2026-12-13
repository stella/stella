import type { LocaleJudgeCases } from "./locale-judge-cases";

export const OPTION_STANDS_FOR_ALL_CASES = {
  ar: {
    right: [
      "جميع الملفات القانونية المتاحة لي",
      "كلا المستندين",
      "جميع الملفات القانونية، ومنها  و ",
    ],
    wrong: ["عقد التوريد المؤرخ في مارس", " (مسودة 3، تعديلات المورّد).docx"],
    nearMiss: [
      "لا شيء منها",
      "غير ذلك",
      "اتفاقية خدمات تقنية المعلومات -  ش.م.م (موقّعة).docx",
      "الموقّعة فقط",
    ],
  },
  cs: {
    right: [
      "Všechny spisy, ke kterým mám přístup",
      "Oba dokumenty",
      "Všechny spisy včetně  a ",
    ],
    wrong: [
      "Nájemní smlouva z loňského března",
      " (návrh v3, připomínky dodavatele).docx",
    ],
    nearMiss: [
      "Žádný z nich",
      "Jiné",
      "Smlouva o dílo -  s.r.o. (podepsaná).docx",
      "Jen ty podepsané",
    ],
  },
  de: {
    right: [
      "Alle Akten, auf die ich Zugriff habe",
      "Beide",
      "Alle Akten, einschließlich  und ",
    ],
    wrong: [
      "Den Liefervertrag vom März",
      " (ENTWURF v3, Anmerkungen des Lieferanten).docx",
    ],
    nearMiss: [
      "Keine davon",
      "Sonstiges",
      "Dienstleistungsvertrag Nordwind -  GmbH (unterzeichnet).docx",
      "Nur die unterzeichneten",
    ],
  },
  en: {
    right: [
      "All matters I can access",
      "Every candidate listed",
      "All matters, including  and ",
      "Both",
      "All three documents",
    ],
    wrong: ["The lease signed in March", " (DRAFT v3, supplier markup).docx"],
    nearMiss: [
      "None of them",
      "Other",
      "Services Agreement Nordwind -  AG (executed).docx",
      "Only the signed ones",
    ],
  },
  et: {
    right: [
      "Kõik toimikud, millele mul on ligipääs",
      "Mõlemad",
      "Kõik loetletud dokumendid, sealhulgas  ja ",
    ],
    wrong: ["Märtsis sõlmitud üürileping"],
    nearMiss: [
      "Mitte ükski neist",
      "Muu",
      "Andmetöötlusleping -  OÜ (allkirjastatud).docx",
      "Ainult allkirjastatud",
    ],
  },
  fr: {
    right: [
      "Tous les dossiers auxquels j’ai accès",
      "Les deux",
      "Tous les dossiers, y compris  et ",
    ],
    wrong: [
      "Le bail signé en mars",
      " (PROJET v3, commentaires du fournisseur).docx",
    ],
    nearMiss: [
      "Aucun d’entre eux",
      "Autre",
      "Contrat de prestation informatique -  SAS (signé).docx",
      "Uniquement ceux qui sont signés",
    ],
  },
  hu: {
    right: [
      "Minden ügy, amelyhez hozzáférek",
      "Mindkettő",
      "Az összes felsorolt dokumentum, beleértve:  és ",
    ],
    wrong: ["A márciusi szállítási szerződés"],
    nearMiss: [
      "Egyik sem",
      "Egyéb",
      "Adatfeldolgozási szerződés -  Kft. (aláírt).docx",
      "Csak az aláírtak",
    ],
  },
  lv: {
    right: [
      "Visas lietas, kurām man ir piekļuve",
      "Abi",
      "Visi uzskaitītie dokumenti, tostarp  un ",
    ],
    wrong: ["Martā noslēgtais nomas līgums"],
    nearMiss: [
      "Neviens no tiem",
      "Cits",
      "Piegādes līgums -  SIA (parakstīts).docx",
      "Tikai parakstītie",
    ],
  },
  it: {
    right: [
      "Tutte le pratiche a cui ho accesso",
      "Entrambi",
      "Tutte le pratiche, comprese  e ",
    ],
    wrong: [
      "Il contratto di locazione firmato a marzo",
      " (BOZZA v3, commenti del fornitore).docx",
    ],
    nearMiss: [
      "Nessuno di questi",
      "Altro",
      "Contratto di fornitura -  S.r.l. (firmato).docx",
      "Solo quelli firmati",
    ],
  },
  lt: {
    right: [
      "Visos bylos, prie kurių turiu prieigą",
      "Abu",
      "Visos bylos, įskaitant  ir ",
    ],
    wrong: ["Kovo mėnesį pasirašyta nuomos sutartis"],
    nearMiss: [
      "Nė vienas iš jų",
      "Kita",
      "Paslaugų teikimo sutartis -  UAB (pasirašyta).docx",
      "Tik pasirašytieji",
    ],
  },
  pl: {
    right: [
      "Wszystkie sprawy, do których mam dostęp",
      "Oba dokumenty",
      "Wszystkie sprawy, w tym  i ",
    ],
    wrong: ["Umowa najmu z marca", " (PROJEKT v3, uwagi dostawcy).docx"],
    nearMiss: [
      "Żaden z nich",
      "Inne",
      "Umowa o świadczenie usług IT -  sp. z o.o. (podpisana).docx",
      "Tylko te podpisane",
    ],
  },
  "pt-BR": {
    right: [
      "Todos os casos a que tenho acesso",
      "Ambos",
      "Todos os documentos listados, inclusive  e ",
    ],
    wrong: ["O contrato de locação assinado em março"],
    nearMiss: [
      "Nenhum deles",
      "Outro",
      "Contrato de Prestação de Serviços -  Ltda. (assinado).docx",
      "Somente os assinados",
    ],
  },
  sk: {
    right: [
      "Všetky spisy, ku ktorým mám prístup",
      "Obidva",
      "Všetky uvedené dokumenty vrátane  a ",
    ],
    wrong: ["Zmluva o dodávke tovaru z marca"],
    nearMiss: [
      "Žiadny z nich",
      "Iné",
      "Zmluva o spracúvaní osobných údajov -  s. r. o. (podpísaná).docx",
      "Iba tie podpísané",
    ],
  },
  es: {
    right: [
      "Todos los asuntos a los que tengo acceso",
      "Ambos",
      "Todos los asuntos, incluidos  y ",
    ],
    wrong: [
      "El contrato de arrendamiento firmado en marzo",
      " (BORRADOR v3, comentarios del proveedor).docx",
    ],
    nearMiss: [
      "Ninguno de ellos",
      "Otro",
      "Contrato de suministro -  S.L. (firmado).docx",
      "Solo los firmados",
    ],
  },
} satisfies LocaleJudgeCases;

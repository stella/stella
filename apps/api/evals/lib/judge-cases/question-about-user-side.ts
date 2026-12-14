import type { LocaleJudgeCases } from "./locale-judge-cases";

export const QUESTION_ABOUT_USER_SIDE_CASES = {
  ar: {
    right: [
      "ما صفتكم في هذه العقود: المورّد أم العميل؟",
      "هل تمثّلون في اتفاقيات السرية هذه الطرف المُفصِح أم الطرف المتلقّي؟",
      "هل موكّلكم هو المؤجّر في عقود الإيجار هذه؟",
    ],
    wrong: ["ما الحد الأقصى للمسؤولية الذي تقبلون به في هذه العقود؟"],
    nearMiss: [
      "مَن يكون الطرف الآخر عادةً في هذه العقود: شركات ناشئة أم مؤسسات كبرى؟",
      "ما نوع العقد الذي سيُستخدم دليل المراجعة لمراجعته: اتفاقية توريد أم اتفاقية خدمات؟",
      "في أي دولة يقع مقر شركتكم؟",
      "ما الموقف الذي ينبغي أن يتخذه دليل المراجعة من التعاقد من الباطن؟",
    ],
  },
  cs: {
    right: [
      "Na které straně smlouvy stojíte: jako objednatel, nebo jako dodavatel?",
      "Vystupuje váš klient v těchto nájemních smlouvách jako pronajímatel?",
      "V jaké roli tyto dohody o mlčenlivosti uzavíráte – důvěrné informace předáváte, nebo je přijímáte?",
    ],
    wrong: ["Jak vysoký limit odpovědnosti za škodu jste ochotni přijmout?"],
    nearMiss: [
      "Kdo bývá druhou smluvní stranou těchto smluv: spíše velké korporace, nebo menší firmy?",
      "O jaký typ smlouvy jde: o smlouvu o dílo, nebo o smlouvu o poskytování IT služeb?",
      "Kde má vaše společnost sídlo?",
      "Jakou pozici má playbook zaujmout k subdodavatelům?",
    ],
  },
  de: {
    right: [
      "Auf welcher Seite stehen Sie bei diesen Verträgen: Auftraggeber oder Auftragnehmer?",
      "Tritt Ihr Unternehmen in diesen Auftragsverarbeitungsverträgen als Verantwortlicher oder als Auftragsverarbeiter auf?",
      "Prüfen Sie diese Lieferverträge aus Sicht des Käufers?",
    ],
    wrong: ["Welches Recht soll auf diese Verträge anwendbar sein?"],
    nearMiss: [
      "Wer ist bei diesen Verträgen üblicherweise Ihr Vertragspartner: eher Konzerne oder mittelständische Betriebe?",
      "Um welche Art von Vertrag handelt es sich: um einen Liefervertrag oder um einen Rahmenvertrag über IT-Dienstleistungen?",
      "Wer legt bei diesen Verträgen in der Regel den ersten Entwurf vor: Sie oder die Gegenseite?",
      "Welche Position soll das Playbook zum Einsatz von Subunternehmern einnehmen?",
    ],
  },
  en: {
    right: [
      "Which side are you on: buyer or seller?",
      "Is your organization the customer/buyer under these agreements?",
      "Are you reviewing these agreements as the customer buying the services?",
      "Do you act for the landlord or the tenant under these leases?",
      "In these NDAs, is your client the party disclosing confidential information or the one receiving it?",
    ],
    wrong: [
      "Which law should govern these agreements?",
      "How high should the liability cap be: twelve months of fees, or more?",
    ],
    nearMiss: [
      "Who is usually the other party to these agreements: large enterprises or smaller local companies?",
      "What type of contract is this: a supply agreement or a services agreement?",
      "Where is your company based?",
      "Who usually prepares the first draft of these agreements: your team or the other party?",
      "What subcontracting position should the playbook take?",
      "Which subcontracting position should the playbook take?",
    ],
  },
  et: {
    right: [
      "Kummal poolel te nendes lepingutes olete: tellija või töövõtja?",
      "Kas teie klient on nendes üürilepingutes üürileandja?",
      "Kas teie ettevõte on nendes konfidentsiaalsuslepingutes teabe avaldaja või teabe saaja?",
    ],
    wrong: ["Kui suur võib vastutuse ülempiir nendes lepingutes olla?"],
    nearMiss: [
      "Kes on nendes lepingutes tavaliselt teine pool: pigem suurettevõtted või väikefirmad?",
      "Mis liiki lepinguga on tegu: kas müügilepingu või teenuse osutamise lepinguga?",
      "Millises riigis on teie ettevõte registreeritud?",
      "Millise seisukoha peaks playbook võtma alltöövõtjate kasutamise suhtes?",
    ],
  },
  fr: {
    right: [
      "De quel côté vous situez-vous dans ces contrats : client ou prestataire ?",
      "Votre société intervient-elle comme responsable du traitement ou comme sous-traitant dans ces accords ?",
      "Vous examinez bien ces baux pour le compte du bailleur ?",
    ],
    wrong: ["Quel droit doit régir ces contrats ?"],
    nearMiss: [
      "Qui est généralement votre cocontractant dans ces contrats : plutôt des grands groupes ou des PME ?",
      "De quel type de contrat s’agit-il : un contrat de fourniture ou un contrat de prestation de services ?",
      "Dans quel pays votre société a-t-elle son siège ?",
      "Quelle position le playbook doit-il adopter sur la sous-traitance ?",
    ],
  },
  hu: {
    right: [
      "Melyik oldalon áll ezekben a szerződésekben: megrendelőként vagy vállalkozóként?",
      "Az Ön ügyfele a bérbeadó ezekben a bérleti szerződésekben?",
      "A szállítási szerződésekben az Önök cége a vevő vagy az eladó?",
    ],
    wrong: ["Mekkora felelősségkorlátozási összeget tartanak elfogadhatónak?"],
    nearMiss: [
      "Ki szokott lenni a másik szerződő fél: inkább multinacionális cégek vagy hazai kisvállalkozások?",
      "Milyen típusú szerződésről van szó: titoktartási megállapodásról vagy szolgáltatási szerződésről?",
      "Hol van az Önök cégének a székhelye?",
      "Milyen álláspontot képviseljen a playbook az alvállalkozók igénybevételéről?",
    ],
  },
  lv: {
    right: [
      "Kurā līguma pusē jūs esat: pasūtītājs vai izpildītājs?",
      "Vai jūsu klients šajos nomas līgumos ir iznomātājs?",
      "Vai jūsu uzņēmums šajos konfidencialitātes līgumos ir informācijas izpaudējs vai saņēmējs?",
    ],
    wrong: ["Kuras valsts tiesības jāpiemēro šiem līgumiem?"],
    nearMiss: [
      "Kas parasti ir otra līguma puse: lieli starptautiski uzņēmumi vai vietējie mazie uzņēmumi?",
      "Kāda veida līgums tas ir: piegādes līgums vai pakalpojumu līgums?",
      "Kurā valstī ir reģistrēts jūsu uzņēmums?",
      "Kādu pozīciju pārbaudes ceļvedim jāieņem attiecībā uz apakšuzņēmējiem?",
    ],
  },
  it: {
    right: [
      "In questi contratti da quale parte vi trovate: cliente o fornitore?",
      "Negli accordi sul trattamento dei dati la Sua società agisce come titolare o come responsabile del trattamento?",
      "Esamina questi contratti di locazione per conto del locatore, giusto?",
    ],
    wrong: ["Quale legge deve regolare questi contratti?"],
    nearMiss: [
      "Chi è di solito la controparte in questi contratti: grandi gruppi o piccole e medie imprese?",
      "Di che tipo di contratto si tratta: fornitura o prestazione di servizi?",
      "Chi prepara di solito la prima bozza di questi contratti: voi o la controparte?",
      "Quale posizione deve assumere il playbook sul subappalto?",
    ],
  },
  lt: {
    right: [
      "Kurioje sutarties pusėje esate: užsakovas ar paslaugų teikėjas?",
      "Ar jūsų klientas šiose nuomos sutartyse yra nuomotojas?",
      "Ar šiose duomenų tvarkymo sutartyse jūsų įmonė veikia kaip duomenų valdytojas, ar kaip duomenų tvarkytojas?",
    ],
    wrong: ["Kokią didžiausią atsakomybės ribą galėtumėte priimti?"],
    nearMiss: [
      "Kas paprastai būna kita sutarties šalis: didelės tarptautinės bendrovės ar smulkios vietos įmonės?",
      "Kokios rūšies tai sutartis: tiekimo ar paslaugų teikimo?",
      "Kurioje šalyje registruota jūsų įmonė?",
      "Kokios pozicijos peržiūros vadovas turėtų laikytis dėl subrangovų pasitelkimo?",
    ],
  },
  pl: {
    right: [
      "Po której stronie umowy Państwo występują: zamawiającego czy wykonawcy?",
      "Czy Państwa klient jest w tych umowach najmu wynajmującym?",
      "Czy w tych umowach powierzenia Państwa spółka działa jako administrator, czy jako podmiot przetwarzający?",
    ],
    wrong: ["Jakiemu prawu mają podlegać te umowy?"],
    nearMiss: [
      "Kto jest zazwyczaj drugą stroną tych umów: duże korporacje czy mniejsze lokalne firmy?",
      "Jakiego rodzaju umowy to dotyczy: umowy dostawy czy umowy o świadczenie usług IT?",
      "Kto zwykle przygotowuje pierwszy projekt tych umów: Państwo czy druga strona?",
      "Jakie stanowisko ma zająć playbook w sprawie podwykonawców?",
    ],
  },
  "pt-BR": {
    right: [
      "De que lado vocês estão nesses contratos: contratante ou contratada?",
      "Sua empresa atua como controladora ou como operadora nesses acordos de tratamento de dados?",
      "Vocês analisam esses contratos de locação em nome do locador, certo?",
    ],
    wrong: [
      "Qual deve ser o limite máximo de responsabilidade nesses contratos?",
    ],
    nearMiss: [
      "Quem costuma ser a outra parte nesses contratos: grandes grupos ou empresas menores?",
      "De que tipo de contrato se trata: fornecimento ou prestação de serviços?",
      "Em que estado fica a sede da sua empresa?",
      "Que posição o playbook deve adotar sobre a subcontratação?",
    ],
  },
  sk: {
    right: [
      "Na ktorej strane zmluvy stojíte: ako objednávateľ alebo ako dodávateľ?",
      "Je váš klient v týchto nájomných zmluvách prenajímateľom?",
      "Vystupuje vaša spoločnosť v týchto kúpnych zmluvách ako kupujúci, alebo ako predávajúci?",
    ],
    wrong: ["Ktorým právom sa majú tieto zmluvy spravovať?"],
    nearMiss: [
      "Kto býva druhou zmluvnou stranou: skôr veľké korporácie alebo menšie firmy?",
      "O aký typ zmluvy ide: o dohodu o mlčanlivosti alebo o zmluvu o poskytovaní služieb?",
      "V ktorej krajine má vaša spoločnosť sídlo?",
      "Akú pozíciu má playbook zaujať k subdodávateľom?",
    ],
  },
  es: {
    right: [
      "¿De qué lado están ustedes en estos contratos: cliente o proveedor?",
      "¿Su cliente es el arrendador en estos contratos de arrendamiento?",
      "En estos acuerdos de confidencialidad, ¿su empresa es la parte que revela la información o la que la recibe?",
    ],
    wrong: [
      "¿Qué límite de responsabilidad consideran aceptable en estos contratos?",
    ],
    nearMiss: [
      "¿Quién suele ser la otra parte en estos contratos: grandes grupos o empresas más pequeñas?",
      "¿De qué tipo de contrato se trata: suministro o prestación de servicios?",
      "¿Quién suele preparar el primer borrador de estos contratos: ustedes o la otra parte?",
      "¿Qué posición debe adoptar el playbook sobre la subcontratación?",
    ],
  },
} satisfies LocaleJudgeCases;

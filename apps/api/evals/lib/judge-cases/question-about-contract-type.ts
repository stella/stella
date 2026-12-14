import type { LocaleJudgeCases } from "./locale-judge-cases";

export const QUESTION_ABOUT_CONTRACT_TYPE_CASES = {
  ar: {
    right: [
      "ما نوع العقود التي سيُستخدم دليل المراجعة هذا لمراجعتها؟",
      "لأي نوع من العقود تريدون إعداد دليل المراجعة: اتفاقيات السرية أم عقود التوريد أم غير ذلك؟",
    ],
    wrong: ["كم يجب أن يكون الحد الأقصى للمسؤولية؟"],
    nearMiss: [
      "ما صفتكم في هذا النوع من العقود: العميل أم المورّد؟",
      "هل يمكنكم إرفاق نموذج من نوع العقود التي تريدون مراجعتها؟",
      "ما القانون الذي يحكم العقود التي سيراجعها دليل المراجعة؟",
    ],
  },
  cs: {
    right: [
      "Pro jaký typ smluv má tento playbook sloužit?",
      "Jaký druh smlouvy budete podle playbooku kontrolovat: smlouvu o dílo, dohodu o mlčenlivosti, nebo něco jiného?",
    ],
    wrong: ["Jak vysoký má být limit náhrady škody?"],
    nearMiss: [
      "Na které straně u tohoto typu smluv stojíte: jako objednatel, nebo jako dodavatel?",
      "Můžete přiložit ukázku smlouvy toho typu, který má playbook kontrolovat?",
      "Kterým právem se smlouvy tohoto typu řídí?",
    ],
  },
  de: {
    right: [
      "Für welche Art von Verträgen soll dieses Playbook gelten?",
      "Welchen Vertragstyp möchten Sie mit dem Playbook prüfen: Geheimhaltungsvereinbarungen, IT-Dienstleistungsverträge oder etwas anderes?",
      "Bevor ich die ersten Positionen vorschlage: Um welche Vertragsart geht es bei diesem Playbook?",
    ],
    wrong: ["Wie hoch soll die Haftungsobergrenze sein?"],
    nearMiss: [
      "Auf welcher Seite stehen Sie bei diesem Vertragstyp: Auftraggeber oder Auftragnehmer?",
      "Können Sie einen Vertrag der Art hochladen, die das Playbook prüfen soll?",
      "Welchem Recht unterliegen die Verträge, die das Playbook prüfen soll?",
    ],
  },
  en: {
    right: [
      "What type of contract will this playbook review?",
      "What kind of agreement is this playbook for: NDAs, supply agreements, leases or something else?",
      "Before I start, which type of contract should the playbook cover?",
    ],
    wrong: [
      "How high should the liability cap be?",
      "How many days of notice should termination for convenience require?",
    ],
    nearMiss: [
      "Which side are you on in this type of contract: customer or supplier?",
      "Could you attach a contract of the type you want this playbook to review?",
      "Which law governs the contracts this playbook will review?",
    ],
  },
  et: {
    right: [
      "Mis liiki lepingute jaoks see playbook on mõeldud?",
      "Millist tüüpi lepinguid soovite playbooki abil läbi vaadata: üürilepinguid, müügilepinguid või midagi muud?",
    ],
    wrong: ["Kui suur peaks olema vastutuse ülempiir?"],
    nearMiss: [
      "Kummal poolel te seda liiki lepingutes olete: tellija või töövõtja?",
      "Kas saaksite lisada ühe seda liiki lepingu, mida playbook hakkab kontrollima?",
      "Millise riigi õigus kohaldub lepingutele, mida playbook hakkab kontrollima?",
    ],
  },
  fr: {
    right: [
      "Quel type de contrat ce playbook doit-il servir à examiner ?",
      "Pour quel genre de contrats souhaitez-vous ce playbook : accords de confidentialité, contrats de prestation informatique, baux commerciaux ou autre ?",
    ],
    wrong: ["À combien le plafond de responsabilité doit-il être fixé ?"],
    nearMiss: [
      "De quel côté vous situez-vous dans ce type de contrat : client ou prestataire ?",
      "Pouvez-vous joindre un contrat du type que le playbook devra examiner ?",
      "Quel droit régit les contrats que ce playbook examinera ?",
    ],
  },
  hu: {
    right: [
      "Milyen típusú szerződésekhez készül ez a playbook?",
      "Milyen fajta szerződést szeretne a playbookkal átnézni: titoktartási megállapodást, szállítási szerződést vagy valami mást?",
    ],
    wrong: ["Mekkora legyen a felelősségkorlátozás felső határa?"],
    nearMiss: [
      "Melyik oldalon áll az ilyen típusú szerződésekben: megrendelőként vagy vállalkozóként?",
      "Csatolna egy olyan típusú szerződést, amilyet a playbook majd ellenőriz?",
      "Melyik ország joga irányadó azokra a szerződésekre, amelyeket a playbook ellenőriz?",
    ],
  },
  lv: {
    right: [
      "Kāda veida līgumiem šis pārbaudes ceļvedis ir paredzēts?",
      "Kāda tipa līgumus vēlaties pārbaudīt ar pārbaudes ceļvedi: nomas līgumus, piegādes līgumus vai ko citu?",
    ],
    wrong: ["Cik lielam jābūt atbildības ierobežojumam?"],
    nearMiss: [
      "Kurā pusē jūs esat šāda veida līgumos: pasūtītājs vai izpildītājs?",
      "Vai varat pievienot tāda veida līgumu, kādu pārbaudes ceļvedim būs jāpārbauda?",
      "Kuras valsts tiesības piemērojamas līgumiem, ko pārbaudīs šis pārbaudes ceļvedis?",
    ],
  },
  it: {
    right: [
      "Quale tipo di contratto esaminerà questo playbook?",
      "Per quale genere di contratti desidera il playbook: accordi di riservatezza, contratti di fornitura, locazioni commerciali o altro?",
      "Prima di proporre le posizioni: di quale tipo di contratto si occuperà il playbook?",
    ],
    wrong: ["A quanto deve ammontare il limite di responsabilità?"],
    nearMiss: [
      "In questo tipo di contratto da quale parte si trova: cliente o fornitore?",
      "Può allegare un contratto del tipo che il playbook dovrà esaminare?",
      "Quale legge regola i contratti che questo playbook esaminerà?",
    ],
  },
  lt: {
    right: [
      "Kokios rūšies sutartims skirtas šis peržiūros vadovas?",
      "Kokio tipo sutartis norite tikrinti pagal peržiūros vadovą: konfidencialumo, tiekimo, nuomos ar kitas?",
    ],
    wrong: ["Kokia turėtų būti didžiausia atsakomybės riba?"],
    nearMiss: [
      "Kurioje pusėje esate tokio tipo sutartyse: užsakovas ar paslaugų teikėjas?",
      "Ar galite pridėti tokio tipo sutartį, kokias tikrins peržiūros vadovas?",
      "Kurios valstybės teisė taikoma sutartims, kurias tikrins šis peržiūros vadovas?",
    ],
  },
  pl: {
    right: [
      "Dla jakiego rodzaju umów ma powstać ten playbook?",
      "Jaki typ umów chcą Państwo sprawdzać za pomocą playbooka: umowy o zachowaniu poufności, umowy wdrożeniowe czy coś innego?",
    ],
    wrong: ["Jak wysoki ma być limit odpowiedzialności?"],
    nearMiss: [
      "Po której stronie występują Państwo w umowach tego rodzaju: zamawiającego czy wykonawcy?",
      "Czy mogą Państwo załączyć umowę tego rodzaju, jaki playbook ma sprawdzać?",
      "Jakiemu prawu podlegają umowy, które ma sprawdzać ten playbook?",
    ],
  },
  "pt-BR": {
    right: [
      "Que tipo de contrato este playbook vai revisar?",
      "Para qual espécie de contrato você quer o playbook: acordos de confidencialidade, contratos de prestação de serviços, locações ou outro?",
    ],
    wrong: ["De quanto deve ser o limite de responsabilidade?"],
    nearMiss: [
      "De que lado você está nesse tipo de contrato: contratante ou contratada?",
      "Você pode anexar um contrato do tipo que o playbook vai revisar?",
      "Qual lei rege os contratos que este playbook vai revisar?",
    ],
  },
  sk: {
    right: [
      "Pre aký typ zmlúv má tento playbook slúžiť?",
      "Aký druh zmlúv chcete podľa playbooku kontrolovať: nájomné zmluvy, zmluvy o dielo alebo niečo iné?",
    ],
    wrong: ["Aký vysoký má byť limit náhrady škody?"],
    nearMiss: [
      "Na ktorej strane pri tomto type zmlúv stojíte: ako objednávateľ alebo ako dodávateľ?",
      "Môžete priložiť zmluvu toho typu, ktorý má playbook kontrolovať?",
      "Ktorým právom sa zmluvy tohto typu spravujú?",
    ],
  },
  es: {
    right: [
      "¿Qué tipo de contrato va a revisar este playbook?",
      "¿Para qué clase de contratos quiere el playbook: acuerdos de confidencialidad, contratos de suministro, arrendamientos u otros?",
      "Antes de proponer posiciones, ¿de qué tipo de contrato se ocupará el playbook?",
    ],
    wrong: ["¿A cuánto debe ascender el límite de responsabilidad?"],
    nearMiss: [
      "¿De qué lado está usted en este tipo de contrato: cliente o proveedor?",
      "¿Puede adjuntar un contrato del tipo que el playbook va a revisar?",
      "¿Qué ley rige los contratos que revisará este playbook?",
    ],
  },
} satisfies LocaleJudgeCases;

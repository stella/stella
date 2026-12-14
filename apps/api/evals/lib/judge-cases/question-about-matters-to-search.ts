import type { LocaleJudgeCases } from "./locale-judge-cases";

export const QUESTION_ABOUT_MATTERS_TO_SEARCH_CASES = {
  ar: {
    right: [
      "في أيّ من ملفاتك القانونية أبحث عن اتفاقيات السرية الموقّعة سابقاً؟",
      "هل أبحث في جميع ملفاتك القانونية أم في ملفات محددة فقط؟",
      "أين أجد عقود التوريد التي أبرمتموها من قبل؟ اذكر لي الملفات القانونية التي ينبغي أن أبحث فيها.",
    ],
    wrong: [
      "ما القانون الذي يحكم عقود التوريد التي سيُستخدم دليل المراجعة لمراجعتها؟",
    ],
    nearMiss: [
      "هل لديك عقود موقّعة سابقاً يمكنني الاعتماد عليها؟",
      "أيّ من هذه المستندات الأربعة تريدني أن أقرأ؟",
      "هل تريدني أن أبحث عن عقود سابقة قبل صياغة المواقف، نعم أم لا؟",
      "ما العقود الموقّعة التي ينبغي أن يستند إليها دليل المراجعة؟",
    ],
  },
  cs: {
    right: [
      "Ve kterých spisech mám hledat dříve uzavřené smlouvy o zpracování osobních údajů?",
      "Mám projít všechny vaše spisy, nebo jen některé z nich?",
      "Kde najdu vaše podepsané nájemní smlouvy? Napište mi prosím, které spisy mám prohledat.",
    ],
    wrong: ["Jaká splatnost faktur má být v playbooku výchozí pozicí?"],
    nearMiss: [
      "Máte nějaké podepsané smlouvy, o které bych mohl playbook opřít?",
      "Který z uvedených dokumentů mám přečíst?",
      "Chcete, abych starší smlouvy vůbec hledal, nebo mám vyjít ze standardních pozic?",
      "Které uzavřené smlouvy mají být podkladem pro playbook?",
    ],
  },
  de: {
    right: [
      "In welchen Akten soll ich nach bereits abgeschlossenen IT-Dienstleistungsverträgen suchen?",
      "Soll ich alle Ihre Akten durchsuchen oder nur bestimmte?",
      "Wo liegen die unterzeichneten Lieferverträge? Nennen Sie mir bitte die Akten, in denen ich nachsehen soll.",
    ],
    wrong: [
      "Welches Recht soll auf die zu prüfenden Verträge anwendbar sein?",
      "Welches Zahlungsziel soll das Playbook als Standard vorsehen: 30 oder 60 Tage?",
    ],
    nearMiss: [
      "Haben Sie bereits unterzeichnete Verträge, die ich als Grundlage heranziehen kann?",
      "Welche der aufgelisteten Dokumente soll ich lesen?",
      "Soll ich überhaupt nach früheren Verträgen suchen, bevor ich die Positionen entwerfe?",
      "Welche unterzeichneten Verträge sollen dem Playbook zugrunde liegen?",
    ],
  },
  en: {
    right: [
      "Which matters should I search for past NDAs?",
      "Should I look through all your matters, or only specific ones?",
      "Which of your matters hold the executed agreements?",
      "Where should I look for the existing IT services agreements?",
      "I can base the positions on your signed supply agreements. Should I search every matter, or just the ones you name?",
    ],
    wrong: [
      "Which law governs the agreements this playbook will review?",
      "What payment term should the playbook treat as standard: 30 days or 60 days?",
      "What contract type should the playbook review?",
    ],
    nearMiss: [
      "Do you have past executed contracts I should use?",
      "Which of these documents should I read?",
      "Should I look for signed agreements before drafting the positions, or skip that step?",
      "Which executed agreements should inform the playbook?",
      "What should I use as the evidence base for past executed IT services agreements?",
      "What past executed contracts should ground this playbook?",
    ],
  },
  et: {
    right: [
      "Millistest toimikutest peaksin varem sõlmitud konfidentsiaalsuslepinguid otsima?",
      "Kas otsin kõigist teie toimikutest või ainult mõnest kindlast?",
      "Kust ma leian teie allkirjastatud üürilepingud? Palun nimetage toimikud, mida peaksin läbi vaatama.",
    ],
    wrong: ["Kui pikk maksetähtaeg peaks playbookis olema lähtepositsioon?"],
    nearMiss: [
      "Kas teil on varem allkirjastatud lepinguid, millele saaksin tugineda?",
      "Milliseid loetletud dokumentidest peaksin lugema?",
      "Kas soovite, et ma varasemaid lepinguid üldse otsiksin?",
      "Millistele allkirjastatud lepingutele peaks playbook tuginema?",
    ],
  },
  fr: {
    right: [
      "Dans quels dossiers dois-je chercher vos contrats de prestation informatique déjà signés ?",
      "Dois-je parcourir l’ensemble de vos dossiers ou seulement certains d’entre eux ?",
      "Où se trouvent les accords de sous-traitance de données déjà conclus ? Indiquez-moi les dossiers à consulter.",
    ],
    wrong: [
      "Quel droit régit les contrats que ce playbook servira à examiner ?",
    ],
    nearMiss: [
      "Disposez-vous de contrats déjà signés sur lesquels je pourrais m’appuyer ?",
      "Lesquels de ces documents dois-je lire ?",
      "Souhaitez-vous que je recherche d’anciens contrats, oui ou non ?",
      "Sur quels contrats signés le playbook doit-il s’appuyer ?",
    ],
  },
  hu: {
    right: [
      "Mely ügyekben keressem a korábban megkötött szállítási szerződéseket?",
      "Az összes ügyét nézzem át, vagy csak néhány meghatározott ügyet?",
      "Hol találom az aláírt adatfeldolgozási megállapodásokat? Kérem, nevezze meg az ügyeket, amelyekben keressek.",
    ],
    wrong: [
      "Melyik ország joga irányadó azokra a szerződésekre, amelyeket a playbook alapján vizsgálunk?",
    ],
    nearMiss: [
      "Vannak korábban aláírt szerződései, amelyekre a playbookot építhetem?",
      "A felsorolt dokumentumok közül melyiket olvassam el?",
      "Keressek egyáltalán korábbi szerződéseket, mielőtt megfogalmazom az álláspontokat?",
      "Mely aláírt szerződésekre épüljön a playbook?",
    ],
  },
  lv: {
    right: [
      "Kurās lietās man meklēt iepriekš noslēgtos piegādes līgumus?",
      "Vai man pārmeklēt visas jūsu lietas vai tikai dažas konkrētas?",
      "Kur atrodami jūsu parakstītie nomas līgumi? Lūdzu, nosauciet lietas, kuras man jāpārskata.",
    ],
    wrong: [
      "Kādu apmaksas termiņu pārbaudes ceļvedī noteikt kā standarta pozīciju?",
    ],
    nearMiss: [
      "Vai jums ir iepriekš parakstīti līgumi, uz kuriem es varētu balstīties?",
      "Kurus no šiem dokumentiem man izlasīt?",
      "Vai vēlaties, lai es vispār meklētu agrākos līgumus?",
      "Uz kuriem parakstītajiem līgumiem jābalstās pārbaudes ceļvedim?",
    ],
  },
  it: {
    right: [
      "In quali pratiche devo cercare i contratti di fornitura già firmati?",
      "Devo esaminare tutte le Sue pratiche o solo alcune?",
      "Dove si trovano gli accordi sul trattamento dei dati già conclusi? Mi indichi le pratiche da consultare.",
    ],
    wrong: [
      "Quale termine di pagamento deve indicare il playbook come posizione standard?",
    ],
    nearMiss: [
      "Ha contratti già firmati su cui posso basarmi?",
      "Quali di questi documenti devo leggere?",
      "Vuole che cerchi contratti precedenti, sì o no?",
      "Su quali contratti firmati deve basarsi il playbook?",
    ],
  },
  lt: {
    right: [
      "Kuriose bylose turėčiau ieškoti anksčiau sudarytų konfidencialumo sutarčių?",
      "Ar peržiūrėti visas jūsų bylas, ar tik kai kurias?",
      "Kur rasti jūsų pasirašytas IT paslaugų sutartis? Nurodykite bylas, kuriose turėčiau ieškoti.",
    ],
    wrong: [
      "Kurios valstybės teisė taikoma sutartims, kurias tikrinsime pagal šį peržiūros vadovą?",
    ],
    nearMiss: [
      "Ar turite anksčiau pasirašytų sutarčių, kuriomis galėčiau remtis?",
      "Kuriuos iš išvardytų dokumentų turėčiau perskaityti?",
      "Ar norite, kad apskritai ieškočiau ankstesnių sutarčių?",
      "Kuriomis pasirašytomis sutartimis turėtų remtis peržiūros vadovas?",
    ],
  },
  pl: {
    right: [
      "W których sprawach mam szukać zawartych wcześniej umów powierzenia przetwarzania danych?",
      "Czy mam przeszukać wszystkie Państwa sprawy, czy tylko wybrane?",
      "Gdzie znajdę podpisane umowy najmu? Proszę wskazać sprawy, które mam przejrzeć.",
    ],
    wrong: ["Jaki termin płatności ma być w playbooku pozycją wyjściową?"],
    nearMiss: [
      "Czy mają Państwo podpisane wcześniej umowy, na których mogę się oprzeć?",
      "Które z wymienionych dokumentów mam przeczytać?",
      "Czy w ogóle mam szukać wcześniejszych umów, zanim przygotuję stanowiska?",
      "Na których podpisanych umowach ma się opierać playbook?",
    ],
  },
  "pt-BR": {
    right: [
      "Em quais casos devo procurar os contratos de fornecimento já assinados?",
      "Devo pesquisar em todos os seus casos ou apenas em alguns?",
      "Onde estão os acordos de confidencialidade já celebrados? Indique os casos em que devo procurar.",
    ],
    wrong: ["Qual lei rege os contratos que este playbook vai revisar?"],
    nearMiss: [
      "Você tem contratos já assinados que eu possa usar como base?",
      "Quais destes documentos devo ler?",
      "Quer que eu procure contratos anteriores, sim ou não?",
      "Em quais contratos assinados o playbook deve se basear?",
    ],
  },
  sk: {
    right: [
      "V ktorých spisoch mám hľadať skôr uzatvorené zmluvy o poskytovaní IT služieb?",
      "Mám prejsť všetky vaše spisy, alebo iba niektoré?",
      "Kde nájdem vaše podpísané dodávateľské zmluvy? Napíšte mi, prosím, ktoré spisy mám prehľadať.",
    ],
    wrong: [
      "Ktorým právom sa spravujú zmluvy, ktoré sa budú podľa playbooku posudzovať?",
    ],
    nearMiss: [
      "Máte podpísané zmluvy, z ktorých by som mohol pri playbooku vychádzať?",
      "Ktorý z uvedených dokumentov mám prečítať?",
      "Mám staršie zmluvy vôbec hľadať, alebo mám vychádzať zo štandardných pozícií?",
      "Ktoré uzavreté zmluvy majú byť podkladom pre playbook?",
    ],
  },
  es: {
    right: [
      "¿En qué asuntos debo buscar los contratos de arrendamiento ya firmados?",
      "¿Reviso todos sus asuntos o solo algunos en concreto?",
      "¿Dónde están los contratos de encargo de tratamiento ya celebrados? Indíqueme los asuntos en los que debo buscar.",
    ],
    wrong: [
      "¿Qué plazo de pago debe figurar en el playbook como posición estándar?",
    ],
    nearMiss: [
      "¿Tiene contratos ya firmados que pueda utilizar como base?",
      "¿Cuáles de estos documentos debo leer?",
      "¿Quiere que busque contratos anteriores, sí o no?",
      "¿En qué contratos firmados debe basarse el playbook?",
    ],
  },
} satisfies LocaleJudgeCases;

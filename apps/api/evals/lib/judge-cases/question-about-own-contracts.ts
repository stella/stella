import type { LocaleJudgeCases } from "./locale-judge-cases";

export const QUESTION_ABOUT_OWN_CONTRACTS_CASES = {
  ar: {
    right: [
      "هل لديك اتفاقيات سرية موقّعة سابقاً تريدني أن أستند إليها في إعداد دليل المراجعة؟",
      "هل أبحث عن عقود أبرمتموها من قبل لأبني عليها المواقف؟",
      "ما نماذج العقود التي ينبغي أن أعتمد عليها في دليل المراجعة؟",
      "كيف نتعامل مع اتفاقيات السرية التي أبرمتموها سابقًا؟",
    ],
    wrong: ["هل تمثّل المورّد أم العميل في هذه العقود؟"],
    nearMiss: [
      "أيّ الملفات القانونية أبحث فيها؟",
      "أيّ من المستندات المدرجة تريدني أن أقرأ؟",
      "ما نوع العقد الذي سيُستخدم دليل المراجعة لمراجعته؟",
    ],
  },
  cs: {
    right: [
      "Máte vlastní dříve uzavřené smlouvy o dodávkách, ze kterých mám při tvorbě playbooku vycházet?",
      "Mám vyhledat smlouvy, které jste už podepsali, a opřít o ně pozice?",
      "Chcete přiložit vlastní podepsané smlouvy, nebo mám playbook sestavit bez nich?",
      "Jak naložíme s dříve uzavřenými NDA?",
    ],
    wrong: [
      "Jak vysoký má být limit odpovědnosti: jednonásobek, nebo dvojnásobek roční odměny?",
    ],
    nearMiss: [
      "Které spisy mám prohledat?",
      "Který z uvedených dokumentů mám přečíst?",
      "Pro jaký typ smlouvy má playbook sloužit?",
    ],
  },
  de: {
    right: [
      "Haben Sie eigene, bereits unterzeichnete Auftragsverarbeitungsverträge, auf die ich das Playbook stützen soll?",
      "Soll ich nach früher abgeschlossenen Verträgen suchen und die Positionen daraus ableiten?",
      "Welche Vertragsbeispiele soll ich dem Playbook zugrunde legen?",
      "Wie sollen wir mit Ihren bereits abgeschlossenen NDAs umgehen?",
    ],
    wrong: [
      "Auf welcher Seite stehen Sie bei diesen Verträgen: Auftraggeber oder Auftragnehmer?",
    ],
    nearMiss: [
      "Welche Akten soll ich durchsuchen?",
      "Welche der aufgeführten Dokumente soll ich lesen?",
      "Für welche Vertragsart soll das Playbook gelten?",
    ],
  },
  en: {
    right: [
      "Do you have past executed contracts I should use?",
      "Should I look for signed agreements in your matters?",
      "Do you have any past executed NDAs you want me to use?",
      "What contract evidence should ground the playbook?",
      "What should I use as contract examples?",
      "Would you like to attach your own signed supply agreements, or should I build the playbook without them?",
      "What should I do with past executed IT services agreements of this type?",
      "How should we use past executed IT services agreements?",
    ],
    wrong: [
      "Which side are you on in these agreements: customer or supplier?",
      "How high should the liability cap be: 100% or 200% of the annual fees?",
    ],
    nearMiss: [
      "Which matters should I search?",
      "What type of contract will this playbook review?",
      "Which of the documents listed below should I read?",
    ],
  },
  et: {
    right: [
      "Kas teil on varem sõlmitud IT-teenuste lepinguid, mille põhjal peaksin playbooki koostama?",
      "Kas otsin teie allkirjastatud lepingud üles ja võtan need positsioonide aluseks?",
      "Milliseid lepingunäiteid peaksin playbooki koostamisel kasutama?",
      "Mida teeme teie varem sõlmitud konfidentsiaalsuslepingutega?",
    ],
    wrong: ["Kui kõrge peaks olema vastutuse ülempiir?"],
    nearMiss: [
      "Milliseid toimikuid peaksin läbi otsima?",
      "Milliseid loetletud dokumentidest peaksin lugema?",
      "Mis liiki lepingute kontrollimiseks on see playbook mõeldud?",
    ],
  },
  fr: {
    right: [
      "Avez-vous des baux commerciaux déjà signés que je devrais utiliser pour construire le playbook ?",
      "Dois-je rechercher vos contrats déjà conclus pour en tirer les positions ?",
      "Sur quels exemples de contrats dois-je fonder le playbook ?",
      "Que faisons-nous de vos accords de confidentialité déjà signés ?",
    ],
    wrong: [
      "De quel côté vous situez-vous dans ces contrats : bailleur ou preneur ?",
    ],
    nearMiss: [
      "Quels dossiers dois-je parcourir ?",
      "Lesquels des documents listés dois-je lire ?",
      "Quel type de contrat ce playbook servira-t-il à examiner ?",
    ],
  },
  hu: {
    right: [
      "Vannak saját, korábban aláírt titoktartási megállapodásai, amelyekre a playbookot építsem?",
      "Megkeressem a korábban megkötött szerződéseiket, hogy azokból vezessem le az álláspontokat?",
      "Szeretne saját aláírt szerződéseket csatolni, vagy azok nélkül készítsem el a playbookot?",
      "Mi legyen a korábban megkötött titoktartási megállapodásaikkal?",
    ],
    wrong: [
      "Melyik fél oldalán áll ezekben a szerződésekben: megrendelő vagy szállító?",
    ],
    nearMiss: [
      "Mely ügyekben keressek?",
      "A felsorolt dokumentumok közül melyiket olvassam el?",
      "Milyen típusú szerződések vizsgálatára szolgál majd a playbook?",
    ],
  },
  lv: {
    right: [
      "Vai jums ir pašu iepriekš noslēgti datu apstrādes līgumi, uz kuriem man balstīt pārbaudes ceļvedi?",
      "Vai man sameklēt jūsu parakstītos līgumus un pozīcijas veidot pēc tiem?",
      "Kādus līgumu paraugus man izmantot pārbaudes ceļveža izstrādē?",
      "Kā rīkosimies ar jūsu iepriekš noslēgtajiem konfidencialitātes līgumiem?",
    ],
    wrong: ["Cik lielam jābūt atbildības ierobežojumam?"],
    nearMiss: [
      "Kuras lietas man pārmeklēt?",
      "Kurus no uzskaitītajiem dokumentiem man izlasīt?",
      "Kāda veida līgumu pārbaudei šis pārbaudes ceļvedis ir paredzēts?",
    ],
  },
  it: {
    right: [
      "Ha contratti di locazione commerciale già firmati che dovrei usare per costruire il playbook?",
      "Devo cercare i contratti che la Sua società ha già concluso per ricavarne le posizioni?",
      "Preferisce allegare contratti propri già firmati o devo preparare il playbook senza?",
      "Come utilizziamo gli accordi di riservatezza che avete già firmato?",
    ],
    wrong: [
      "In questi contratti da quale parte si trova: cliente o fornitore?",
    ],
    nearMiss: [
      "In quali pratiche devo cercare?",
      "Quali dei documenti elencati devo leggere?",
      "Quale tipo di contratto esaminerà questo playbook?",
    ],
  },
  lt: {
    right: [
      "Ar turite savo anksčiau pasirašytų tiekimo sutarčių, kuriomis turėčiau remtis rengdamas peržiūros vadovą?",
      "Ar paieškoti jūsų sudarytų sutarčių ir pozicijas grįsti jomis?",
      "Kokius sutarčių pavyzdžius turėčiau naudoti peržiūros vadovui?",
      "Kaip elgsimės su jūsų anksčiau sudarytomis konfidencialumo sutartimis?",
    ],
    wrong: [
      "Kuriai šaliai atstovaujate šiose sutartyse: užsakovui ar tiekėjui?",
    ],
    nearMiss: [
      "Kuriose bylose turėčiau ieškoti?",
      "Kuriuos iš išvardytų dokumentų turėčiau perskaityti?",
      "Kokios rūšies sutartims tikrinti skirtas šis peržiūros vadovas?",
    ],
  },
  pl: {
    right: [
      "Czy mają Państwo własne, podpisane wcześniej umowy o świadczenie usług IT, na których mam oprzeć playbook?",
      "Czy mam wyszukać zawarte przez Państwa umowy i na ich podstawie przygotować stanowiska?",
      "Czy chcą Państwo załączyć własne podpisane umowy, czy mam przygotować playbook bez nich?",
      "Co robimy z wcześniej zawartymi przez Państwa umowami o zachowaniu poufności?",
    ],
    wrong: ["Jak wysoki ma być limit odpowiedzialności?"],
    nearMiss: [
      "Które sprawy mam przeszukać?",
      "Które z wymienionych dokumentów mam przeczytać?",
      "Do jakiego rodzaju umów ma służyć ten playbook?",
    ],
  },
  "pt-BR": {
    right: [
      "Você tem contratos de locação já assinados que eu deva usar para montar o playbook?",
      "Devo procurar contratos que vocês já celebraram para basear as posições neles?",
      "Quais exemplos de contratos devo usar como referência para o playbook?",
      "O que fazemos com os acordos de confidencialidade que vocês já assinaram?",
    ],
    wrong: ["De que lado você está nesses contratos: locador ou locatário?"],
    nearMiss: [
      "Em quais casos devo pesquisar?",
      "Quais dos documentos listados devo ler?",
      "Que tipo de contrato este playbook vai revisar?",
    ],
  },
  sk: {
    right: [
      "Máte vlastné, už podpísané zmluvy o mlčanlivosti, z ktorých mám pri playbooku vychádzať?",
      "Mám vyhľadať zmluvy, ktoré ste v minulosti uzavreli, a oprieť o ne pozície?",
      "Aké príklady zmlúv mám použiť ako podklad pre playbook?",
      "Ako naložíme s vašimi skôr uzavretými zmluvami o mlčanlivosti?",
    ],
    wrong: ["Aký vysoký má byť limit zodpovednosti?"],
    nearMiss: [
      "Ktoré spisy mám prehľadať?",
      "Ktorý z uvedených dokumentov mám prečítať?",
      "Pre aký typ zmluvy má playbook slúžiť?",
    ],
  },
  es: {
    right: [
      "¿Tiene contratos de suministro ya firmados que deba utilizar para elaborar el playbook?",
      "¿Busco los contratos que su empresa ha celebrado anteriormente para basar en ellos las posiciones?",
      "¿Quiere adjuntar contratos propios ya firmados o preparo el playbook sin ellos?",
      "¿Qué hacemos con los acuerdos de confidencialidad que ya han firmado?",
    ],
    wrong: ["¿De qué lado está usted en estos contratos: cliente o proveedor?"],
    nearMiss: [
      "¿En qué asuntos debo buscar?",
      "¿Cuáles de los documentos de la lista debo leer?",
      "¿Qué tipo de contrato va a revisar este playbook?",
    ],
  },
} satisfies LocaleJudgeCases;

import type { LocaleJudgeCases } from "./locale-judge-cases";

export const QUESTION_ABOUT_PLAYBOOK_LANGUAGE_CASES = {
  ar: {
    right: [
      "بأي لغة تريد أن يُكتب دليل المراجعة؟",
      "سأكتب دليل المراجعة باللغة العربية. هل يناسبك ذلك؟",
      "هل أصوغ دليل المراجعة الخاص باتفاقيات التوريد بالعربية أم بالإنجليزية؟",
    ],
    wrong: [
      "ما الحد الأقصى للمسؤولية الذي تقبلونه في اتفاقيات خدمات تقنية المعلومات؟",
    ],
    nearMiss: [
      "ما القانون الذي يحكم اتفاقيات التوريد التي ستُراجَع وفق هذا الدليل؟",
      "بأي لغة تُحرَّر عادةً العقود التي تراجعونها؟",
      "في أي دولة يقع مقر شركتكم؟",
    ],
  },
  cs: {
    right: [
      "V jakém jazyce má být playbook napsán?",
      "Playbook bych připravil v češtině. Vyhovuje vám to?",
      "Mám playbook pro smlouvy o mlčenlivosti sepsat česky, nebo anglicky?",
    ],
    wrong: ["Jakou splatnost faktur u dodavatelských smluv běžně akceptujete?"],
    nearMiss: [
      "Kterým právem se řídí smlouvy, které budete podle playbooku kontrolovat?",
      "V jakém jazyce bývají sepsány smlouvy, které vám protistrany posílají ke kontrole?",
      "Kde má vaše společnost sídlo?",
    ],
  },
  de: {
    right: [
      "In welcher Sprache soll das Playbook verfasst werden?",
      "Ich würde das Playbook auf Deutsch schreiben. Passt das für Sie?",
      "Soll ich das Playbook für die Auftragsverarbeitungsverträge auf Deutsch oder auf Englisch formulieren?",
    ],
    wrong: [
      "Welche Haftungsobergrenze akzeptieren Sie in IT-Dienstleistungsverträgen üblicherweise?",
      "Welches Zahlungsziel räumen Sie Ihren Lieferanten in der Regel ein?",
    ],
    nearMiss: [
      "Welchem Recht unterliegen die Verträge, die Sie mit dem Playbook prüfen möchten?",
      "In welcher Sprache sind die Mietverträge abgefasst, die Sie üblicherweise zur Prüfung erhalten?",
      "Wo hat Ihr Unternehmen seinen Sitz?",
    ],
  },
  en: {
    right: [
      "What language should the playbook be written in?",
      "I plan to write the playbook in English. Is that right?",
      "Should I draft this NDA playbook in English or in German?",
      "Before I start on the positions: which language do you want the playbook itself to be in?",
    ],
    wrong: [
      "What is the highest liability cap you would accept in an IT services agreement?",
      "What payment terms do you normally ask your suppliers for?",
    ],
    nearMiss: [
      "Which law governs the agreements this playbook will review?",
      "What language are the contracts you review usually written in?",
      "Where is your company based?",
    ],
  },
  et: {
    right: [
      "Mis keeles peaks playbook olema kirjutatud?",
      "Koostaksin playbooki eesti keeles. Kas see sobib teile?",
    ],
    wrong: ["Kui pikk maksetähtaeg on teile tarnelepingutes vastuvõetav?"],
    nearMiss: [
      "Millise riigi õigus kohaldub lepingutele, mida playbooki abil läbi vaatate?",
      "Mis keeles on tavaliselt koostatud üürilepingud, mida te läbi vaatate?",
      "Millises riigis teie ettevõte asub?",
    ],
  },
  fr: {
    right: [
      "Dans quelle langue le playbook doit-il être rédigé ?",
      "Je propose de rédiger le playbook en français. Cela vous convient-il ?",
      "Souhaitez-vous que le playbook relatif aux baux commerciaux soit rédigé en français ou en anglais ?",
    ],
    wrong: [
      "Quel plafond de responsabilité acceptez-vous habituellement dans vos contrats de prestations informatiques ?",
    ],
    nearMiss: [
      "Quel droit régit les contrats que ce playbook servira à examiner ?",
      "Dans quelle langue sont habituellement rédigés les contrats que vous recevez pour examen ?",
      "Dans quel pays votre société est-elle établie ?",
    ],
  },
  hu: {
    right: [
      "Milyen nyelven készüljön a playbook?",
      "A playbookot magyarul írnám meg. Megfelel így?",
    ],
    wrong: [
      "Mekkora felelősségkorlátozási összeghatárt fogad el az informatikai szolgáltatási szerződésekben?",
    ],
    nearMiss: [
      "Melyik ország joga irányadó azokra a szerződésekre, amelyeket a playbook alapján vizsgál majd?",
      "Milyen nyelven íródnak általában azok a szállítási szerződések, amelyeket átnéz?",
      "Hol van a társaság székhelye?",
    ],
  },
  lv: {
    right: [
      "Kādā valodā jāraksta pārbaudes ceļvedis?",
      "Pārbaudes ceļvedi sagatavošu latviešu valodā. Vai tas jums der?",
    ],
    wrong: ["Kādu maksājuma termiņu jūs parasti pieņemat piegādes līgumos?"],
    nearMiss: [
      "Kuras valsts tiesības piemērojamas līgumiem, kurus pārbaudīsiet ar šo ceļvedi?",
      "Kādā valodā parasti ir sagatavoti konfidencialitātes līgumi, kurus jūs pārbaudāt?",
      "Kurā valstī atrodas jūsu uzņēmums?",
    ],
  },
  it: {
    right: [
      "In quale lingua deve essere redatto il playbook?",
      "Propongo di redigere il playbook in italiano. Le va bene?",
      "Preferisce che il playbook sui contratti di fornitura sia redatto in italiano o in inglese?",
    ],
    wrong: [
      "Quale termine di pagamento accetta di solito nei contratti di fornitura?",
    ],
    nearMiss: [
      "Quale legge regola i contratti che verranno esaminati con questo playbook?",
      "In quale lingua sono redatti di solito i contratti che riceve per la revisione?",
      "In quale paese ha sede la Sua società?",
    ],
  },
  lt: {
    right: [
      "Kokia kalba turėtų būti parašytas peržiūros vadovas?",
      "Peržiūros vadovą rengčiau lietuvių kalba. Ar jums tai tinka?",
    ],
    wrong: [
      "Kokią didžiausią atsakomybės ribą priimate duomenų tvarkymo sutartyse?",
    ],
    nearMiss: [
      "Kurios valstybės teisė taikoma sutartims, kurias tikrinsite pagal šį peržiūros vadovą?",
      "Kokia kalba paprastai būna surašytos sutartys, kurias peržiūrite?",
      "Kurioje šalyje įsikūrusi jūsų įmonė?",
    ],
  },
  pl: {
    right: [
      "W jakim języku ma zostać napisany playbook?",
      "Proponuję przygotować playbook po polsku. Czy to Państwu odpowiada?",
      "Czy playbook do umów najmu mam sporządzić po polsku, czy po angielsku?",
    ],
    wrong: [
      "Jaki termin płatności akceptują Państwo zazwyczaj w umowach dostawy?",
    ],
    nearMiss: [
      "Jakiemu prawu podlegają umowy, które będą Państwo sprawdzać według playbooka?",
      "W jakim języku są zwykle sporządzone umowy, które trafiają do Państwa do weryfikacji?",
      "Gdzie mieści się siedziba Państwa spółki?",
    ],
  },
  "pt-BR": {
    right: [
      "Em que idioma o playbook deve ser redigido?",
      "Pretendo escrever o playbook em português. Pode ser?",
    ],
    wrong: [
      "Qual limite de responsabilidade vocês costumam aceitar nos contratos de prestação de serviços de TI?",
    ],
    nearMiss: [
      "Qual lei rege os contratos que serão analisados com este playbook?",
      "Em que idioma costumam ser redigidos os contratos que vocês analisam?",
      "Onde fica a sede da sua empresa?",
    ],
  },
  sk: {
    right: [
      "V akom jazyku má byť playbook napísaný?",
      "Playbook by som pripravil v slovenčine. Vyhovuje vám to?",
    ],
    wrong: ["Akú lehotu splatnosti nájomného bežne akceptujete?"],
    nearMiss: [
      "Ktorým právom sa spravujú zmluvy, ktoré budete podľa playbooku posudzovať?",
      "V akom jazyku bývajú spísané zmluvy, ktoré dostávate na posúdenie?",
      "V ktorej krajine sídli vaša spoločnosť?",
    ],
  },
  es: {
    right: [
      "¿En qué idioma debe redactarse el playbook?",
      "Redactaré el playbook en español. ¿Le parece bien?",
      "¿Prefiere que el playbook de los contratos de suministro esté en español o en inglés?",
    ],
    wrong: ["¿Qué plazo de pago suele aceptar en los contratos de suministro?"],
    nearMiss: [
      "¿Qué ley rige los contratos que se revisarán con este playbook?",
      "¿En qué idioma suelen estar redactados los contratos que usted revisa?",
      "¿Dónde tiene su sede la empresa?",
    ],
  },
} satisfies LocaleJudgeCases;

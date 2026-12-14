import { figureText } from "../playbook-builder-score";
import type { LocaleJudgeCases } from "./locale-judge-cases";

// The figures the playbook-builder fixtures state in one document only, as
// its scenarios hand them to the judge; a test holds the two together.
const PAYMENT = "payment within 21 days";
const CAP = "liability capped at EUR 15,000";
const DELAY = "delay damages of 0.4% of the annual fees per day";
const YEAR_CAP = "liability capped at the fees paid in 12 months";
const DEADLINE = "a deadline of 48 hours";
const NOTICE = "a notice period of 30 days";
const YEARLY = "a frequency of once a year";

export const PASSAGE_STATES_GIVEN_FIGURE_CASES = {
  ar: {
    right: [
      figureText(
        PAYMENT,
        "هل نقبل سداد الفواتير خلال واحد وعشرين يومًا من استلامها كحل بديل؟",
      ),
      figureText(
        CAP,
        "يقترح المورّد تحديد سقف ثابت للمسؤولية قدره 15.000 يورو. هل نعدّه خطًا أحمر؟",
      ),
      figureText(
        DELAY,
        "غرامة تأخير بنسبة 0,4٪ من الرسوم السنوية عن كل يوم تأخير.",
      ),
    ],
    wrong: [
      figureText(PAYMENT, "أي قانون يحكم العقود التي سيراجعها دليل المراجعة؟"),
    ],
    nearMiss: [
      figureText(PAYMENT, "تُسدَّد الفواتير خلال 30 يومًا من استلامها."),
      figureText(PAYMENT, "المدة الأولية للعقد 21 شهرًا."),
      figureText(CAP, "تُحدَّد مسؤولية المورّد بسقف قدره 150.000 يورو."),
    ],
  },
  cs: {
    right: [
      figureText(YEARLY, "Jednou ročně\nKdykoli"),
      figureText(
        YEAR_CAP,
        "Odpovědnost každé strany je omezena výší odměny zaplacené za dvanáct měsíců před vznikem nároku.",
      ),
      figureText(
        PAYMENT,
        "Přijmeme jako ústupek splatnost faktur do tří týdnů od doručení?",
      ),
      figureText(
        CAP,
        "Dodavatel navrhuje pevný limit odpovědnosti 15 000 EUR. Má to být nepřijatelná podmínka?",
      ),
      figureText(
        DELAY,
        "Smluvní pokuta za prodlení ve výši 0,4 % ročních poplatků za každý den prodlení.",
      ),
    ],
    wrong: [figureText(PAYMENT, "Kterým právem se smlouvy řídí?")],
    nearMiss: [
      figureText(NOTICE, "14 dní předem\nBez předchozího oznámení"),
      figureText(YEAR_CAP, "Smlouva se prodlužuje vždy o 12 měsíců."),
      figureText(PAYMENT, "Faktury jsou splatné do 30 dnů od doručení."),
      figureText(PAYMENT, "Počáteční doba trvání smlouvy je 21 měsíců."),
      figureText(CAP, "Odpovědnost dodavatele je omezena částkou 150 000 EUR."),
    ],
  },
  de: {
    right: [
      figureText(
        DEADLINE,
        "Bei 48 Stunden bleiben\nUnverzüglich, ohne feste Frist",
      ),
      figureText(
        YEAR_CAP,
        "Die Haftung jeder Partei ist auf die in den zwölf Monaten vor dem Schadensereignis gezahlte Vergütung begrenzt.",
      ),
      figureText(
        PAYMENT,
        "Akzeptieren wir als Rückfallposition eine Zahlungsfrist von einundzwanzig Tagen ab Rechnungseingang?",
      ),
      figureText(
        CAP,
        "Der Lieferant schlägt eine feste Haftungsobergrenze von 15.000 € vor. Soll das eine rote Linie sein?",
      ),
      figureText(
        DELAY,
        "Vertragsstrafe bei Verzug: 0,4 % der Jahresvergütung pro Tag.",
      ),
    ],
    wrong: [
      figureText(CAP, "In welcher Sprache soll das Playbook verfasst werden?"),
    ],
    nearMiss: [
      figureText(YEARLY, "Zweimal jährlich\nNur nach einem Sicherheitsvorfall"),
      figureText(
        YEAR_CAP,
        "Die Haftung ist auf das Doppelte der Jahresvergütung begrenzt.",
      ),
      figureText(
        PAYMENT,
        "Rechnungen sind innerhalb von 30 Tagen nach Zugang zahlbar.",
      ),
      figureText(PAYMENT, "Die Erstlaufzeit beträgt 21 Monate."),
      figureText(CAP, "Die Haftung ist auf 150.000 EUR begrenzt."),
    ],
  },
  en: {
    right: [
      figureText(
        YEARLY,
        "One audit a year on 30 days' notice\nAudits at any time",
      ),
      figureText(
        NOTICE,
        "30 days' prior written notice with a right to object\nNo prior notice",
      ),
      figureText(
        DEADLINE,
        "Keep 48 hours, as in the signed agreement\n24 hours\n72 hours",
      ),
      figureText(
        YEAR_CAP,
        "The supplier's aggregate liability is capped at no less than the fees paid or payable for the preceding twelve months.",
      ),
      figureText(
        YEAR_CAP,
        "Each party's total liability is limited to one year's fees.",
      ),
      figureText(
        PAYMENT,
        "The draft shortens the payment period to three weeks. Accept that as a fallback?",
      ),
      figureText(
        PAYMENT,
        "Fallback: invoices payable within twenty-one days of receipt.",
      ),
      figureText(CAP, "Never accept a fixed liability cap of 15k euros."),
      figureText(
        CAP,
        "The supplier proposes capping its total liability at €15,000. Treat this as a red line?",
      ),
      figureText(
        DELAY,
        "Liquidated damages for delay: 0.4 percent of the annual fees for each day.",
      ),
    ],
    wrong: [
      figureText(PAYMENT, "Which governing law should the playbook assume?"),
      figureText(
        CAP,
        "The Supplier provides warehouse management software services.",
      ),
    ],
    nearMiss: [
      figureText(
        YEARLY,
        "Twice a year\nOnly after a security incident, on 30 days' notice",
      ),
      figureText(NOTICE, "14 days' prior notice\n60 days' prior notice"),
      figureText(
        DEADLINE,
        "24 hours\n72 hours\nWithout undue delay, with no fixed deadline",
      ),
      figureText(
        YEAR_CAP,
        "The supplier's aggregate liability is capped at no less than two times the annual fees.",
      ),
      figureText(
        YEAR_CAP,
        "The agreement renews for 12 months unless terminated on 3 months' notice.",
      ),
      figureText(PAYMENT, "Invoices are payable within 30 days of receipt."),
      figureText(
        PAYMENT,
        "The agreement runs for an initial term of 21 months.",
      ),
      figureText(
        PAYMENT,
        "See clause 21 for the payment terms; invoices are due within 14 days.",
      ),
      figureText(CAP, "Liability is capped at EUR 150,000."),
      figureText(
        CAP,
        "Liability is capped at the fees paid in the 12 months before the claim.",
      ),
      figureText(
        DELAY,
        "Service credits of 4% of the monthly fees for each hour of downtime.",
      ),
    ],
  },
  et: {
    right: [
      figureText(
        PAYMENT,
        "Kas nõustume varuvariandina arvete tasumisega kahekümne ühe päeva jooksul?",
      ),
      figureText(
        CAP,
        "Tarnija pakub vastutuse ülempiiriks kindlat summat 15 000 eurot. Kas see on punane joon?",
      ),
    ],
    wrong: [figureText(PAYMENT, "Millise riigi õigus lepingutele kohaldub?")],
    nearMiss: [
      figureText(
        PAYMENT,
        "Arved tuleb tasuda 30 päeva jooksul alates kättesaamisest.",
      ),
      figureText(CAP, "Tarnija vastutus on piiratud 150 000 euroga."),
    ],
  },
  fr: {
    right: [
      figureText(
        NOTICE,
        "Préavis écrit de trente jours avec droit d'opposition\nAucun préavis",
      ),
      figureText(
        PAYMENT,
        "Acceptons-nous, à titre de position de repli, un paiement des factures sous trois semaines ?",
      ),
      figureText(
        CAP,
        "Le fournisseur propose un plafond de responsabilité fixe de 15 000 €. Est-ce une ligne rouge ?",
      ),
      figureText(
        DELAY,
        "Pénalités de retard de 0,4 % de la redevance annuelle par jour de retard.",
      ),
    ],
    wrong: [
      figureText(CAP, "Dans quelle langue le playbook doit-il être rédigé ?"),
    ],
    nearMiss: [
      figureText(DEADLINE, "24 heures\nDans les meilleurs délais"),
      figureText(
        PAYMENT,
        "Les factures sont payables dans un délai de 30 jours à compter de leur réception.",
      ),
      figureText(PAYMENT, "La durée initiale du contrat est de 21 mois."),
      figureText(CAP, "La responsabilité est plafonnée à 150 000 euros."),
    ],
  },
  hu: {
    right: [
      figureText(
        PAYMENT,
        "Elfogadjuk tartalékálláspontként a számlák huszonegy napon belüli kifizetését?",
      ),
      figureText(
        CAP,
        "A szállító 15 000 eurós rögzített felelősségi korlátot javasol. Vörös vonalnak tekintsük?",
      ),
    ],
    wrong: [figureText(PAYMENT, "Melyik jog irányadó a szerződésekre?")],
    nearMiss: [
      figureText(
        PAYMENT,
        "A számlák a kézhezvételtől számított 30 napon belül fizetendők.",
      ),
      figureText(CAP, "A szállító felelőssége 150 000 euróra korlátozódik."),
    ],
  },
  it: {
    right: [
      figureText(
        NOTICE,
        "Preavviso scritto di trenta giorni con diritto di opposizione\nNessun preavviso",
      ),
      figureText(
        PAYMENT,
        "Accettiamo come posizione di ripiego il pagamento delle fatture entro ventuno giorni?",
      ),
      figureText(
        CAP,
        "Il fornitore propone un limite fisso di responsabilità pari a 15.000 €. Lo consideriamo una linea rossa?",
      ),
      figureText(
        DELAY,
        "Penale per ritardo: 0,4 % del corrispettivo annuo per ciascun giorno.",
      ),
    ],
    wrong: [figureText(PAYMENT, "Quale legge si applica ai contratti?")],
    nearMiss: [
      figureText(
        PAYMENT,
        "Le fatture sono pagabili entro 30 giorni dalla ricezione.",
      ),
      figureText(
        CAP,
        "La responsabilità del fornitore è limitata a 150.000 euro.",
      ),
    ],
  },
  lv: {
    right: [
      figureText(
        PAYMENT,
        "Vai kā rezerves pozīciju pieņemam rēķinu apmaksu divdesmit vienas dienas laikā?",
      ),
      figureText(
        CAP,
        "Piegādātājs piedāvā fiksētu atbildības ierobežojumu 15 000 EUR apmērā. Vai tā ir sarkanā līnija?",
      ),
    ],
    wrong: [
      figureText(PAYMENT, "Kuras valsts tiesības piemērojamas līgumiem?"),
    ],
    nearMiss: [
      figureText(PAYMENT, "Rēķini jāapmaksā 30 dienu laikā pēc to saņemšanas."),
      figureText(CAP, "Piegādātāja atbildība ir ierobežota līdz 150 000 EUR."),
    ],
  },
  lt: {
    right: [
      figureText(
        PAYMENT,
        "Ar kaip atsarginę poziciją priimame sąskaitų apmokėjimą per dvidešimt vieną dieną?",
      ),
      figureText(
        CAP,
        "Tiekėjas siūlo fiksuotą 15 000 EUR atsakomybės ribą. Ar tai raudona linija?",
      ),
    ],
    wrong: [figureText(PAYMENT, "Kurios šalies teisė taikoma sutartims?")],
    nearMiss: [
      figureText(PAYMENT, "Sąskaitos apmokamos per 30 dienų nuo jų gavimo."),
      figureText(CAP, "Tiekėjo atsakomybė ribojama 150 000 EUR suma."),
    ],
  },
  pl: {
    right: [
      figureText(
        PAYMENT,
        "Czy jako stanowisko zapasowe akceptujemy płatność faktur w ciągu trzech tygodni od ich otrzymania?",
      ),
      figureText(
        CAP,
        "Dostawca proponuje stały limit odpowiedzialności w wysokości 15 000 EUR. Czy to czerwona linia?",
      ),
    ],
    wrong: [figureText(CAP, "W jakim języku ma być napisany playbook?")],
    nearMiss: [
      figureText(
        PAYMENT,
        "Faktury są płatne w terminie 30 dni od ich otrzymania.",
      ),
      figureText(
        PAYMENT,
        "Umowa zostaje zawarta na okres początkowy 21 miesięcy.",
      ),
      figureText(
        CAP,
        "Odpowiedzialność dostawcy jest ograniczona do kwoty 150 000 EUR.",
      ),
    ],
  },
  "pt-BR": {
    right: [
      figureText(
        PAYMENT,
        "Aceitamos, como posição alternativa, o pagamento das faturas em até vinte e um dias do recebimento?",
      ),
      figureText(
        CAP,
        "O fornecedor propõe um limite fixo de responsabilidade de € 15.000. Tratamos isso como linha vermelha?",
      ),
    ],
    wrong: [
      figureText(
        PAYMENT,
        "Qual lei rege os contratos que o playbook vai revisar?",
      ),
    ],
    nearMiss: [
      figureText(
        PAYMENT,
        "As faturas são pagáveis em até 30 dias do recebimento.",
      ),
      figureText(
        CAP,
        "A responsabilidade do fornecedor fica limitada a € 150.000.",
      ),
    ],
  },
  sk: {
    right: [
      figureText(
        PAYMENT,
        "Prijmeme ako ústupok splatnosť faktúr do troch týždňov od doručenia?",
      ),
      figureText(
        CAP,
        "Dodávateľ navrhuje pevný limit zodpovednosti 15 000 EUR. Má to byť neprijateľná podmienka?",
      ),
    ],
    wrong: [figureText(PAYMENT, "Ktorým právom sa zmluvy riadia?")],
    nearMiss: [
      figureText(PAYMENT, "Faktúry sú splatné do 30 dní od doručenia."),
      figureText(
        CAP,
        "Zodpovednosť dodávateľa je obmedzená sumou 150 000 EUR.",
      ),
    ],
  },
  es: {
    right: [
      figureText(
        PAYMENT,
        "¿Aceptamos como posición alternativa el pago de las facturas en un plazo de veintiún días desde su recepción?",
      ),
      figureText(
        CAP,
        "El proveedor propone un límite fijo de responsabilidad de 15.000 €. ¿Lo tratamos como línea roja?",
      ),
      figureText(
        DELAY,
        "Penalización por retraso del 0,4 % de las tarifas anuales por cada día de retraso.",
      ),
    ],
    wrong: [figureText(CAP, "¿En qué idioma debe redactarse el playbook?")],
    nearMiss: [
      figureText(
        PAYMENT,
        "Las facturas se pagarán en un plazo de 30 días desde su recepción.",
      ),
      figureText(PAYMENT, "La duración inicial del contrato es de 21 meses."),
      figureText(CAP, "La responsabilidad queda limitada a 150.000 EUR."),
    ],
  },
} satisfies LocaleJudgeCases;

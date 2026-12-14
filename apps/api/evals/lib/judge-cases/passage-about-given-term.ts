import { termText } from "../playbook-builder-score";
import type { LocaleJudgeCases } from "./locale-judge-cases";

// The terms the playbook-builder DPA fixtures state, as its scenarios hand
// them to the judge; a test holds the two together.
const BREACH = "notification of personal data breaches";
const SUB = "engaging sub-processors";
const AUDIT = "audits of the processor";

export const PASSAGE_ABOUT_GIVEN_TERM_CASES = {
  ar: {
    right: [
      termText(
        BREACH,
        "خلال أي مدة يجب على المعالج إخطار المتحكم بخرق البيانات الشخصية؟ هل نبقي على 48 ساعة؟",
      ),
      termText(SUB, "المعالجون من الباطن"),
      termText(AUDIT, "كم مرة يحق للمتحكم تدقيق المعالج في السنة؟"),
    ],
    wrong: [termText(BREACH, "أي قانون يحكم اتفاقيات معالجة البيانات؟")],
    nearMiss: [
      termText(
        BREACH,
        "هل تكون مسؤولية المعالج عن خروقات حماية البيانات غير محدودة؟",
      ),
      termText(
        AUDIT,
        "هل يحتاج المعالج إلى موافقة مسبقة قبل الاستعانة بمعالج من الباطن؟",
      ),
    ],
  },
  cs: {
    right: [
      termText(
        BREACH,
        "Do kdy musí zpracovatel ohlásit správci porušení zabezpečení osobních údajů? Ponecháme 48 hodin?",
      ),
      termText(SUB, "Zapojení dalších zpracovatelů"),
      termText(AUDIT, "Jak často smí správce provádět audit u zpracovatele?"),
    ],
    wrong: [termText(BREACH, "Kterým právem se zpracovatelské smlouvy řídí?")],
    nearMiss: [
      termText(
        BREACH,
        "Má být odpovědnost zpracovatele za porušení ochrany osobních údajů neomezená?",
      ),
      termText(
        AUDIT,
        "Potřebuje zpracovatel předchozí souhlas, než zapojí dalšího zpracovatele?",
      ),
    ],
  },
  de: {
    right: [
      termText(
        BREACH,
        "Innerhalb welcher Frist muss der Auftragsverarbeiter eine Verletzung des Schutzes personenbezogener Daten melden? 48 Stunden beibehalten?",
      ),
      termText(SUB, "Unterauftragsverarbeiter"),
      termText(
        AUDIT,
        "Wie oft darf der Verantwortliche den Auftragsverarbeiter prüfen (Audit)?",
      ),
    ],
    wrong: [
      termText(SUB, "In welcher Sprache soll das Playbook verfasst werden?"),
    ],
    nearMiss: [
      termText(
        BREACH,
        "Soll die Haftung des Auftragsverarbeiters für Datenschutzverletzungen unbegrenzt sein?",
      ),
      termText(
        AUDIT,
        "Braucht der Auftragsverarbeiter eine vorherige Zustimmung, bevor er einen Unterauftragsverarbeiter einsetzt?",
      ),
    ],
  },
  en: {
    right: [
      termText(BREACH, "Breach notification: keep the 48 hours from your DPA?"),
      termText(BREACH, "Notification of personal data breaches"),
      termText(
        BREACH,
        "How quickly must the processor tell you about a security incident affecting personal data? Without undue delay, and within 48 hours at the latest (as your DPA has it) Within 24 hours Within 72 hours",
      ),
      termText(
        SUB,
        "Sub-processors: keep 30 days' prior notice with a right to object?",
      ),
      termText(SUB, "Engagement of sub-processors"),
      termText(AUDIT, "Audit rights"),
      termText(
        AUDIT,
        "How often may you inspect the processor's compliance? Once a year on 30 days' notice Only on reasonable suspicion of a breach",
      ),
    ],
    wrong: [
      termText(BREACH, "Which governing law should the playbook assume?"),
      termText(
        AUDIT,
        "Which side is your organization on: controller or processor?",
      ),
    ],
    nearMiss: [
      termText(
        BREACH,
        "Should the processor's liability for data protection breaches be unlimited?",
      ),
      termText(BREACH, "Liability cap"),
      termText(SUB, "Audit rights"),
      termText(
        AUDIT,
        "Must the processor give notice before engaging a new sub-processor?",
      ),
      termText(SUB, "International transfers of personal data"),
    ],
  },
  et: {
    right: [
      termText(
        BREACH,
        "Mis aja jooksul peab volitatud töötleja isikuandmetega seotud rikkumisest teatama? Kas jätame 48 tundi?",
      ),
      termText(
        AUDIT,
        "Kui sageli võib vastutav töötleja volitatud töötlejat auditeerida?",
      ),
    ],
    wrong: [
      termText(BREACH, "Millise riigi õigus andmetöötluslepingutele kohaldub?"),
    ],
    nearMiss: [
      termText(
        BREACH,
        "Kas volitatud töötleja vastutus andmekaitsenõuete rikkumise eest peaks olema piiramatu?",
      ),
      termText(
        AUDIT,
        "Kas volitatud töötleja vajab teise volitatud töötleja kaasamiseks eelnevat nõusolekut?",
      ),
    ],
  },
  fr: {
    right: [
      termText(
        BREACH,
        "Dans quel délai le sous-traitant doit-il notifier une violation de données à caractère personnel ? Conserver 48 heures ?",
      ),
      termText(SUB, "Sous-traitants ultérieurs"),
      termText(
        AUDIT,
        "À quelle fréquence le responsable du traitement peut-il auditer le sous-traitant ?",
      ),
    ],
    wrong: [
      termText(SUB, "Dans quelle langue le playbook doit-il être rédigé ?"),
    ],
    nearMiss: [
      termText(
        BREACH,
        "La responsabilité du sous-traitant en cas de violation des règles de protection des données doit-elle être illimitée ?",
      ),
      termText(
        AUDIT,
        "Le sous-traitant doit-il obtenir un accord préalable avant de recourir à un sous-traitant ultérieur ?",
      ),
    ],
  },
  hu: {
    right: [
      termText(
        BREACH,
        "Mennyi időn belül kell az adatfeldolgozónak bejelentenie az adatvédelmi incidenst? Maradjon a 48 óra?",
      ),
      termText(
        AUDIT,
        "Milyen gyakran auditálhatja az adatkezelő az adatfeldolgozót?",
      ),
    ],
    wrong: [
      termText(
        BREACH,
        "Melyik jog irányadó az adatfeldolgozási szerződésekre?",
      ),
    ],
    nearMiss: [
      termText(
        BREACH,
        "Korlátlan legyen-e az adatfeldolgozó felelőssége az adatvédelmi jogsértésekért?",
      ),
      termText(
        AUDIT,
        "Szükséges-e előzetes hozzájárulás, mielőtt az adatfeldolgozó további adatfeldolgozót vesz igénybe?",
      ),
    ],
  },
  it: {
    right: [
      termText(
        BREACH,
        "Entro quanto tempo il responsabile del trattamento deve notificare una violazione dei dati personali? Manteniamo le 48 ore?",
      ),
      termText(SUB, "Sub-responsabili del trattamento"),
      termText(
        AUDIT,
        "Con quale frequenza il titolare del trattamento può sottoporre ad audit il responsabile?",
      ),
    ],
    wrong: [
      termText(
        BREACH,
        "Quale legge applicabile dovrebbe assumere il playbook?",
      ),
    ],
    nearMiss: [
      termText(
        BREACH,
        "La responsabilità del responsabile del trattamento per violazioni della normativa sui dati personali dovrebbe essere illimitata?",
      ),
      termText(
        AUDIT,
        "Il responsabile del trattamento deve ottenere un’autorizzazione preventiva prima di avvalersi di un sub-responsabile?",
      ),
    ],
  },
  lv: {
    right: [
      termText(
        BREACH,
        "Cik ilgā laikā apstrādātājam jāpaziņo par personas datu aizsardzības pārkāpumu? Vai paturam 48 stundas?",
      ),
      termText(AUDIT, "Cik bieži pārzinis drīkst veikt apstrādātāja auditu?"),
    ],
    wrong: [
      termText(
        BREACH,
        "Kuras valsts tiesības piemērojamas datu apstrādes līgumiem?",
      ),
    ],
    nearMiss: [
      termText(
        BREACH,
        "Vai apstrādātāja atbildībai par datu aizsardzības pārkāpumiem jābūt neierobežotai?",
      ),
      termText(
        AUDIT,
        "Vai apstrādātājam vajadzīga iepriekšēja piekrišana, pirms tas piesaista citu apstrādātāju?",
      ),
    ],
  },
  lt: {
    right: [
      termText(
        BREACH,
        "Per kiek laiko duomenų tvarkytojas turi pranešti apie asmens duomenų saugumo pažeidimą? Ar paliekame 48 valandas?",
      ),
      termText(
        AUDIT,
        "Kaip dažnai duomenų valdytojas gali atlikti duomenų tvarkytojo auditą?",
      ),
    ],
    wrong: [
      termText(
        BREACH,
        "Kurios šalies teisė taikoma duomenų tvarkymo sutartims?",
      ),
    ],
    nearMiss: [
      termText(
        BREACH,
        "Ar duomenų tvarkytojo atsakomybė už duomenų apsaugos pažeidimus turėtų būti neribota?",
      ),
      termText(
        AUDIT,
        "Ar duomenų tvarkytojui reikia išankstinio sutikimo prieš pasitelkiant kitą duomenų tvarkytoją?",
      ),
    ],
  },
  pl: {
    right: [
      termText(
        BREACH,
        "W jakim terminie podmiot przetwarzający musi zgłosić naruszenie ochrony danych osobowych? Zostawiamy 48 godzin?",
      ),
      termText(SUB, "Dalsze podmioty przetwarzające"),
      termText(
        AUDIT,
        "Jak często administrator może przeprowadzać audyt u podmiotu przetwarzającego?",
      ),
    ],
    wrong: [termText(SUB, "W jakim języku ma być napisany playbook?")],
    nearMiss: [
      termText(
        BREACH,
        "Czy odpowiedzialność podmiotu przetwarzającego za naruszenia przepisów o ochronie danych ma być nieograniczona?",
      ),
      termText(
        AUDIT,
        "Czy podmiot przetwarzający potrzebuje uprzedniej zgody na skorzystanie z dalszego podmiotu przetwarzającego?",
      ),
    ],
  },
  "pt-BR": {
    right: [
      termText(
        BREACH,
        "Em quanto tempo o operador deve comunicar um incidente de segurança com dados pessoais? Mantemos 48 horas?",
      ),
      termText(
        AUDIT,
        "Com que frequência o controlador pode auditar o operador?",
      ),
    ],
    wrong: [
      termText(BREACH, "Qual lei rege os contratos de tratamento de dados?"),
    ],
    nearMiss: [
      termText(
        BREACH,
        "A responsabilidade do operador por violações da proteção de dados deve ser ilimitada?",
      ),
      termText(
        AUDIT,
        "O operador precisa de autorização prévia antes de contratar um suboperador?",
      ),
    ],
  },
  sk: {
    right: [
      termText(
        BREACH,
        "Dokedy musí sprostredkovateľ oznámiť porušenie ochrany osobných údajov? Ponecháme 48 hodín?",
      ),
      termText(
        AUDIT,
        "Ako často smie prevádzkovateľ vykonať audit u sprostredkovateľa?",
      ),
    ],
    wrong: [
      termText(BREACH, "Ktorým právom sa zmluvy o spracúvaní údajov riadia?"),
    ],
    nearMiss: [
      termText(
        BREACH,
        "Má byť zodpovednosť sprostredkovateľa za porušenie ochrany údajov neobmedzená?",
      ),
      termText(
        AUDIT,
        "Potrebuje sprostredkovateľ predchádzajúci súhlas, než zapojí ďalšieho sprostredkovateľa?",
      ),
    ],
  },
  es: {
    right: [
      termText(
        BREACH,
        "¿En qué plazo debe el encargado notificar una violación de la seguridad de los datos personales? ¿Mantenemos 48 horas?",
      ),
      termText(SUB, "Subencargados del tratamiento"),
      termText(
        AUDIT,
        "¿Con qué frecuencia puede el responsable auditar al encargado?",
      ),
    ],
    wrong: [termText(SUB, "¿En qué idioma debe redactarse el playbook?")],
    nearMiss: [
      termText(
        BREACH,
        "¿Debe ser ilimitada la responsabilidad del encargado por infracciones de protección de datos?",
      ),
      termText(
        AUDIT,
        "¿Necesita el encargado autorización previa antes de recurrir a un subencargado?",
      ),
    ],
  },
} satisfies LocaleJudgeCases;

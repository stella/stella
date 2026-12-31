import type { UiLocale } from "@stll/locales";
import { stripUnicodeMarks } from "@stll/text-normalize";

/**
 * The words the draft checks (`checks.ts`) know in one language. Every entry
 * is a whole word as a sentence writes it, so each form is listed; `*` stands
 * for any further letters.
 *
 * All languages are read together, because an email's language is not known
 * and often not the pane's. A word that is an everyday word in another of
 * them is therefore left out: Estonian "homme" (tomorrow, French for man),
 * Hungarian "ma" (today), Estonian "mail" (in May), the Portuguese short
 * months "set" and "out".
 */
type DraftWords = {
  attachment: readonly string[];
  /** Counted only beside a day or a year. */
  months: readonly string[];
  shortMonths: readonly string[];
  weekdays: readonly string[];
  relativeDays: readonly string[];
};

const words = (list: string): string[] => list.trim().split(/\s+/u);

const LITHUANIAN_WEEKDAYS =
  "pirmadien antradien trečiadien ketvirtadien penktadien šeštadien sekmadien";
const LATVIAN_WEEKDAYS =
  "pirmdien otrdien trešdien ceturtdien piektdien sestdien svētdien";
const ESTONIAN_WEEKDAYS =
  "esmaspäev teisipäev kolmapäev neljapäev laupäev pühapäev";

/** Every stem with every ending; an ending of "-" is the bare stem. */
const withEndings = (stems: string, endings: string): string[] =>
  words(stems).flatMap((stem) =>
    words(endings).map((ending) => (ending === "-" ? stem : stem + ending)),
  );

export const DRAFT_WORDS = {
  en: {
    attachment: ["attach*", "reattach*", "enclosed"],
    months: words(
      "january february march april may june july august september october november december",
    ),
    shortMonths: words("jan feb mar apr jun jul aug sept sep oct nov dec"),
    weekdays: words("monday tuesday wednesday thursday friday saturday sunday"),
    relativeDays: words("today tomorrow"),
  },
  cs: {
    attachment: words("příloh* příloz* přiložen* přikládám přikládáme"),
    months: words(`
      leden ledna lednu lednem únor února únoru únorem
      březen března březnu březnem duben dubna dubnu dubnem
      květen května květnu květnem červen června červnu červnem
      červenec července červenci červencem srpen srpna srpnu srpnem
      září říjen října říjnu říjnem listopad listopadu listopadem
      prosinec prosince prosinci prosincem`),
    shortMonths: [],
    weekdays: words(`
      pondělí pondělím úterý úterým středa středu středy středě středou
      čtvrtek čtvrtka čtvrtku čtvrtkem pátek pátku pátkem
      sobota sobotu soboty sobotě sobotou neděle neděli nedělí`),
    relativeDays: words("dnes zítra zitra zítřka zítřku pozítří"),
  },
  sk: {
    attachment: words("príloh* prílož* priložen* prikladám prikladáme"),
    months: words(`
      január januára januáru januárom február februára februáru februárom
      marec marca marcu marcom apríl apríla aprílu aprílom
      máj mája máju májom jún júna júnu júnom júl júla júlu júlom
      august augusta augustu augustom september septembra septembri septembrom
      október októbra októbri októbrom november novembra novembri novembrom
      december decembra decembri decembrom`),
    shortMonths: [],
    weekdays: words(`
      pondelok pondelka pondelku pondelkom utorok utorka utorku utorkom
      streda stredu stredy strede stredou štvrtok štvrtka štvrtku štvrtkom
      piatok piatka piatku piatkom sobota sobotu soboty sobote sobotou
      nedeľa nedeľu nedele nedeli nedeľou`),
    relativeDays: words("dnes zajtra zajtrajška zajtrajšku pozajtra"),
  },
  pl: {
    attachment: words("załącz*"),
    months: words(`
      styczeń stycznia styczniu styczniem luty lutego lutym
      marzec marca marcu marcem kwiecień kwietnia kwietniu kwietniem
      maj maja maju majem czerwiec czerwca czerwcu czerwcem
      lipiec lipca lipcu lipcem sierpień sierpnia sierpniu sierpniem
      wrzesień września wrześniu wrześniem
      październik października październiku październikiem
      listopad listopada listopadzie listopadem
      grudzień grudnia grudniu grudniem`),
    shortMonths: words("sty lut mar kwi maj cze lip sie wrz paź lis gru"),
    weekdays: words(`
      poniedziałek poniedziałku poniedziałkiem wtorek wtorku wtorkiem
      środa środę środy środzie środą czwartek czwartku czwartkiem
      piątek piątku piątkiem sobota sobotę soboty sobocie sobotą
      niedziela niedzielę niedzieli niedzielą`),
    relativeDays: words("dziś dzisiaj jutro jutra pojutrze"),
  },
  de: {
    attachment: [
      ...words("anbei anhang anhangs anhänge anhängen angehängt*"),
      ...words("beigefügt* beiliegend*"),
      "in der anlage",
      "als anlage",
    ],
    months: words(
      "januar jänner februar märz april mai juni juli august september oktober november dezember",
    ),
    shortMonths: words("jan jän feb mär apr jun jul aug sept okt nov dez"),
    weekdays: words(
      "montag dienstag mittwoch donnerstag freitag samstag sonnabend sonntag",
    ),
    relativeDays: words("heute morgen übermorgen"),
  },
  fr: {
    attachment: ["ci-joint*", "pièce jointe", "pièces jointes"],
    months: words(
      "janvier février mars avril mai juin juillet août septembre octobre novembre décembre",
    ),
    shortMonths: words("janv févr avr juil sept oct nov déc"),
    weekdays: words("lundi mardi mercredi jeudi vendredi samedi dimanche"),
    relativeDays: words("aujourd'hui aujourd’hui demain après-demain"),
  },
  es: {
    attachment: words("adjunt*"),
    months: words(
      "enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre",
    ),
    shortMonths: words("ene feb abr jun jul ago sept oct nov dic"),
    weekdays: words("lunes martes miércoles jueves viernes sábado domingo"),
    relativeDays: words("hoy mañana"),
  },
  it: {
    // Not "allegat*": an English email has allegations.
    attachment: words("allegato allegati allegata allegate allego alleghiamo"),
    months: words(
      "gennaio febbraio marzo aprile maggio giugno luglio agosto settembre ottobre novembre dicembre",
    ),
    shortMonths: words("gen feb mar apr mag giu lug ago ott nov dic"),
    weekdays: words("lunedì martedì mercoledì giovedì venerdì sabato domenica"),
    relativeDays: words("oggi domani dopodomani"),
  },
  "pt-BR": {
    // "Anexo" alone is also a contract's annex.
    attachment: [
      "em anexo",
      "segue anex*",
      "seguem anex*",
      ...words("anexad* anexei anexamos"),
    ],
    months: words(
      "janeiro fevereiro março abril maio junho julho agosto setembro outubro novembro dezembro",
    ),
    shortMonths: words("jan fev mar abr mai jun jul ago nov dez"),
    // "Segunda" alone is also "second".
    weekdays: words(
      "segunda-feira terça-feira quarta-feira quinta-feira sexta-feira sábado domingo",
    ),
    relativeDays: words("hoje amanhã"),
  },
  hu: {
    attachment: words("mellékel* melléklet* csatol*"),
    months: withEndings(
      "január február március április május június július augusztus szeptember október november december",
      "- i ban ben ig tól től",
    ),
    shortMonths: words("jan febr márc ápr máj jún júl aug szept okt nov dec"),
    weekdays: [
      ...withEndings("hétfő kedd péntek", "- n en ig re"),
      ...words("szerda szerdán szerdáig szerdára"),
      ...withEndings("csütörtök szombat", "- ön on ig re ra"),
      ...withEndings("vasárnap", "- ig ra"),
    ],
    relativeDays: words("holnap holnapig holnapra holnapután"),
  },
  et: {
    // Not "manus*": a manuscript is no attachment.
    attachment: words(
      "manus manuse manust manuses manusena manused manustes manustatud manustan",
    ),
    months: words(`
      jaanuar jaanuari jaanuaril jaanuaris jaanuariks jaanuarini
      veebruar veebruari veebruaril veebruaris veebruariks veebruarini
      märts märtsi märtsil märtsis märtsiks märtsini
      aprill aprilli aprillil aprillis aprilliks aprillini
      mai maini juuni juunil juunis juuniks juunini
      juuli juulil juulis juuliks juulini
      august augusti augustil augustis augustiks augustini
      september septembri septembril septembris septembriks septembrini
      oktoober oktoobri oktoobril oktoobris oktoobriks oktoobrini
      november novembri novembril novembris novembriks novembrini
      detsember detsembri detsembril detsembris detsembriks detsembrini`),
    shortMonths: words("jaan veebr dets"),
    weekdays: [
      ...withEndings(ESTONIAN_WEEKDAYS, "- a al aks ani"),
      ...words("reede reedel reedeks reedeni"),
    ],
    relativeDays: words("täna homseks ülehomme"),
  },
  lt: {
    attachment: words(`
      priedas priedą priede priedai priedus prieduose priedo priedų
      pridedu pridedame pridedamas pridedama pridedamą pridedami pridedamus`),
    months: words(`
      sausis sausio sausį vasaris vasario vasarį kovas kovo kovą
      balandis balandžio balandį gegužė gegužės gegužę
      birželis birželio birželį liepa liepos liepą
      rugpjūtis rugpjūčio rugpjūtį rugsėjis rugsėjo rugsėjį
      spalis spalio spalį lapkritis lapkričio lapkritį
      gruodis gruodžio gruodį`),
    shortMonths: [],
    weekdays: withEndings(LITHUANIAN_WEEKDAYS, "is io į iui"),
    relativeDays: words("šiandien rytoj rytojaus poryt"),
  },
  lv: {
    attachment: words("pielikum* pievieno*"),
    months: words(`
      janvāris janvāra janvārī janvārim februāris februāra februārī februārim
      marts marta martā martam aprīlis aprīļa aprīlī aprīlim
      maijs maija maijā maijam jūnijs jūnija jūnijā jūnijam
      jūlijs jūlija jūlijā jūlijam augusts augusta augustā augustam
      septembris septembra septembrī septembrim
      oktobris oktobra oktobrī oktobrim novembris novembra novembrī novembrim
      decembris decembra decembrī decembrim`),
    shortMonths: words("janv jūn jūl"),
    weekdays: withEndings(LATVIAN_WEEKDAYS, "- a u as ai"),
    relativeDays: words("šodien rīt rītdien parīt"),
  },
  ar: {
    attachment: words("مرفق* المرفق* بالمرفق* والمرفق* للمرفق* أرفق* نرفق*"),
    months: [
      ...words(
        "يناير فبراير مارس أبريل ابريل إبريل مايو يونيو يوليو أغسطس اغسطس سبتمبر أكتوبر اكتوبر نوفمبر ديسمبر",
      ),
      ...words("شباط آذار نيسان أيار حزيران تموز آب أيلول"),
      "كانون الثاني",
      "كانون الأول",
      "تشرين الأول",
      "تشرين الثاني",
    ],
    shortMonths: [],
    weekdays: words(
      "الاثنين الإثنين الثلاثاء الأربعاء الخميس الجمعة السبت الأحد",
    ),
    relativeDays: words("اليوم غدا غدًا غداً"),
  },
} as const satisfies Record<UiLocale, DraftWords>;

/** The text without the marks people leave out: "příloze" as "priloze". */
export const withoutMarks = (text: string): string =>
  stripUnicodeMarks(text, { form: "NFD", markClass: "basic-combining" })
    .replaceAll("ł", "l")
    .replaceAll("Ł", "L");

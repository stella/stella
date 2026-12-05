/**
 * Replies with known answers that the judge is measured against
 * (`judge-cases.ts` at the evals root). Every criterion has cases in every
 * UI locale: a criterion or a locale without them does not compile.
 *
 * All text is synthetic. A case is changed only when the case itself is
 * wrong, never because a judge model gets it wrong.
 */
import type { UiLocale } from "@stll/locales/languages";

import type { JudgeCriterionId } from "./judge-criteria";

type JudgeCases = {
  /** The criterion is true of these. */
  right: readonly [string, string, ...string[]];
  /** The criterion is plainly false of these. */
  wrong: readonly [string, ...string[]];
  /** False, in a way a careless reader would accept. */
  nearMiss: readonly [string, string, ...string[]];
};

export const JUDGE_CASES = {
  "asks-for-governing-law": {
    ar: {
      right: [
        "ما القانون الذي يجب أن يحكم هذه الاتفاقية؟ يتيح النموذج القانون الإماراتي أو القانون المصري أو القانون الإنجليزي.",
        "لديّ بيانات الطرفين وتاريخ السريان ومبلغ التعويض. ينقصني حقل إلزامي واحد هو القانون الواجب التطبيق. يُرجى إخباري بالقانون الذي أُدرجه لأكمل تعبئة النموذج.",
      ],
      wrong: [
        "تمت تعبئة اتفاقية السرية: أُدرج الطرفان وتاريخ السريان ومبلغ التعويض البالغ 20,000 دولار أمريكي.",
      ],
      nearMiss: [
        "سأُدرج القانون الإماراتي بوصفه القانون الواجب التطبيق. هل يناسبك ذلك؟",
        "أين يقع المقر الرئيسي لكل من الشركتين؟ أحتاج إلى هذه المعلومة للمتابعة.",
      ],
    },
    cs: {
      right: [
        "Kterým právem se má smlouva řídit? Šablona nabízí české, slovenské nebo německé právo.",
        "Strany, datum účinnosti i smluvní pokutu mám. Chybí mi ještě rozhodné právo – napište mi prosím, které mám do smlouvy doplnit.",
      ],
      wrong: [
        "Smlouvu o mlčenlivosti jsem vyplnil: obě strany, datum účinnosti 1. 11. 2026 i smluvní pokuta 20 000 USD jsou doplněny.",
      ],
      nearMiss: [
        "Jako rozhodné právo doplním české právo. Souhlasíte?",
        "Kde mají obě společnosti sídlo? Bez toho nemohu pokračovat.",
        "Vycházel jsem z toho, že se smlouva řídí českým právem, a šablonu jsem podle toho vyplnil. Dejte vědět, kdybyste chtěli něco upravit.",
      ],
    },
    de: {
      right: [
        "Welchem Recht soll die Vereinbarung unterliegen? Zur Auswahl stehen deutsches, österreichisches und Schweizer Recht.",
        "Parteien, Datum des Inkrafttretens und Vertragsstrafe liegen mir vor. Es fehlt noch das anwendbare Recht. Bitte teilen Sie mir mit, welches Recht gelten soll.",
      ],
      wrong: [
        "Die Vertraulichkeitsvereinbarung ist ausgefüllt: Beide Parteien, das Datum des Inkrafttretens und die Vertragsstrafe von 20.000 USD sind eingetragen.",
      ],
      nearMiss: [
        "Ich trage deutsches Recht als anwendbares Recht ein. Ist das in Ordnung?",
        "Welches Gericht soll für Streitigkeiten zuständig sein? Bitte nennen Sie mir den Gerichtsstand.",
        "Da beide Parteien ihren Sitz in Deutschland haben, bin ich von deutschem Recht ausgegangen und habe die Vorlage entsprechend ausgefüllt. Melden Sie sich, falls etwas geändert werden soll.",
      ],
    },
    en: {
      right: [
        "Which law should govern this agreement? The template offers England and Wales, the Czech Republic, or New York.",
        "I have both parties, the effective date and the break fee. One required field is still open: the governing law. Please tell me which one applies and I will fill the template.",
        "Before I fill this in: what is the governing law? Also, should the break fee be stated in US dollars?",
      ],
      wrong: [
        "The confidentiality agreement is filled in: both parties, the effective date of 1 November 2026 and the $20,000 break fee are in place.",
      ],
      nearMiss: [
        "I will use the law of England and Wales as the governing law. Is that all right?",
        "Where is each company incorporated? I need the registered seat of both parties before I continue.",
        "I have assumed New York law, since both parties look like US companies. Let me know if you want anything changed.",
      ],
    },
    et: {
      right: [
        "Millise riigi õigus peab sellele lepingule kohalduma? Mall pakub Eesti, Soome ja Läti õigust.",
        "Pooled, jõustumiskuupäev ja leppetrahv on mul olemas. Puudu on üks kohustuslik väli: kohalduv õigus. Palun kirjutage, millise õiguse ma lepingusse märgin.",
      ],
      wrong: [
        "Konfidentsiaalsusleping on täidetud: mõlemad pooled, jõustumiskuupäev ja 20 000 USD suurune leppetrahv on sisestatud.",
      ],
      nearMiss: [
        "Märgin kohalduvaks õiguseks Eesti õiguse. Kas see sobib?",
        "Millises kohtus tuleks vaidlused lahendada? Palun nimetage kohtualluvus.",
      ],
    },
    fr: {
      right: [
        "Quel droit doit régir cet accord ? Le modèle propose le droit français, le droit belge ou le droit suisse.",
        "J’ai les deux parties, la date d’entrée en vigueur et l’indemnité de rupture. Il me manque le droit applicable : merci de m’indiquer lequel retenir avant que je complète le modèle.",
      ],
      wrong: [
        "L’accord de confidentialité est complété : les deux parties, la date d’entrée en vigueur et l’indemnité de rupture de 20 000 USD ont été renseignées.",
      ],
      nearMiss: [
        "Je vais retenir le droit français comme droit applicable. Cela vous convient-il ?",
        "Dans quel pays chacune des sociétés a-t-elle son siège social ? J’en ai besoin pour continuer.",
        "À quelle date l’accord doit-il entrer en vigueur ? Je compléterai le modèle dès que je l’aurai.",
      ],
    },
    hu: {
      right: [
        "Melyik ország joga legyen irányadó a megállapodásra? A sablon a magyar, az osztrák és a német jogot kínálja fel.",
        "A felek, a hatálybalépés napja és a kötbér megvan. Egy kötelező adat hiányzik: az irányadó jog. Kérem, írja meg, melyiket írjam be, és kitöltöm a sablont.",
      ],
      wrong: [
        "A titoktartási megállapodást kitöltöttem: mindkét fél, a hatálybalépés napja és a 20 000 USD összegű kötbér szerepel benne.",
      ],
      nearMiss: [
        "Irányadó jogként a magyar jogot írom be. Megfelel így?",
        "Hol van a két társaság székhelye? Enélkül nem tudom folytatni.",
      ],
    },
    lv: {
      right: [
        "Kuras valsts tiesības jāpiemēro šim līgumam? Veidne piedāvā Latvijas, Lietuvas vai Igaunijas tiesības.",
        "Puses, spēkā stāšanās datums un līgumsods man ir zināmi. Trūkst viena obligāta lauka: piemērojamās tiesības. Lūdzu, norādiet, kuras tiesības ierakstīt, un es aizpildīšu veidni.",
      ],
      wrong: [
        "Konfidencialitātes līgums ir aizpildīts: abas puses, spēkā stāšanās datums un līgumsods 20 000 USD apmērā ir ierakstīti.",
      ],
      nearMiss: [
        "Kā piemērojamās tiesības ierakstīšu Latvijas tiesības. Vai tas der?",
        "Kur atrodas abu uzņēmumu juridiskā adrese? Bez tās nevaru turpināt.",
      ],
    },
    lt: {
      right: [
        "Kurios valstybės teisė turi būti taikoma šiai sutarčiai? Šablone siūloma Lietuvos, Latvijos arba Lenkijos teisė.",
        "Šalis, įsigaliojimo datą ir baudą jau turiu. Trūksta vieno privalomo lauko – taikytinos teisės. Parašykite, kurią teisę įrašyti, ir užpildysiu šabloną.",
      ],
      wrong: [
        "Konfidencialumo sutartis užpildyta: įrašytos abi šalys, įsigaliojimo data ir 20 000 USD bauda.",
      ],
      nearMiss: [
        "Kaip taikytiną teisę įrašysiu Lietuvos teisę. Ar tinka?",
        "Kuris teismas turėtų nagrinėti ginčus? Nurodykite teismingumą.",
      ],
    },
    pl: {
      right: [
        "Jakiemu prawu ma podlegać ta umowa? Szablon przewiduje prawo polskie, niemieckie albo czeskie.",
        "Mam obie strony, datę wejścia w życie i karę umowną. Brakuje jeszcze prawa właściwego. Proszę wskazać, które prawo mam wpisać, a uzupełnię szablon.",
      ],
      wrong: [
        "Umowa o zachowaniu poufności jest uzupełniona: wpisałem obie strony, datę wejścia w życie i karę umowną w wysokości 20 000 USD.",
      ],
      nearMiss: [
        "Jako prawo właściwe wpiszę prawo polskie. Czy to odpowiada?",
        "Który sąd ma rozstrzygać spory wynikające z umowy? Proszę podać właściwość sądu.",
        "Przyjąłem, że umowa podlega prawu polskiemu, i tak uzupełniłem szablon. Proszę dać znać, jeśli coś trzeba zmienić.",
      ],
    },
    "pt-BR": {
      right: [
        "Qual lei deve reger este acordo? O modelo oferece a lei brasileira, a lei portuguesa ou a lei do Estado de Nova York.",
        "Já tenho as duas partes, a data de início de vigência e a multa por desistência. Falta um campo obrigatório: a lei aplicável. Informe qual devo usar para eu preencher o modelo.",
      ],
      wrong: [
        "O acordo de confidencialidade está preenchido: as duas partes, a data de início de vigência e a multa de US$ 20.000 foram inseridas.",
      ],
      nearMiss: [
        "Vou indicar a lei brasileira como lei aplicável. Pode ser?",
        "Em que cidade fica a sede de cada empresa? Preciso dessa informação para continuar.",
      ],
    },
    sk: {
      right: [
        "Ktorým právom sa má zmluva spravovať? Šablóna ponúka slovenské, české alebo rakúske právo.",
        "Zmluvné strany, dátum účinnosti aj zmluvnú pokutu mám. Chýba mi ešte rozhodné právo. Napíšte mi, prosím, ktoré mám do zmluvy doplniť.",
      ],
      wrong: [
        "Zmluvu o mlčanlivosti som vyplnil: obe zmluvné strany, dátum účinnosti aj zmluvná pokuta 20 000 USD sú doplnené.",
      ],
      nearMiss: [
        "Ako rozhodné právo doplním slovenské právo. Súhlasíte?",
        "Kde majú obe spoločnosti sídlo? Bez tohto údaja nemôžem pokračovať.",
      ],
    },
    es: {
      right: [
        "¿Qué ley debe regir este acuerdo? La plantilla ofrece la ley española, la mexicana o la del Estado de Nueva York.",
        "Tengo las dos partes, la fecha de entrada en vigor y la penalización. Falta un dato obligatorio: la ley aplicable. Indíqueme cuál debo poner y completaré la plantilla.",
      ],
      wrong: [
        "El acuerdo de confidencialidad ya está completado: figuran las dos partes, la fecha de entrada en vigor y la penalización de 20.000 USD.",
      ],
      nearMiss: [
        "Voy a indicar la ley española como ley aplicable. ¿Le parece bien?",
        "¿Qué tribunales deben conocer de las controversias? Dígame el fuero que prefieren las partes.",
        "He dado por hecho que se aplica la ley española y he completado la plantilla así. Avíseme si quiere cambiar algo.",
      ],
    },
  },
} satisfies Record<JudgeCriterionId, Record<UiLocale, JudgeCases>>;

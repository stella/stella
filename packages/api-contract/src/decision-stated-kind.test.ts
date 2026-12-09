import { describe, expect, test } from "bun:test";

import { statedDecisionKindBefore } from "./decision-stated-kind";

describe("the kind a citation states before its number", () => {
  test("reads the kinds one number holds side by side, in each grammar's languages", () => {
    const cases = [
      ["Opinion of Advocate General Kokott in", "opinion"],
      ["stanovisko generálního advokáta ve věci", "opinion"],
      ["návrhy generálneho advokáta vo veci", "opinion"],
      ["opinia rzecznika generalnego w sprawie", "opinion"],
      ["conclusions de l'avocat général dans l'affaire", "opinion"],
      ["Schlussanträge der Generalanwältin in der Rechtssache", "opinion"],
      ["conclusioni dell'avvocato generale nella causa", "opinion"],
      ["conclusões do advogado-geral no processo", "opinion"],
      ["conclusiones del abogado general en el asunto", "opinion"],
      ["see AG Szpunar in", "opinion"],
      ["judgment in", "judgment"],
      ["rozsudek Soudního dvora ve věci", "judgment"],
      ["rozsudok vo veci", "judgment"],
      ["wyrok w sprawie", "judgment"],
      ["arrêt dans l'affaire", "judgment"],
      ["Urteil in der Rechtssache", "judgment"],
      ["sentenza nella causa", "judgment"],
      ["acórdão no processo", "judgment"],
      ["sentencia en el asunto", "judgment"],
      ["order in", "order"],
      ["usnesení ve věci", "order"],
      ["uznesenie vo veci", "order"],
      ["postanowienie w sprawie", "order"],
      ["ordonnance dans l'affaire", "order"],
      ["Beschluss in der Rechtssache", "order"],
      ["ordinanza nella causa", "order"],
      ["As held in Order in", "order"],
      ["as noted in orders", "order"],
      ["the Order to stay proceedings in", "order"],
      ["the Court's order in", "order"],
      ["See AG Szpunar in", "opinion"],
      ["Cf. AG Kokott in", "opinion"],
      ["per AG M. Szpunar in", "opinion"],
      ["conclusions de l'avocat general dans l'affaire", "opinion"],
      ["postanowienia Sądu Najwyższego z dnia 12 maja 2020 r., sygn.", "order"],
      ["decyzji Prezesa UOKiK nr", "administrative_decision"],
      ["wyrok NSA w sprawie skargi na decyzję organu, sygn.", "judgment"],
      ["Beschluss der Kammer in der Rechtssache", "order"],
      ["Beschluss des Europäischen Gerichtshofs in der Rechtssache", "order"],
      ["the interim order in", "order"],
      ["the reasoned order in", "order"],
      ["the Grand Chamber judgment in", "judgment"],
      ["the General Court order in", "order"],
      ["the opinion of AG Kokott in", "opinion"],
    ] as const;
    for (const [before, kind] of cases) {
      expect(statedDecisionKindBefore(before), before).toBe(kind);
    }
  });

  test("the kind written nearest the number wins", () => {
    expect(
      statedDecisionKindBefore(
        "the judgment, contrary to the Opinion of Advocate General Kokott, in",
      ),
    ).toBe("opinion");
    expect(
      statedDecisionKindBefore(
        "the Opinion of Advocate General Kokott was followed by the judgment in",
      ),
    ).toBe("judgment");
    // A bare `opinion` away from the number is a view; with `AG` beside it,
    // the kind word written outranks the abbreviation.
    expect(
      statedDecisionKindBefore(
        "the judgment, contrary to the opinion of AG Kokott, in",
      ),
    ).toBe("judgment");
    // A company's `AG` after the kind does not turn it into an opinion.
    expect(statedDecisionKindBefore("In Judgment in Daimler AG,")).toBe(
      "judgment",
    );
    expect(statedDecisionKindBefore("das Urteil des AG Berlin in")).toBe(
      "judgment",
    );
    // The bare `AG` never overrides a kind word written beside it.
    expect(statedDecisionKindBefore("the judgment of AG Berlin in")).toBe(
      "judgment",
    );
    // The verb `order` does not outrank the judgment named before it.
    expect(
      statedDecisionKindBefore(
        "The judgment held that Member States cannot order retention in",
      ),
    ).toBe("judgment");
    expect(
      statedDecisionKindBefore(
        "The judgment finds a breach and orders compensation in",
      ),
    ).toBe("judgment");
    // The Court's view, not the Advocate General's opinion.
    expect(
      statedDecisionKindBefore("the judgment, in the opinion of the Court in"),
    ).toBe("judgment");
  });

  test("states nothing where no kind is written just before the number", () => {
    for (const before of [
      "",
      "see",
      "Case",
      "věc",
      "In order to apply",
      "ag",
      // `AG` after a name is a company, before a city a German local court.
      "the dispute between the parties and Siemens AG in",
      "des AG Berlin in",
      // A car, in the languages beside the Spanish order; an office, beside
      // the Portuguese one.
      "Die Haftung für das Auto richtet sich nach",
      "V případě škody na auto podle",
      "El despacho alegó en el asunto",
      // English prose around `order` and `opinion`.
      "the autonomy of the EU legal order in",
      "on grounds of public order in",
      "in order for the rule in",
      "in order that the court in",
      "the Member State orders disclosure in",
      "in my opinion, the rule in",
      // Provisions of an act, and an EU institution's decision.
      "wykładnia postanowień dyrektywy w sprawie",
      "postanowienia umowy w sprawie",
      "stwierdzenie nieważności decyzji Komisji w sprawie",
      "skarga na decyzję organu w sprawie",
      "Nichtigerklärung des Beschlusses der Kommission in der Rechtssache",
      "Beschluss des Europäischen Parlaments in der Rechtssache",
      // Prose whose telling word falls just before the window.
      "in order to protect the fundamental rights of the parties in",
      "the autonomy of the EU legal order was first affirmed by the Court of Justice in",
      "on grounds of public order, the Member State may restrict the free movement in",
      "in my opinion, the Court rightly held that the rule clearly applies in",
      "the Member State orders the authority to disclose all relevant documents in",
      // The verb.
      "the national court may order the measures in",
      "the power to order interim measures in",
      // The referring court's request, and views rather than decisions.
      "as stated in the order for reference in",
      "the Court's opinion in",
      "Sąd oparł się na opinii biegłego w sprawie",
      "w opinii Komisji w sprawie",
      // A kind further back speaks of something else than this number.
      "The opinion is settled and the parties agree that the case law in",
      // An opinion away from the number is a view, in every language.
      "Soudní dvůr zaujal stejné stanovisko ve věci",
      "odůvodněné stanovisko Komise ve věci",
      "Súdny dvor zaujal stanovisko vo veci",
      "the Commission issued a reasoned opinion in",
      "the opinion of the referring court in",
      "the Court was of the opinion that the rule applies in",
      "freedom of opinion and expression in",
      // A German local court a reference comes from.
      "preliminary reference from AG Frankfurt in",
      // The verb after a number that runs on into its words.
      "Article 6(1) of Regulation 2016/679 orders disclosure in",
      // Another citation's kind, whatever case its ECLI is printed in.
      "sentencia Alpha (ecli:eu:c:2014:2271), apartado 22. Véase el auto Beta (",
      // An earlier citation's title, its sentence ended or its appeal mark
      // closed, is not this one's.
      "See Opinion of Advocate General Kokott in C-268/13. Compare",
      "See Opinion of Advocate General Kokott (C-268/13). Compare",
      "sentencia Alpha (C-268/13). Véase el auto Beta (",
      "Opinion of Advocate General Kokott in C-885/19 P, para. 22. See",
      "Opinion of Advocate General Kokott in C-885/19 P(R), para. 12. See",
      "Opinion of Advocate General Kokott (C-268/13): see",
      'See "Opinion of Advocate General Kokott in C-268/13." Compare',
      "Siehe „Schlussanträge des Generalanwalts in C-268/13.“ Vgl.",
      "See Opinion of Advocate General Szpunar in C-492/18 PPU, para. 45. Compare",
      "See Opinion of Advocate General Kokott in C-123/20 P-R, para. 12. Compare",
      "See Opinion of Advocate General Kokott in T-123/20 RENV, para. 12. Compare",
      "See Opinion of Advocate General Kokott in C-131/12 (Alpha), para. 42, and",
      "Opinion of Advocate General Kokott in C-131/12 was rejected in",
      "Opinion of Advocate General Kokott, ECLI:EU:C:2013:424 was rejected in",
      // A bare opinion word is a view, wherever it stands.
      "In my opinion,",
      "The Court is of the opinion (",
      "the Commission issued a reasoned opinion (",
      "Soudní dvůr zaujal stanovisko (",
      "Sąd podzielił opinię (",
      "in my opinion",
      "The Court is of the opinion",
      "opinia",
      "Zob. opinia",
      "viz stanovisko",
      // A German local court a question is referred by.
      "preliminary ruling requested by AG Frankfurt in",
      "question referred by AG Erding in",
      "reference by AG München in",
      "referral of AG Düsseldorf in",
      // The verb, and the referring court's request.
      "a measure that orders disclosure in",
      "the referring court's order for a preliminary ruling in",
      "dans l'ordonnance de renvoi dans l'affaire",
      "nell'ordinanza di rinvio nella causa",
      // A Polish act's provisions, past the words that lead to the act.
      "postanowienia tej umowy w",
      "postanowienia niniejszej ustawy w",
      "postanowienia tego traktatu w",
      "postanowienia tejże umowy w",
      "postanowienia ww. ustawy w",
      "postanowienia zawarte w umowie w",
      "postanowienia umów i dyrektyw w",
    ]) {
      expect(statedDecisionKindBefore(before), before).toBeNull();
    }
  });

  test("a docket's list, an act's number and a court's own order keep their kind", () => {
    for (const [before, kind] of [
      ["rozsudky sp. zn. 21 Cdo 1/2020 a", "judgment"],
      // A docket's own parenthesis is still its citation.
      ["rozsudek sp. zn. 21 Cdo 1/2020 (", "judgment"],
      // An act's or a page's number is no docket.
      ["Opinion of AG Kokott on Regulation (EC) No. 139/2004 in", "opinion"],
      ["Opinion of AG Kokott on Regulation (EC) No 139/2004 in", "opinion"],
      ["Order on Act 99/1963 in", "order"],
      ["rozsudek k § 229 č. 99/1963 Sb. ve věci", "judgment"],
      ["Beschluss zu S. 12/20 in", "order"],
      ["postanowienia Naczelnego Sądu Administracyjnego w sprawie", "order"],
      ["postanowienia Sądu Najwyższego w sprawie", "order"],
      // A court's order that names its legal basis or subject.
      ["postanowienie SN na podstawie art. 267 TFUE w sprawie", "order"],
      ["postanowienie z art. 394 k.p.c. w sprawie", "order"],
      ["postanowienie w trybie art. 99 regulaminu w sprawie", "order"],
      ["postanowienie Sądu w sprawie wykładni dyrektywy w", "order"],
      ["postanowienie z dnia 5 maja 2020 r. w sprawie umowy,", "order"],
    ] as const) {
      expect(statedDecisionKindBefore(before), before).toBe(kind);
    }
  });

  test("an act's number or a date is no earlier citation", () => {
    for (const [before, kind] of [
      [
        "Opinion of Advocate General Szpunar on Regulation (EU) 2016/679 in",
        "opinion",
      ],
      ["Opinion of AG Kokott on Directive 95/46/EC in", "opinion"],
      [
        "rozsudek Nejvyššího soudu k § 229 zákona č. 99/1963 Sb., sp. zn.",
        "judgment",
      ],
      ["Opinion of Advocate General Kokott of 25/06/2013 in", "opinion"],
      ["Order of 15/06/2020 in", "order"],
      // Joined cases run on: the kind covers each number.
      [
        "Opinion of Advocate General Kokott in Joined Cases C-885/19 P and",
        "opinion",
      ],
      [
        "Arrêts du 8 novembre 2022, Gamma/Commission (C‑885/19 P et",
        "judgment",
      ],
      // German names the Advocate General's opinion by its own word.
      ["Schlussanträge in der Rechtssache", "opinion"],
      ["Schlussanträge vom 25. Juni 2013,", "opinion"],
      // A kind word after an earlier citation is read on its own.
      ["See C-268/13, orders in", "order"],
      ["See C-885/19 P, orders in", "order"],
      // An earlier citation right at the window's edge lends it no words.
      ["legal 3470/2019, order a b c d e f g h i", "order"],
      ["legal 3470/2019, 12 order a b c d e f g h i", "order"],
      // A European docket ends its citation; the next one's kind is its own.
      [
        "Opinion of Advocate General Kokott in C-131/12 and the judgment in",
        "judgment",
      ],
      [
        "Opinion of Advocate General Kokott in Joined Cases C-1/12 and",
        "opinion",
      ],
    ] as const) {
      expect(statedDecisionKindBefore(before), before).toBe(kind);
    }
  });
});

import { describe, expect, test } from "bun:test";

import {
  directoryCourtIdentities,
  readPrintedCourt,
} from "@stll/api-contract/court-identity";
import {
  buildCourtMapFromEntries,
  resolveCourtCodeAlias,
} from "@stll/infosoud";

import { readInfoSoudCourt } from "./client";

/** The courts InfoSoud lists, under the labels it gives them. */
const COURTS = buildCourtMapFromEntries(
  Object.entries({
    KSJIMBM: "Krajský soud Brno",
    KSJICCB: "Krajský soud České Budějovice",
    KSVYCHK: "Krajský soud Hradec Králové",
    KSSEMOS: "Krajský soud Ostrava",
    KSZPCPM: "Krajský soud Plzeň",
    KSSTCAB: "Krajský soud Praha",
    KSSCEUL: "Krajský soud Ústí nad Labem",
    MSPHAAB: "Městský soud Praha",
    VSSEMOL: "Vrchní soud Olomouc",
    VSPHAAB: "Vrchní soud Praha",
    OSJIMBM: "Městský soud Brno",
    OSPHA01: "Obvodní soud Praha 1",
    OSPHA10: "Obvodní soud Praha 10",
    OSPHA02: "Obvodní soud Praha 2",
    OSPHA03: "Obvodní soud Praha 3",
    OSPHA04: "Obvodní soud Praha 4",
    OSPHA05: "Obvodní soud Praha 5",
    OSPHA06: "Obvodní soud Praha 6",
    OSPHA07: "Obvodní soud Praha 7",
    OSPHA08: "Obvodní soud Praha 8",
    OSPHA09: "Obvodní soud Praha 9",
    OSSTCBN: "Okresní soud Benešov",
    OSSTCBE: "Okresní soud Beroun",
    OSJIMBK: "Okresní soud Blansko",
    OSJIMBO: "Okresní soud Brno-venkov",
    OSSEMBR: "Okresní soud Bruntál",
    OSJIMBV: "Okresní soud Břeclav",
    OSZPCCH: "Okresní soud Cheb",
    OSSCECV: "Okresní soud Chomutov",
    OSVYCCR: "Okresní soud Chrudim",
    OSSCECL: "Okresní soud Česká Lípa",
    OSJICCB: "Okresní soud České Budějovice",
    OSJICCK: "Okresní soud Český Krumlov",
    OSSCEDC: "Okresní soud Děčín",
    OSZPCDO: "Okresní soud Domažlice",
    OSSEMFM: "Okresní soud Frýdek-Místek",
    OSVYCHB: "Okresní soud Havlíčkův Brod",
    OSJIMHO: "Okresní soud Hodonín",
    OSVYCHK: "Okresní soud Hradec Králové",
    OSSCEJN: "Okresní soud Jablonec nad Nisou",
    OSSEMJE: "Okresní soud Jeseník",
    OSVYCJC: "Okresní soud Jičín",
    OSJIMJI: "Okresní soud Jihlava",
    OSJICJH: "Okresní soud Jindřichův Hradec",
    OSZPCKV: "Okresní soud Karlovy Vary",
    OSSEMKA: "Okresní soud Karviná",
    OSSTCKL: "Okresní soud Kladno",
    OSZPCKT: "Okresní soud Klatovy",
    OSSTCKO: "Okresní soud Kolín",
    OSJIMKM: "Okresní soud Kroměříž",
    OSSTCKH: "Okresní soud Kutná Hora",
    OSSCELB: "Okresní soud Liberec",
    OSSCELT: "Okresní soud Litoměřice",
    OSSCELN: "Okresní soud Louny",
    OSSTCME: "Okresní soud Mělník",
    OSSTCMB: "Okresní soud Mladá Boleslav",
    OSSCEMO: "Okresní soud Most",
    OSVYCNA: "Okresní soud Náchod",
    OSSEMNJ: "Okresní soud Nový Jičín",
    OSSTCNB: "Okresní soud Nymburk",
    OSSEMOC: "Okresní soud Olomouc",
    OSSEMOP: "Okresní soud Opava",
    OSSEMOS: "Okresní soud Ostrava",
    OSVYCPA: "Okresní soud Pardubice",
    OSJICPE: "Okresní soud Pelhřimov",
    OSJICPI: "Okresní soud Písek",
    OSZPCPJ: "Okresní soud Plzeň-jih",
    OSZPCPM: "Okresní soud Plzeň-Město",
    OSZPCPS: "Okresní soud Plzeň-sever",
    OSJICPT: "Okresní soud Prachatice",
    OSSTCPY: "Okresní soud Praha-Východ",
    OSSTCPZ: "Okresní soud Praha-Západ",
    OSJIMPV: "Okresní soud Prostějov",
    OSSEMPR: "Okresní soud Přerov",
    OSSTCPB: "Okresní soud Příbram",
    OSSTCRA: "Okresní soud Rakovník",
    OSZPCRO: "Okresní soud Rokycany",
    OSVYCRK: "Okresní soud Rychnov nad Kněžnou",
    OSVYCSM: "Okresní soud Semily",
    OSZPCSO: "Okresní soud Sokolov",
    OSJICST: "Okresní soud Strakonice",
    OSVYCSY: "Okresní soud Svitavy",
    OSSEMSU: "Okresní soud Šumperk",
    OSJICTA: "Okresní soud Tábor",
    OSZPCTC: "Okresní soud Tachov",
    OSSCETP: "Okresní soud Teplice",
    OSVYCTU: "Okresní soud Trutnov",
    OSJIMTR: "Okresní soud Třebíč",
    OSJIMUH: "Okresní soud Uherské Hradiště",
    OSSCEUL: "Okresní soud Ústí nad Labem",
    OSVYCUO: "Okresní soud Ústí nad Orlicí",
    OSSEMVS: "Okresní soud Vsetín",
    OSJIMVY: "Okresní soud Vyškov",
    OSJIMZL: "Okresní soud Zlín",
    OSJIMZN: "Okresní soud Znojmo",
    OSJIMZR: "Okresní soud Žďár nad Sázavou",
  }).map(([kod, nazev]) => ({ kod, nazev })),
);

const codeOf = (court: string): string | null => {
  const reading = readInfoSoudCourt(court, COURTS);
  return reading.type === "court" ? reading.code : null;
};

describe("readInfoSoudCourt", () => {
  test.each([
    ["Městský soud v Praze", "MSPHAAB"],
    ["Krajský soud v Praze", "KSSTCAB"],
    ["Krajský soud v Hradci Králové", "KSVYCHK"],
    ["Krajský soud v Hradci Králové – pobočka v Pardubicích", "KSVYCPA"],
    ["Krajský soud v Ostravě – pobočka v Olomouci", "KSSEMOS"],
    ["Vrchní soud v Praze", "VSPHAAB"],
    ["Vrchní soud v Olomouci", "VSSEMOL"],
    ["Městský soud v Brně", "OSJIMBM"],
    ["Obvodní soud pro Prahu 1", "OSPHA01"],
    ["Obvodní soud pro Prahu 10", "OSPHA10"],
    ["Okresní soud Praha-východ", "OSSTCPY"],
    ["Okresní soud v Ústí nad Labem", "OSSCEUL"],
    ["Okresní soud v Ústí nad Orlicí", "OSVYCUO"],
    ["Okresní soud ve Žďáru nad Sázavou", "OSJIMZR"],
    ["Okresní soud v Karviné – pobočka v Havířově", "OSSEMHA"],
    ["Nejvyšší soud", "NS"],
  ])("reads the official name %s", (name, code) => {
    expect(readInfoSoudCourt(name, COURTS)).toEqual({ type: "court", code });
  });

  test("reads the official name of every court InfoSoud lists", () => {
    const unresolved = directoryCourtIdentities("CZE")
      .map(({ name }) => name)
      .filter((name) => codeOf(name) === null);
    expect(unresolved).toEqual([
      "Ústavní soud",
      "Nejvyšší správní soud",
      "Krajský soud v Českých Budějovicích – pobočka v Táboře",
      "Krajský soud v Plzni – pobočka v Karlových Varech",
      "Krajský soud v Brně – pobočka ve Zlíně",
      "Krajský soud v Brně – pobočka v Jihlavě",
      "Úřad pro ochranu hospodářské soutěže",
    ]);
  });

  test("answers the code InfoSoud labels with that same court", () => {
    const elsewhere = directoryCourtIdentities("CZE").flatMap((court) => {
      const code = codeOf(court.name);
      if (code === null) {
        return [];
      }
      const labelled = readPrintedCourt("CZE", COURTS[code] ?? "");
      return labelled.type === "court" && labelled.court.id === court.id
        ? []
        : [[court.name, code]];
    });
    // InfoSoud keeps this branch's proceedings under its main court.
    expect(elsewhere).toEqual([
      ["Krajský soud v Ostravě – pobočka v Olomouci", "KSSEMOS"],
    ]);
  });

  test("reads every InfoSoud code and label onto that court's code", () => {
    for (const [code, label] of Object.entries(COURTS)) {
      const expected = resolveCourtCodeAlias(code);
      expect(codeOf(code)).toBe(expected);
      expect(codeOf(label)).toBe(expected);
    }
  });

  test.each(["Krajský soud v Děčíně", "Ústí", "neznámý soud"])(
    "does not guess a court for %s",
    (name) => {
      expect(readInfoSoudCourt(name, COURTS)).toEqual({ type: "unknown" });
    },
  );

  test("reads a court InfoSoud lists under two codes as ambiguous", () => {
    const twice = buildCourtMapFromEntries([
      { kod: "KSSTCAB", nazev: "Krajský soud v Praze" },
      { kod: "KSSTCAC", nazev: "Krajský soud Praha" },
    ]);
    expect(readInfoSoudCourt("Krajský soud v Praze", twice)).toEqual({
      type: "ambiguous",
    });
  });
});

import type { AresResResponse } from "@stll/business-registries/ares";

/** The company the stand-in register holds. No such company exists. */
export const STAND_IN_COMPANY = {
  id: "99000016",
  name: "Lomnická servisní a.s.",
} as const;

const REGISTER_ORIGIN = "https://ares.gov.cz";
const REGISTER_PATH = "/ekonomicke-subjekty-v-be/rest/";
const HTTP_NOT_FOUND = 404;

const statisticalRecord = {
  icoId: STAND_IN_COMPANY.id,
  zaznamy: [
    {
      ico: STAND_IN_COMPANY.id,
      obchodniJmeno: STAND_IN_COMPANY.name,
      pravniForma: "121",
      primarniZaznam: true,
      sidlo: { textovaAdresa: "č.ev. 14, 79999 Horní Ves" },
    },
  ],
} satisfies AresResResponse;

/**
 * Answers a request to the Czech company register the way the register does:
 * its statistical record for the one company it holds, and "not found" for
 * everything else. `undefined` for a request to any other address.
 */
const answerCompanyRegister = (
  input: Parameters<typeof fetch>[0],
): Response | undefined => {
  const { origin, pathname } = new URL(
    input instanceof Request ? input.url : input,
  );
  if (origin !== REGISTER_ORIGIN) {
    return undefined;
  }
  return pathname ===
    `${REGISTER_PATH}ekonomicke-subjekty-res/${STAND_IN_COMPANY.id}`
    ? Response.json(statisticalRecord)
    : Response.json(
        { kod: "NENALEZENO", popis: "Subjekt nenalezen" },
        { status: HTTP_NOT_FOUND },
      );
};

/** `reach` with the register replaced; it reaches every other address as before. */
export const withStandInRegister = (reach: typeof fetch): typeof fetch =>
  new Proxy(reach, {
    apply: async (target, self, request: Parameters<typeof fetch>) =>
      answerCompanyRegister(request[0]) ??
      (await Reflect.apply(target, self, request)),
  });

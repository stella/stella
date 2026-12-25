// Dev-only preload the journeys' stack adds to its API server, so a screen
// that shows a company needs no public register.
import { withStandInRegister } from "@/api/dev/stand-in-company-registry";
import { requireLocalDevOpen } from "@/api/runtime-mode";

requireLocalDevOpen("The stand-in company register");

globalThis.fetch = withStandInRegister(globalThis.fetch);

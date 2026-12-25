import { panic } from "better-result";
// `bun test --preload` module that serves one mutated source file.
//
// The change exists only in the test process: nothing is written to the
// checkout, so runs can go side by side and an interrupted run leaves nothing
// to restore. It records that the module was loaded, because a mutant no test
// loads is a different finding from one the tests loaded and missed.
import { plugin } from "bun";
import { readFileSync, writeFileSync } from "node:fs";

import { regExpEscape } from "@stll/text-normalize";

import { applyMutant } from "./mutants";
import { MUTANT_ENV, parseMutantRequest } from "./request";

const request = parseMutantRequest(
  process.env[MUTANT_ENV] ?? panic(`${MUTANT_ENV} is not set`),
);

const exactly = (path: string) => new RegExp(`^${regExpEscape(path)}$`, "u");

plugin({
  name: "load-mutant",
  setup(build) {
    build.onLoad({ filter: exactly(request.file) }, () => {
      writeFileSync(request.loadedMarker, "");
      return {
        contents: applyMutant(readFileSync(request.file, "utf-8"), request),
        loader: request.file.endsWith("x") ? "tsx" : "ts",
      };
    });
  },
});

// Bun loads plugin workers independently from the config module. Set the
// read-only defaults in each worker before the plugin captures its environment.
import "../tailwind-lint-cache.ts";

export { default } from "oxlint-tailwindcss";

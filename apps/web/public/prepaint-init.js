/**
 * The OS colour scheme and the local hour are browser-only; all saved
 * preferences are rendered by SSR.
 */
(function () {
  const el = document.documentElement;
  const theme = el.dataset["theme"];
  const dark =
    theme === "dark" ||
    (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  if (theme === "system") {
    el.classList.toggle("dark", dark);
    el.style.colorScheme = dark ? "dark" : "light";
  }
  // Dark windows paint near-black before the stylesheet arrives.
  if (dark) {
    el.style.backgroundColor = "#0c0c0d";
  }
  // The sign-in sky follows the local hour: each phase starts at its hour and
  // lasts until the next one. packages/ui/src/lib/auth-sky.logic.ts owns the
  // phases; scripts/auth-sky.test.ts runs this script through every hour.
  const hour = new Date().getHours();
  /** @type {string} */
  let sky = "dusk";
  for (const [start, phase] of /** @type {const} */ ([
    [5, "dawn"],
    [9, "day"],
    [17, "golden"],
    [20, "dusk"],
  ])) {
    if (hour >= start) {
      sky = phase;
    }
  }
  el.dataset["sky"] = sky;
})();

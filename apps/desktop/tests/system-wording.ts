import type { DesktopPlatform } from "../src/shared/shortcut-keys";

type NamedSystem = Exclude<DesktopPlatform, "other">;

/**
 * What only one system's users know: its own name, inflected as each language
 * does, and the places only it has. A generic "system settings" is in lower
 * case and fits every system.
 */
const SYSTEM_WORDS = {
  mac: /\bmacOS\b|\bMac(?!h)\p{L}{0,4}|\bKeychain|\bkeychain|\bSystem Settings\b|\bFinder\b|\bmenu bar\b|Schlüsselbund|trousseau|[Kk]líčenk|[Kk]ľúčenk|llavero|[Vv]õtmehoid|kulcskarik|[Pp]ortachiavi|[Rr]aktin[ėeę]|[Aa]tslēgu saišķ|[Pp]ęk(?:u)? kluczy|chaveiro|سلسلة المفاتيح/u,
  windows: /\bWindows|\btaskbar\b|\bPC\b/u,
} as const satisfies Record<NamedSystem, RegExp>;

/** The systems `text` speaks of in words only their users know. */
export const systemsNamed = (text: string): NamedSystem[] =>
  (["mac", "windows"] as const).filter((system) =>
    SYSTEM_WORDS[system].test(text),
  );

/** The lines of `text` that speak only of a system other than `shown`. */
export const linesForAnotherSystem = (
  text: string,
  shown: NamedSystem,
): string[] =>
  text.split("\n").filter((line) => {
    const named = systemsNamed(line);
    return named.length > 0 && !named.includes(shown);
  });

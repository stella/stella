import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { installContentFont } from "@stll/pdf-engine/content";
import dejavuBold from "@stll/pdf-engine/fonts/DejaVuSans-Bold.ttf?url";
import dejavu from "@stll/pdf-engine/fonts/DejaVuSans.ttf?url";
import devanagari from "@stll/pdf-engine/fonts/NotoSansDevanagari-Subset.ttf?url";
import hangul from "@stll/pdf-engine/fonts/NotoSansKR-Subset.ttf?url";
import han from "@stll/pdf-engine/fonts/NotoSansSC-Subset.ttf?url";
import thai from "@stll/pdf-engine/fonts/NotoSansThai-Subset.ttf?url";

const FONT_TIMEOUT_MS = 15_000;
const fontFor = (text: string, bold: boolean) => {
  if (/\p{Script=Hangul}/u.test(text)) {
    return hangul;
  }
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) {
    return han;
  }
  if (/\p{Script=Thai}/u.test(text)) {
    return thai;
  }
  if (/\p{Script=Devanagari}/u.test(text)) {
    return devanagari;
  }
  if (
    /[^\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Inherited}\p{Script=Common}]/u.test(
      text,
    )
  ) {
    return bold ? dejavuBold : dejavu;
  }
  return null;
};

export const loadContentFont = async (
  text: string,
  bold: boolean,
  installed: Set<string>,
) => {
  const url = fontFor(text, bold);
  if (!url || installed.has(url)) {
    return true;
  }
  const response = await fetchWithTimeout(url, {
    timeout: { type: "total", ms: FONT_TIMEOUT_MS },
  });
  if (!response.ok) {
    return false;
  }
  const bytes = await readBodyWithIdleDeadline(response, {
    idleMs: FONT_TIMEOUT_MS,
    maxBytes: 4 * 1024 * 1024,
  });
  installContentFont(bytes, url === dejavuBold, false);
  installed.add(url);
  return true;
};

import { parse, TYPE } from "@formatjs/icu-messageformat-parser";
import type { MessageFormatElement } from "@formatjs/icu-messageformat-parser";

const HAS_WORD = /\p{L}{2}/u;

/**
 * The texts of a message that stand on the page whatever its values are: the
 * runs between its arguments, and those inside each plural or select option.
 * A tag does not end a run, because the page shows the words around it as one.
 */
export const fixedTexts = (message: string): string[] => {
  const texts: string[] = [];
  let run = "";
  const endRun = () => {
    const text = run.replaceAll(/\s+/gu, " ").trim();
    run = "";
    if (HAS_WORD.test(text)) {
      texts.push(text);
    }
  };
  const read = (elements: readonly MessageFormatElement[]) => {
    for (const element of elements) {
      if (element.type === TYPE.literal) {
        run += element.value;
        continue;
      }
      if (element.type === TYPE.tag) {
        read(element.children);
        continue;
      }
      endRun();
      if (element.type === TYPE.plural || element.type === TYPE.select) {
        for (const { value } of Object.values(element.options)) {
          read(value);
          endRun();
        }
      }
    }
  };
  read(parse(message));
  endRun();
  return [...new Set(texts)];
};

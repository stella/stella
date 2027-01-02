import { panic } from "better-result";

import {
  byteString,
  type PatternOccurrence,
  type WindowedRuleSet,
} from "@/api/lib/file-scan/archive";
import { pdfNamesInPlace } from "@/api/lib/file-scan/pdf-names";
import { pdfNameOffsets } from "@/api/lib/file-scan/pdf-tokens";
import type { Match, Scanner } from "@/api/lib/file-scan/scanner";

export const MAX_MATCH_BYTES = 4096;

type Pattern = string | RegExp | { pdfName: string };
type Signature = {
  name: string;
  description: string;
  verdict: "malicious" | "suspicious";
  patterns: Record<string, Pattern>;
  matches: (text: string) => boolean;
  mode: "presence" | "count";
};

function* spans(text: string, pattern: Pattern, start = 0) {
  if (typeof pattern === "string") {
    const offset = text.indexOf(pattern, start);
    if (offset !== -1) {
      yield { offset, length: pattern.length };
    }
    return;
  }
  if ("pdfName" in pattern) {
    // Match a whole PDF name, including its delimiter in archive evidence.
    const { pdfName } = pattern;
    const first = pdfNameOffsets(text, pdfName, start).next();
    if (!first.done) {
      yield { offset: first.value, length: pdfName.length + 1 };
    }
    return;
  }
  if (!pattern.global) {
    panic("Signature patterns require global matching");
  }
  // Count overlapping starts, including relationships sharing a closing tag.
  for (let cursor = start; cursor < text.length;) {
    pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (match === null) {
      return;
    }
    const { index: offset } = match;
    const length = match[0].length;
    if (length <= MAX_MATCH_BYTES) {
      yield { offset, length };
    }
    cursor = offset + 1;
  }
}

function signature<K extends string>({
  name,
  description,
  verdict,
  patterns,
  ...condition
}: {
  name: string;
  description: string;
  verdict: Signature["verdict"];
  patterns: Record<K, Pattern>;
} & (
  | {
      mode: "presence";
      matches: (
        has: (key: K, start?: number, end?: number) => boolean,
      ) => boolean;
    }
  | { mode: "count"; matches: (count: (key: K) => number) => boolean }
)): Signature {
  return {
    name,
    description,
    verdict,
    patterns,
    mode: condition.mode,
    matches(text) {
      if (condition.mode === "presence") {
        return condition.matches((key, start, end) => {
          const first = spans(text, patterns[key], start).next();
          return (
            !first.done && (end === undefined || first.value.offset <= end)
          );
        });
      }
      return condition.matches((key) => {
        let count = 0;
        for (const _span of spans(text, patterns[key])) {
          count++;
        }
        return count;
      });
    },
  };
}

const signatures = [
  signature({
    name: "embedded_pe_executable",
    description: "Embedded PE/MZ executable signature found",
    verdict: "suspicious",
    patterns: {
      mz: "MZ",
      pe: "PE\x00\x00",
    },
    mode: "presence",
    matches: (has) => has("mz", 64) && has("pe", 64),
  }),
  signature({
    name: "embedded_elf",
    description: "Embedded ELF (Linux) executable signature found",
    verdict: "suspicious",
    patterns: {
      elf: "\x7F\x45\x4C\x46",
    },
    mode: "presence",
    matches: (has) => has("elf", 64),
  }),
  signature({
    name: "embedded_macho_64",
    description: "Embedded Mach-O 64-bit executable signature found",
    verdict: "suspicious",
    patterns: {
      macho1: "\xCF\xFA\xED\xFE",
      macho2: "\xFE\xED\xFA\xCF",
    },
    mode: "presence",
    matches: (has) => has("macho1", 64) || has("macho2", 64),
  }),
  signature({
    name: "embedded_macho_32",
    description: "Embedded Mach-O 32-bit executable signature found",
    verdict: "suspicious",
    patterns: {
      macho1: "\xCE\xFA\xED\xFE",
      macho2: "\xFE\xED\xFA\xCE",
    },
    mode: "presence",
    matches: (has) => has("macho1", 64) || has("macho2", 64),
  }),
  signature({
    name: "ooxml_macros",
    description: "Document contains VBA macro project (vbaProject.bin)",
    verdict: "suspicious",
    patterns: {
      content_types: "[Content_Types].xml",
      vba: "vbaProject.bin",
    },
    mode: "presence",
    matches: (has) => has("content_types") && has("vba"),
  }),
  signature({
    name: "ole2_container",
    description: "File is a legacy OLE2 compound document",
    verdict: "suspicious",
    patterns: {
      magic: "\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1",
    },
    mode: "presence",
    matches: (has) => has("magic", 0, 0),
  }),
  signature({
    name: "office_macro_suspicious_words",
    description: "Office macro contains suspicious VBA keywords",
    verdict: "malicious",
    patterns: {
      a1: /AutoOpen/giu,
      a2: /Document_Open/giu,
      a3: /Workbook_Open/giu,
      b1: /CreateObject/giu,
      b2: /WScript\.Shell/giu,
      b3: /Shell\(/giu,
      b4: /PowerShell/giu,
      b5: /cmd\.exe/giu,
    },
    mode: "presence",
    matches: (has) =>
      (has("a1") || has("a2") || has("a3")) &&
      (has("b1") || has("b2") || has("b3") || has("b4") || has("b5")),
  }),
  signature({
    name: "ooxml_xxe_entity",
    description: "Document contains XML external entity declaration (XXE)",
    verdict: "malicious",
    patterns: {
      entity: /<!ENTITY/giu,
      system: /SYSTEM/giu,
      public: /PUBLIC/giu,
    },
    mode: "presence",
    matches: (has) => has("entity") && (has("system") || has("public")),
  }),
  signature({
    name: "ooxml_external_relationship",
    description: "Document contains external relationship target",
    verdict: "suspicious",
    patterns: {
      external:
        /<Relationship[^>]{0,1035}TargetMode[ \t\r\n\v\f]{0,8}=[ \t\r\n\v\f]{0,8}("External"|'External')/giu,
      hyperlink:
        /<Relationship[^>]{0,512}\/hyperlink("|')[^>]{0,512}TargetMode[ \t\r\n\v\f]{0,8}=[ \t\r\n\v\f]{0,8}("External"|'External')/giu,
    },
    mode: "count",
    matches: (count) => count("external") > count("hyperlink"),
  }),
  signature({
    name: "ooxml_activex",
    description: "Document contains ActiveX controls",
    verdict: "malicious",
    patterns: {
      content_types: "[Content_Types].xml",
      activex: /activeX/giu,
    },
    mode: "presence",
    matches: (has) => has("content_types") && has("activex"),
  }),
  signature({
    name: "html_external_reference",
    description: "HTML contains an external resource reference",
    verdict: "suspicious",
    patterns: {
      doctype: /<!doctype[ \t\r\n\v\f]+html(?:[ \t\r\n\v\f>])/giu,
      html: /<html(?:[ \t\r\n\v\f>])/giu,
      head: /<head(?:[ \t\r\n\v\f>])/giu,
      body: /<body(?:[ \t\r\n\v\f>])/giu,
      attribute:
        /<(?:img|image|script|iframe|frame|video|audio|source|object|embed|input|body|table|td)[^>]{0,1024}(?:src|srcset|poster|data|background|href|xlink:href)[ \t\r\n\v\f]{0,8}=[ \t\r\n\v\f]{0,8}("|')(?:https?:|ftp:|file:|\/\/)/giu,
      link: /<link[^>]{0,1024}href[ \t\r\n\v\f]{0,8}=[ \t\r\n\v\f]{0,8}("|')(?:https?:|ftp:|file:|\/\/)/giu,
      base: /<base(?:[ \t\r\n\v\f>])/giu,
      refresh:
        /<meta[^>]{0,1024}http-equiv[ \t\r\n\v\f]{0,8}=[ \t\r\n\v\f]{0,8}("|')refresh("|')/giu,
      css: /(?:@import|url\()[ \t\r\n\v\f]{0,8}("|')?(?:https?:|ftp:|file:|\/\/)/giu,
    },
    mode: "presence",
    matches: (has) =>
      (has("doctype", 0, 4096) ||
        has("html", 0, 4096) ||
        has("head", 0, 4096) ||
        has("body", 0, 4096)) &&
      (has("attribute") ||
        has("link") ||
        has("base") ||
        has("refresh") ||
        has("css")),
  }),
  signature({
    name: "odf_external_reference",
    description: "ODF contains an external resource reference",
    verdict: "suspicious",
    patterns: {
      href: /<(?:draw:image|draw:object|draw:object-ole|draw:frame)[^>]{0,1024}xlink:href[ \t\r\n\v\f]{0,8}=[ \t\r\n\v\f]{0,8}("|')(?:https?:|ftp:|file:|\/\/)/giu,
    },
    mode: "presence",
    matches: (has) => has("href"),
  }),
  signature({
    name: "rtf_external_reference",
    description: "RTF contains an external resource field",
    verdict: "suspicious",
    patterns: {
      header: /\{\\rtf/giu,
      field:
        /\\fldinst[ \t\r\n\v\f]{1,32}(?:INCLUDEPICTURE|INCLUDETEXT|IMPORT|LINK)(?:[ \t\r\n\v\f}])/giu,
      object_link: /\\objlink/giu,
    },
    mode: "presence",
    matches: (has) => has("header") && (has("field") || has("object_link")),
  }),
  signature({
    name: "ooxml_dde",
    description: "Document contains DDE field code (can execute commands)",
    verdict: "malicious",
    patterns: {
      dde: /DDE(AUTO)?[ \t\r\n\v\f(]/giu,
      instr: /instrText/giu,
    },
    mode: "presence",
    matches: (has) => has("dde") && has("instr"),
  }),
  signature({
    name: "ooxml_ole_object",
    description: "Document contains embedded OLE object",
    verdict: "suspicious",
    patterns: {
      content_types: "[Content_Types].xml",
      ole: /oleObject/giu,
    },
    mode: "presence",
    matches: (has) => has("content_types") && has("ole"),
  }),
  signature({
    name: "pdf_javascript_js",
    description: "PDF contains /JS action (embedded JavaScript)",
    verdict: "malicious",
    patterns: {
      header: "%PDF-",
      js: { pdfName: "/JS" },
      xfa: { pdfName: "/XFA" },
      acroform: { pdfName: "/AcroForm" },
    },
    mode: "presence",
    matches: (has) =>
      has("header") && has("js") && !(has("xfa") && has("acroform")),
  }),
  signature({
    name: "pdf_javascript_full",
    description: "PDF contains /JavaScript action (embedded JavaScript)",
    verdict: "malicious",
    patterns: {
      header: "%PDF-",
      js: { pdfName: "/JavaScript" },
      xfa: { pdfName: "/XFA" },
      acroform: { pdfName: "/AcroForm" },
    },
    mode: "presence",
    matches: (has) =>
      has("header") && has("js") && !(has("xfa") && has("acroform")),
  }),
  signature({
    name: "pdf_xfa_form_javascript",
    description: "PDF XFA form declares JavaScript form logic",
    verdict: "suspicious",
    patterns: {
      header: "%PDF-",
      js: { pdfName: "/JS" },
      javascript: { pdfName: "/JavaScript" },
      xfa: { pdfName: "/XFA" },
      acroform: { pdfName: "/AcroForm" },
    },
    mode: "presence",
    matches: (has) =>
      has("header") &&
      (has("js") || has("javascript")) &&
      has("xfa") &&
      has("acroform"),
  }),
  signature({
    name: "pdf_launch",
    description: "PDF contains /Launch action (can execute programs)",
    verdict: "malicious",
    patterns: {
      header: "%PDF-",
      launch: { pdfName: "/Launch" },
    },
    mode: "presence",
    matches: (has) => has("header") && has("launch"),
  }),
  signature({
    name: "pdf_submit_form",
    description: "PDF contains /SubmitForm action (can exfiltrate form data)",
    verdict: "suspicious",
    patterns: {
      header: "%PDF-",
      submit: { pdfName: "/SubmitForm" },
    },
    mode: "presence",
    matches: (has) => has("header") && has("submit"),
  }),
  signature({
    name: "pdf_goto_remote",
    description: "PDF contains /GoToR action (opens remote file)",
    verdict: "suspicious",
    patterns: {
      header: "%PDF-",
      goto: { pdfName: "/GoToR" },
    },
    mode: "presence",
    matches: (has) => has("header") && has("goto"),
  }),
  signature({
    name: "pdf_goto_embedded",
    description: "PDF contains /GoToE action (opens embedded file)",
    verdict: "suspicious",
    patterns: {
      header: "%PDF-",
      goto: { pdfName: "/GoToE" },
    },
    mode: "presence",
    matches: (has) => has("header") && has("goto"),
  }),
  signature({
    name: "pdf_rich_media",
    description: "PDF contains /RichMedia (embedded Flash/multimedia)",
    verdict: "suspicious",
    patterns: {
      header: "%PDF-",
      rich: { pdfName: "/RichMedia" },
    },
    mode: "presence",
    matches: (has) => has("header") && has("rich"),
  }),
  signature({
    name: "pdf_embedded_file",
    description: "PDF contains embedded file attachments",
    verdict: "suspicious",
    patterns: {
      header: "%PDF-",
      embed: "/EmbeddedFile",
    },
    mode: "presence",
    matches: (has) => has("header") && has("embed"),
  }),
  signature({
    name: "pdf_open_action_uri",
    description: "PDF contains auto-redirect (OpenAction with URI)",
    verdict: "suspicious",
    patterns: {
      header: "%PDF-",
      open: "/OpenAction",
      uri: "/URI",
    },
    mode: "presence",
    matches: (has) => has("header") && has("open") && has("uri"),
  }),
  signature({
    name: "svg_script_tag",
    description: "SVG contains script tag (potential XSS)",
    verdict: "suspicious",
    patterns: {
      svg: /<svg/giu,
      script: /<script/giu,
    },
    mode: "presence",
    matches: (has) => has("svg") && has("script"),
  }),
  signature({
    name: "svg_event_handler",
    description: "SVG contains event handler attributes (potential XSS)",
    verdict: "suspicious",
    patterns: {
      svg: /<svg/giu,
      onload: /on(load|error|click|mouseover|focus)[ \t\r\n\v\f]*=/giu,
    },
    mode: "presence",
    matches: (has) => has("svg") && has("onload"),
  }),
  signature({
    name: "svg_foreign_object",
    description: "SVG contains foreignObject (can embed arbitrary HTML)",
    verdict: "suspicious",
    patterns: {
      svg: /<svg/giu,
      foreign: /<foreignObject/giu,
    },
    mode: "presence",
    matches: (has) => has("svg") && has("foreign"),
  }),
  signature({
    name: "svg_javascript_uri",
    description: "SVG contains javascript: URI (potential XSS)",
    verdict: "suspicious",
    patterns: {
      svg: /<svg/giu,
      js: /javascript:/giu,
    },
    mode: "presence",
    matches: (has) => has("svg") && has("js"),
  }),
  signature({
    name: "svg_external_reference",
    description: "SVG contains external xlink:href reference",
    verdict: "suspicious",
    patterns: {
      svg: /<svg/giu,
      xlink1: /xlink:href[ \t\r\n\v\f]*=[ \t\r\n\v\f]*["']https?:/giu,
      xlink2: /href[ \t\r\n\v\f]*=[ \t\r\n\v\f]*["']data:/giu,
    },
    mode: "presence",
    matches: (has) => has("svg") && (has("xlink1") || has("xlink2")),
  }),
  signature({
    name: "eicar_test_file",
    description: "EICAR anti-malware test file found",
    verdict: "malicious",
    patterns: {
      eicar:
        "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*",
    },
    mode: "presence",
    matches: (has) => has("eicar"),
  }),
];

const byName = new Map(signatures.map((rule) => [rule.name, rule]));
export const signatureNames = signatures.map((rule) => rule.name);

const evaluate = (rule: Signature, text: string): Match | null =>
  rule.matches(text)
    ? {
        rule: rule.name,
        severity: rule.verdict === "malicious" ? "critical" : "suspicious",
        meta: { description: rule.description, verdict: rule.verdict },
      }
    : null;

/** The named rules' matches in `text`. */
export const evaluateSignatures = (
  names: readonly string[],
  text: string,
): Match[] =>
  names.flatMap((name) => {
    const rule = byName.get(name) ?? panic(`Unknown signature ${name}`);
    const match = evaluate(rule, text);
    return match === null ? [] : [match];
  });

/** The names a rule looks for, when it is about names alone. */
const pdfNamesOf = ({ patterns }: Signature) =>
  Object.values(patterns).flatMap((pattern) =>
    typeof pattern === "object" && "pdfName" in pattern
      ? [pattern.pdfName]
      : [],
  );
const PDF_NAMES = [...new Set(signatures.flatMap(pdfNamesOf))];
const PDF_NAME_RULES = signatures
  .filter((rule) => pdfNamesOf(rule).length > 0)
  .map(({ name }) => name);

export const signatureScanner: Scanner = {
  async scan(bytes) {
    const text = byteString(bytes);
    const matches: Match[] = [];
    let matchesNames = false;
    for (const rule of signatures) {
      const match = evaluate(rule, text);
      if (match === null) {
        continue;
      }
      if (pdfNamesOf(rule).length > 0) {
        matchesNames = true;
      } else {
        matches.push(match);
      }
    }
    if (!matchesNames) {
      return matches;
    }
    // The bytes of a name may also stand in a link or a title.
    const names = await pdfNamesInPlace(text, PDF_NAMES);
    const evidence = `%PDF-\n${[...names].join("\n")}\n`;
    return [...matches, ...evaluateSignatures(PDF_NAME_RULES, evidence)];
  },
};

export const signatureWindowedRules: WindowedRuleSet = {
  maxMatchBytes: MAX_MATCH_BYTES,
  countingRules: new Set(
    signatures.filter((rule) => rule.mode === "count").map((rule) => rule.name),
  ),
  occurrences(window) {
    const text = byteString(window);
    const found: PatternOccurrence[] = [];
    for (const rule of signatures) {
      for (const [pattern, expression] of Object.entries(rule.patterns)) {
        for (const span of spans(text, expression)) {
          found.push({ rule: rule.name, pattern, ...span });
          if (rule.mode === "presence") {
            break;
          }
        }
      }
    }
    return found;
  },
  evaluate(name, evidence) {
    const rule = byName.get(name) ?? panic(`Unknown signature ${name}`);
    return evaluate(rule, byteString(evidence));
  },
};

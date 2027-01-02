import { panic } from "better-result";

// Leave room for the changelog index, currently about 980 KB.
export const HTML_BYTE_LIMIT = 1_250_000;

export const checkHtmlSize = (file: string, html: string) => {
  // Astro expands style define:vars onto every scoped element. Check the
  // rendered attributes so computed URLs and imported artwork are covered.
  for (const [style] of html.matchAll(/\sstyle\s*=\s*(?:"[^"]*"|'[^']*')/giu)) {
    if (style.includes("--") && /data:/iu.test(style)) {
      panic(`${file}: move data URLs out of define:vars into a shared asset`);
    }
  }
  const bytes = Buffer.byteLength(html);
  if (bytes > HTML_BYTE_LIMIT) {
    panic(
      `${file}: ${bytes} bytes exceeds the ${HTML_BYTE_LIMIT} byte HTML limit`,
    );
  }
};

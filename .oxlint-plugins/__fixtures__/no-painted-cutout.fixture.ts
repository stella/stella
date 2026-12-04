// Passive regression fixture for `no-painted-cutout/no-painted-cutout`.

const cn = (...parts: string[]): string => parts.join(" ");

// oxlint-disable-next-line no-painted-cutout/no-painted-cutout -- fixture proves a page-colour ring is rejected
const ring = "ring-background ring-2";
// oxlint-disable-next-line no-painted-cutout/no-painted-cutout -- fixture proves a page-colour border is rejected
const border = "border-background rounded-full border-2";
// oxlint-disable-next-line no-painted-cutout/no-painted-cutout -- fixture proves template elements receive the same guard
const template = `hover:outline-background`;
// oxlint-disable-next-line no-painted-cutout/no-painted-cutout -- fixture proves class-composer arguments receive the same guard
const composed = cn("ring-(--background)", "ring-2");

const cut =
  // expect-clean: no-painted-cutout/no-painted-cutout
  "overlap-stack overlap-stack-1.5 bg-background ring-primary";

export { border, composed, cut, ring, template };

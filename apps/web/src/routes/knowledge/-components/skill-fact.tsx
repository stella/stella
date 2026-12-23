import { BidiText } from "@stll/ui/bidi-text";

type SkillFactProps = {
  children: string;
  help?: string | undefined;
  label: string;
};

/** A setting as text, for what the reader cannot change: a label/value pair
 *  for the skill editor's metadata grid. */
export const SkillFact = ({ children, help, label }: SkillFactProps) => (
  <>
    <span className="text-muted-foreground pt-0.5 text-xs">{label}</span>
    <div className="flex min-w-0 flex-col gap-1">
      <BidiText as="span" className="text-sm wrap-break-word">
        {children}
      </BidiText>
      {help !== undefined && (
        <p className="text-muted-foreground text-xs">{help}</p>
      )}
    </div>
  </>
);

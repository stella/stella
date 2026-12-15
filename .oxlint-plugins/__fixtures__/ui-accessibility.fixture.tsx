import type { ReactNode } from "react";

declare const Button: (props: { className: string }) => ReactNode;
declare const cn: (...classes: string[]) => string;
export const Examples = () => (
  <>
    {/* oxlint-disable-next-line ui-accessibility/reveal-on-focus */}
    <Button className="opacity-0! group-hover/row:opacity-100!" />
    {/* oxlint-disable-next-line ui-accessibility/reveal-on-focus */}
    <div className={cn("opacity-0", "group-hover:opacity-100")}>
      <button type="button">Edit</button>
    </div>
    {/* oxlint-disable-next-line ui-accessibility/visible-focus */}
    <input className="outline-none" />
    {/* oxlint-disable-next-line ui-accessibility/aria-label-needs-role */}
    <span aria-label="Count">1</span>
    {/* oxlint-disable-next-line ui-accessibility/reveal-on-focus */}
    <Button className="opacity-0! group-hover:opacity-100! focus-visible:opacity-100" />
    {/* oxlint-disable-next-line ui-accessibility/reveal-on-focus */}
    <div className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
      <button type="button">Action</button>
    </div>
    {/* oxlint-disable-next-line ui-accessibility/visible-focus */}
    <input className="outline-0 focus-visible:ring-ring" />
    {/* oxlint-disable-next-line ui-accessibility/aria-label-needs-role */}
    <div aria-labelledby="heading" />
    <div className="focus-within:ring-2">
      <input className="outline-none" />
    </div>
    <div aria-label="Items" role="group">
      <Button className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100" />
      <input className="outline-none focus-visible:ring-2" />
      <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100">
        <button type="button">Remove</button>
      </div>
      <span className="opacity-0 group-hover:opacity-100">Hint</span>
    </div>
  </>
);

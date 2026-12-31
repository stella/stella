import {ComboboxItem} from "@stll/ui/combobox";
import {UserIdentity} from "@/components/user-avatar";
import {EntityOptionLabel} from "@/components/workspaces/entity-option-label";

declare const file:{name:string;mimeType:string};
declare const user:{name:string;image:string|null};
declare const item:{label:string};

// oxlint-disable-next-line require-identity-visual/require-identity-visual
export const bareFile=<span>{file.name}</span>;
// oxlint-disable-next-line require-identity-visual/require-identity-visual
export const barePerson=<span>{user.name}</span>;
// oxlint-disable-next-line require-identity-visual/require-identity-visual
export const erased=<ComboboxItem value={item}>{item.label}</ComboboxItem>;
// expect-clean: require-identity-visual/require-identity-visual
export const person=<ComboboxItem value={user}><UserIdentity name={user.name} image={user.image}/></ComboboxItem>;
// expect-clean: require-identity-visual/require-identity-visual
export const documentChoice=<ComboboxItem value={file}><EntityOptionLabel kind="document" fileName={file.name} mimeType={file.mimeType} label={file.name}/></ComboboxItem>;

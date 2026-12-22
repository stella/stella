import { type ClassValue, cx } from "./utils";

export type ClassProp =
  | {
      class: ClassValue;
      className?: never;
    }
  | {
      class?: never;
      className: ClassValue;
    }
  | {
      class?: never;
      className?: never;
    };

type OmitUndefined<T> = T extends undefined ? never : T;
type StringToBoolean<T> = T extends "true" | "false" ? boolean : T;

export type VariantProps<Component extends (props?: never) => unknown> = Omit<
  OmitUndefined<Parameters<Component>[0]>,
  "class" | "className"
>;

type ConfigSchema = Record<string, Record<string, ClassValue>>;

type ConfigVariants<T extends ConfigSchema> = {
  [Variant in keyof T]?: StringToBoolean<keyof T[Variant]> | null | undefined;
};

type ConfigVariantsMulti<T extends ConfigSchema> = {
  [Variant in keyof T]?:
    | StringToBoolean<keyof T[Variant]>
    | StringToBoolean<keyof T[Variant]>[]
    | undefined;
};

type CompoundVariant<T extends ConfigSchema> = (
  ConfigVariants<T> | ConfigVariantsMulti<T>
) &
  ClassProp;

type Config<T> = T extends ConfigSchema
  ? {
      variants?: T;
      defaultVariants?: ConfigVariants<T>;
      compoundVariants?: CompoundVariant<T>[];
    }
  : never;

type Props<T> = T extends ConfigSchema
  ? ConfigVariants<T> & ClassProp
  : ClassProp;

const falsyToString = (value: unknown): string | undefined => {
  if (typeof value === "boolean") {
    return String(value);
  }
  if (value === 0) {
    return "0";
  }
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  return undefined;
};

export const cva =
  <T>(base?: ClassValue, config?: Config<T>) =>
  (props?: Props<T>): string => {
    const variants = config?.variants;
    if (variants === undefined) {
      return cx(base, props?.class, props?.className);
    }

    const defaultVariants = config?.defaultVariants;
    const compoundVariants = config?.compoundVariants;
    const propRecord: Record<string, unknown> = props ?? {};
    const defaultRecord: Record<string, unknown> = defaultVariants ?? {};

    const variantClassNames = Object.keys(variants).map((variant) => {
      const variantProp = propRecord[variant];
      if (variantProp === null) {
        return null;
      }
      const variantKey =
        falsyToString(variantProp) || falsyToString(defaultRecord[variant]);
      if (variantKey === undefined) {
        return null;
      }
      return variants[variant]?.[variantKey];
    });

    const mergedProps = new Map<string, unknown>(Object.entries(defaultRecord));
    for (const [key, value] of Object.entries(propRecord)) {
      if (value !== undefined) {
        mergedProps.set(key, value);
      }
    }

    const compoundClassNames: ClassValue[] = [];
    if (compoundVariants) {
      for (const compound of compoundVariants) {
        const {
          class: cvClass,
          className: cvClassName,
          ...conditions
        } = compound;
        const matches = Object.entries(conditions).every(([key, expected]) => {
          const actual = mergedProps.get(key);
          return Array.isArray(expected)
            ? expected.includes(actual)
            : actual === expected;
        });
        if (matches) {
          compoundClassNames.push(cvClass, cvClassName);
        }
      }
    }

    return cx(
      base,
      variantClassNames,
      compoundClassNames,
      props?.class,
      props?.className,
    );
  };

import type { ComponentProps } from "react";

import { expectTypeOf } from "bun:test";

import type { DatePickerPopover } from "@/components/date-picker-popover";

type Props = ComponentProps<typeof DatePickerPopover>;

// A picker without the choice of day is rejected.
expectTypeOf<Omit<Props, "day">>().not.toExtend<Props>();

// Neither a loose function nor a copied date is the choice.
expectTypeOf<() => string>().not.toExtend<Props["day"]>();
expectTypeOf<string>().not.toExtend<Props["day"]>();
expectTypeOf<{ today: string }>().not.toExtend<Props["day"]>();
expectTypeOf<Props>().not.toHaveProperty("getToday");

type FormField = Extract<Props, { variant: "field" }>;
expectTypeOf<Omit<FormField, "yearlessDate">>().not.toExtend<Props>();

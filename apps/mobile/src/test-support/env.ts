import { panic } from "better-result";
import * as v from "valibot";

if (!__DEV__) {
  panic("Expected an iOS development fixture");
}
const port = v.parse(
  v.pipe(
    v.string(),
    v.digits(),
    v.toNumber(),
    v.minValue(1024),
    v.maxValue(65_535),
  ),
  process.env.EXPO_PUBLIC_STELLA_DRAFT_PORT,
);
export const origin = `http://127.0.0.1:${String(port)}`;

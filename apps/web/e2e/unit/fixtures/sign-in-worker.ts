import { request } from "@playwright/test";
import { panic } from "better-result";

import { signInWithEmailOtp } from "../../helpers/sign-in";

const email = process.argv.at(2) ?? panic("No address to sign in");
const api = await request.newContext();
process.stdout.write("ready\n");
await Bun.stdin.text();
await signInWithEmailOtp(api, email);
await api.dispose();

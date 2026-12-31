# @stll/auth-model

## 0.16.0

### Minor Changes

- [#13479](https://github.com/stella/stella/pull/13479) [`c753190`](https://github.com/stella/stella/commit/c753190e5eb6d3296db8fc71678a401f9e7e58de) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the sign-in methods available on an installation. The CLI explains when signing in through an organization limits the permissions an app can request and how to connect again.

  DialogProvider now accepts an optional holdDirtyForm callback so an app can keep a dialog open while it contains unsaved changes.

## 0.15.1

### Patch Changes

- [#12877](https://github.com/stella/stella/pull/12877) [`8f8fb95`](https://github.com/stella/stella/commit/8f8fb9595661378e29801da7cec9235d1189f0a8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The schema contract sorts copies in place, so it also loads on JavaScript engines without `Array.prototype.toSorted`.

## 0.15.0

### Minor Changes

- [#12805](https://github.com/stella/stella/pull/12805) [`82b5ab3`](https://github.com/stella/stella/commit/82b5ab36ce5de7e9da343ba14120080e59f6033a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align the schema contract version with better-auth 1.7.31; the core and organization schemas are unchanged. `BETTER_AUTH_CONTRACT_VERSION` and `BETTER_AUTH_PARITY_MANIFEST.betterAuthVersion` now carry the literal `"1.7.31"`; no entrypoints are removed.

## 0.14.2

### Patch Changes

- [#12720](https://github.com/stella/stella/pull/12720) [`577ef0d`](https://github.com/stella/stella/commit/577ef0d5a568d46cfcd27d8f36930254bafe892f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Publish declarations that import only declared dependencies.

## 0.14.1

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.

## 0.14.0

### Minor Changes

- [#11149](https://github.com/stella/stella/pull/11149) [`a067872`](https://github.com/stella/stella/commit/a067872c7ee5f8cf4ab6961991afc5a0d3467a7d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align the schema contract version with Better Auth 1.7.30 after verifying the core and organization schemas are unchanged. `BETTER_AUTH_CONTRACT_VERSION` and `BETTER_AUTH_PARITY_MANIFEST.betterAuthVersion` now carry the literal `"1.7.30"`; no entrypoints are removed.

## 0.13.0

### Minor Changes

- [#10191](https://github.com/stella/stella/pull/10191) [`1287a17`](https://github.com/stella/stella/commit/1287a17812c38cb920779c8e0b03eb0ef53437f5) Thanks [@dependabot](https://github.com/apps/dependabot)! - Align the schema contract version with Better Auth 1.7.29 after verifying the core and organization schemas are unchanged. `BETTER_AUTH_CONTRACT_VERSION` and `BETTER_AUTH_PARITY_MANIFEST.betterAuthVersion` now carry the literal `"1.7.29"`; no entrypoints are removed.

## 0.12.0

### Minor Changes

- [#9782](https://github.com/stella/stella/pull/9782) [`45b674c`](https://github.com/stella/stella/commit/45b674c629061f313f5c499d9c04e222dd97f584) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align the schema contract version with Better Auth 1.7.27 after verifying the core and organization schemas are unchanged. `BETTER_AUTH_CONTRACT_VERSION` and `BETTER_AUTH_PARITY_MANIFEST.betterAuthVersion` now carry the literal `"1.7.27"`; no entrypoints are removed.

## 0.11.0

### Minor Changes

- [#9860](https://github.com/stella/stella/pull/9860) [`0d3a394`](https://github.com/stella/stella/commit/0d3a394a5815fc7d1cdeee30e8b6dbafebb249fa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `AUTH_EMAIL_CODE_LENGTH`, the digit count of emailed sign-in, verification and reset codes, and `AUTH_EMAIL_CODE_LENGTH_TRANSITION`, the current and previous lengths a configured fixed sign-in code may have.

## 0.10.1

### Patch Changes

- [#9859](https://github.com/stella/stella/pull/9859) [`0e7efb6`](https://github.com/stella/stella/commit/0e7efb61b64b138d244c58f09fa898a02fc2e5b9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Name the provider id of a password account and the error code for a social sign-in whose address is confirmed by code first.

## 0.10.0

### Minor Changes

- [#8919](https://github.com/stella/stella/pull/8919) [`fdd1eb7`](https://github.com/stella/stella/commit/fdd1eb7769c43f9c2242d5f05399cb36314c3638) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align the schema contract version with Better Auth 1.7.25 after verifying the core and organization schemas are unchanged. `BETTER_AUTH_CONTRACT_VERSION` and `BETTER_AUTH_PARITY_MANIFEST.betterAuthVersion` now carry the literal `"1.7.25"`; no entrypoints are removed.

## 0.9.0

### Minor Changes

- [#8618](https://github.com/stella/stella/pull/8618) [`e229034`](https://github.com/stella/stella/commit/e22903462cf3734c29b0a97f2f48dc3023e758c8) Thanks [@dependabot](https://github.com/apps/dependabot)! - Align the schema contract version with Better Auth 1.7.20 after verifying the core and organization schemas are unchanged. `BETTER_AUTH_CONTRACT_VERSION` and `BETTER_AUTH_PARITY_MANIFEST.betterAuthVersion` now carry the literal `"1.7.20"`; no entrypoints are removed.

## 0.8.2

### Patch Changes

- [#7365](https://github.com/stella/stella/pull/7365) [`5613d6a`](https://github.com/stella/stella/commit/5613d6aa3e4c87ff5fcf2fb408db801df5d89909) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Require billing visibility for monetary operations and preserve hidden rates as null in time records.

- [#8574](https://github.com/stella/stella/pull/8574) [`81de98c`](https://github.com/stella/stella/commit/81de98c398770aea32040c9463006f70b3317c72) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `AUTH_SIGN_IN_CODE_UNAVAILABLE_ERROR_CODE`, the error code for a sign-in code request that names an account signing in with a password.

## 0.8.1

### Patch Changes

- [#8564](https://github.com/stella/stella/pull/8564) [`383c1db`](https://github.com/stella/stella/commit/383c1db86a75f2b3114fdfeda0dff9df7b6bb975) Thanks [@NavpreetSSidhu](https://github.com/NavpreetSSidhu)! - Add `ORGANIZATION_LOGO_RULES`, the format and size rules for an organization logo.

## 0.8.0

### Minor Changes

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align the schema contract version with Better Auth 1.7.19 after verifying the core and organization schemas are unchanged. `BETTER_AUTH_CONTRACT_VERSION` and `BETTER_AUTH_PARITY_MANIFEST.betterAuthVersion` now carry the literal `"1.7.19"`; no entrypoints are removed.

### Patch Changes

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build declarations through the native tsrs API supported by tsdown 0.23.7, resolving the compiler from each package.

## 0.7.1

### Patch Changes

- [#6568](https://github.com/stella/stella/pull/6568) [`d61016a`](https://github.com/stella/stella/commit/d61016a6d30def831c2d1657b1e895b8f409d3f3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The opaque organization slug's random source takes an ArrayBuffer-backed byte view, so the module type-checks under both the Node and DOM declarations of `crypto.getRandomValues`.

## 0.7.0

### Minor Changes

- [#7920](https://github.com/stella/stella/pull/7920) [`668938a`](https://github.com/stella/stella/commit/668938a1fad9d45c6cc6bb211daf52e3bec16558) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align the schema contract version with Better Auth 1.7.16 after confirming the core and organization schemas are unchanged. `BETTER_AUTH_CONTRACT_VERSION` and `BETTER_AUTH_PARITY_MANIFEST.betterAuthVersion` now carry the literal `"1.7.16"`; no entrypoints are removed.

## 0.6.0

### Minor Changes

- Export the opaque organization slug pattern next to its generator.

## 0.5.0

### Minor Changes

- [#7600](https://github.com/stella/stella/pull/7600) [`cd76389`](https://github.com/stella/stella/commit/cd7638987595cc0f1776b204073fb958bf94bf35) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose a shared invitation lifecycle classifier for pending, past, and accepted invitations.

- [#7607](https://github.com/stella/stella/pull/7607) [`34a741f`](https://github.com/stella/stella/commit/34a741fa7878e68f1cf01093d1208719e783df75) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the opaque organization slug generator next to the shared slug rules.

## 0.4.0

### Minor Changes

- [#7633](https://github.com/stella/stella/pull/7633) [`ea026da`](https://github.com/stella/stella/commit/ea026da403d121c9894049e1dd7f803120a73577) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow organization owners and admins to change an existing organization's slug through generated capabilities, with an opaque identifier option and shared slug validation.

## 0.3.0

### Minor Changes

- [#7236](https://github.com/stella/stella/pull/7236) [`52590f6`](https://github.com/stella/stella/commit/52590f6353c040428264ad26386d7a5e6492ad5b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `apple` to the social provider identifiers and export `AuthSocialProviderId`.

- [#6315](https://github.com/stella/stella/pull/6315) [`a21a5e7`](https://github.com/stella/stella/commit/a21a5e7d9a41efbc874e06450be60e9818cf2cf6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Remove the session startup header constant from the portable authentication contract.

### Patch Changes

- [#7359](https://github.com/stella/stella/pull/7359) [`fa2397d`](https://github.com/stella/stella/commit/fa2397d59e8a09dc9d412a102f18c5c449341876) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align the schema contract version with Better Auth 1.7.12 after confirming the core and organization schemas are unchanged.

## 0.2.7

### Patch Changes

- [#5704](https://github.com/stella/stella/pull/5704) [`c57c0e8`](https://github.com/stella/stella/commit/c57c0e833228f6351c5f7c9a5519e4bbebcf980f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Include OAuth consent references in the authentication model contract.

## 0.2.6

### Patch Changes

- [#5371](https://github.com/stella/stella/pull/5371) [`d3cc682`](https://github.com/stella/stella/commit/d3cc6823822f3cf3369d4a3c2ab910cea7d371b2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the shared sign-in recovery constants.

## 0.2.5

### Patch Changes

- [#4835](https://github.com/stella/stella/pull/4835) [`d3c05df`](https://github.com/stella/stella/commit/d3c05df5cbb84b037077c035267ca62a859bd702) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update the shared auth runtime dependency.

## 0.2.4

### Patch Changes

- [#3701](https://github.com/stella/stella/pull/3701) [`3352fca`](https://github.com/stella/stella/commit/3352fca0674fc04408b1594c744f08d036f4422a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Pin the schema contract to Better Auth 1.7.5.

## 0.2.3

### Patch Changes

- [#3458](https://github.com/stella/stella/pull/3458) [`b27b4c2`](https://github.com/stella/stella/commit/b27b4c27edd2d9bfa896c58982eeb16f6b1c6c6c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Pin the contract to Better Auth 1.7.4 and drop `account.issuer`, which the library no longer declares; the retained column is now a host field.

## 0.2.2

### Patch Changes

- [#3460](https://github.com/stella/stella/pull/3460) [`b9b6e04`](https://github.com/stella/stella/commit/b9b6e045f32d43950980cb3472dba75e5bfb8b47) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Record `account.issuer` as nullable in the database and key accounts by `(providerId, accountId)`, the identity index Better Auth links accounts by.

## 0.2.1

### Patch Changes

- [#2526](https://github.com/stella/stella/pull/2526) [`355d6c1`](https://github.com/stella/stella/commit/355d6c1e48fef5d15f15435bd9ce26a0f88b4b2e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - - @stll/auth-model: Require a verified email address before an organization invitation grants access.
  - @stll/cli: Regenerate the route map for the `properties.preview` capability's access and scope.
  - @stll/workspace-ui: Load person avatar images lazily and without a referrer.

## 0.2.0

### Minor Changes

- [#2474](https://github.com/stella/stella/pull/2474) [`8644102`](https://github.com/stella/stella/commit/86441029782024b5364b1adf011152cfed99a755) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Describe the Better Auth 1.7 issuer identity contract and request resource-scoped OAuth tokens from the CLI.

## 0.1.0

### Minor Changes

- [#2339](https://github.com/stella/stella/pull/2339) [`d4a088d`](https://github.com/stella/stella/commit/d4a088d407f29e9d48ec4d3bbf4c80c3b6f884e6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Publish the portable Better Auth core contract and strict schema parity checks.

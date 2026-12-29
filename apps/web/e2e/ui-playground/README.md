# UI playground snapshots

This suite captures focused, deterministic states from the existing `/dev` UI
playground. It runs in CI only when the shared UI package or the playground's
rendering contract changes.

Run the check with:

```sh
bun --filter @stll/web test:e2e:ui-playground
```

After an intentional visual change, review and regenerate the light, dark, and
right-to-left baselines with:

```sh
bun --filter @stll/web test:e2e:ui-playground:update
```

The committed PNGs use Linux font rendering, so take them from CI: a failed
playground leg uploads the artifact `ui-playground-failures-<leg>`, which holds
the new picture of each project as `<name>-actual.png`. Look at it, then copy it
over the reference in `__screenshots__/<project>/`. A new browser image changes
every picture this way; take the new ones and leave the limits as they are.
Screenshots produced on macOS are useful for local review but should not replace
the committed files.

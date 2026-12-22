#!/usr/bin/env bash
# Compile the release's byte-range reservation without the synchronous key,
# trust store and network providers. The desktop signs in a later request.
set -euo pipefail
cd upstream/crates/ops/src
{
  echo 'use super::{EditDoc,SaveReport}; use crate::pdf::Ref; use crate::util::{invalid,encode_text}; use reader_core::Result;'
  sed -n '/^struct Revision {/,/^}$/p; /^impl Revision {/,/^}$/p' edit/certificate.rs
  cat ../../../../src/reservation.rs
} > edit/reservation.rs
echo 'pub mod reservation;' >> edit/mod.rs
patch -p1 < ../../../../signing.patch

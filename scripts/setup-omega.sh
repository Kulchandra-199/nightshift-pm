#!/bin/sh
# Builds Omega (github.com/future-agi/omega, Apache-2.0) into vendor/omega, following its quickstart.
# Set OMEGA_DIR instead to use a checkout you already built. Needs Node 22.18+ and git; pnpm comes from npx.
set -eu
OMEGA_REF=b88af81e
dir="${OMEGA_DIR:-vendor/omega}"
if [ ! -d "$dir/.git" ]; then
  git clone https://github.com/future-agi/omega.git "$dir"
  git -C "$dir" checkout -q "$OMEGA_REF"
fi
cd "$dir"
npx -y pnpm@10.12.1 install --frozen-lockfile
npx -y pnpm@10.12.1 build
node --import tsx examples/docs/get-started/hello-no-key.ts

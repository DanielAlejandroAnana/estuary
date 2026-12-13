# Estuary — Cardano DeFi Protocol Monorepo (2 + 3 + 8 Stack)
# Preserves all cardano-init Golden Rules:
#   - Only build, test, and clean are aggregated at the root.
#   - Long-running/interactive `dev` modes live per component (`just -f <dir>/Justfile dev`).

default:
    @just --list

# --- On-chain (Aiken) ---
build-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · building · Aiken{{NORMAL}}'
    @just -f on-chain/Justfile build

test-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · testing · Aiken{{NORMAL}}'
    @just -f on-chain/Justfile test

# --- Shared (@estuary/shared) ---
build-shared:
    @echo '{{BOLD + CYAN}}▶ packages/shared · building · TypeScript{{NORMAL}}'
    @just -f packages/shared/Justfile build

test-shared:
    @echo '{{BOLD + CYAN}}▶ packages/shared · testing · Node Test{{NORMAL}}'
    @just -f packages/shared/Justfile test

# --- Off-chain (MeshJS) ---
build-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · building · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile build

test-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · testing · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile test

# --- Backend API & Strategy #8 Engine (NestJS + Drizzle) ---
build-api:
    @echo '{{BOLD + CYAN}}▶ apps/api · building · NestJS{{NORMAL}}'
    @just -f apps/api/Justfile build

test-api:
    @echo '{{BOLD + CYAN}}▶ apps/api · testing · NestJS + PGlite{{NORMAL}}'
    @just -f apps/api/Justfile test

# --- Web UI (React + Vite + CIP-30) ---
build-web:
    @echo '{{BOLD + CYAN}}▶ apps/web · building · Vite{{NORMAL}}'
    @just -f apps/web/Justfile build

test-web:
    @echo '{{BOLD + CYAN}}▶ apps/web · typechecking · Vite{{NORMAL}}'
    @just -f apps/web/Justfile test

# --- Devnet (Yaci DevKit) ---
test-integration:
    @echo '{{BOLD + CYAN}}▶ devnet · integration test · Yaci DevKit{{NORMAL}}'
    @just -f devnet/Justfile test

# --- Aggregate tasks ---
build: build-on-chain build-shared build-off-chain build-api build-web
    @echo '{{BOLD + GREEN}}✓ Build complete{{NORMAL}}'

test-unit: build-shared test-shared test-off-chain test-api test-web
    @echo '{{BOLD + GREEN}}✓ All JS/TS unit & contract tests passed{{NORMAL}}'

test: build-on-chain test-on-chain build-shared test-shared test-off-chain test-api test-web test-integration
    @echo '{{BOLD + BLACK + BG_GREEN}}  ✓  All tests passed  {{NORMAL}}'

clean:
    just -f on-chain/Justfile clean
    just -f packages/shared/Justfile clean
    just -f off-chain/Justfile clean
    just -f apps/api/Justfile clean
    just -f apps/web/Justfile clean
    just -f devnet/Justfile clean
    rm -f blueprint/plutus.json
    @echo '{{BOLD + GREEN}}✓ Clean complete{{NORMAL}}'

# Stage 1: Compile Aiken validators into blueprint/plutus.json
FROM node:22-slim AS aiken-builder
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && ARCH=$(uname -m) \
  && curl -fsSL "https://github.com/aiken-lang/aiken/releases/download/v1.1.24/aiken-${ARCH}-unknown-linux-musl.tar.gz" \
     | tar -xz -C /usr/local/bin --strip-components=1 "aiken-${ARCH}-unknown-linux-musl/aiken"
WORKDIR /src/on-chain
COPY on-chain/ ./
RUN aiken build

# Stage 2: Install & build TypeScript workspace packages in dependency order
FROM node:22-slim AS builder
WORKDIR /app
COPY --from=aiken-builder /src/on-chain/plutus.json ./blueprint/plutus.json
COPY packages/shared ./packages/shared
COPY off-chain ./off-chain
COPY apps/api ./apps/api

RUN npm --prefix packages/shared install --no-fund --no-audit \
 && npm --prefix packages/shared run build \
 && npm --prefix off-chain install --no-fund --no-audit \
 && npm --prefix off-chain run build \
 && npm --prefix apps/api install --no-fund --no-audit \
 && npm --prefix apps/api run build

# Stage 3: Minimal Node.js runtime
FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/blueprint/plutus.json ./blueprint/plutus.json
COPY --from=builder /app/packages/shared ./packages/shared
COPY --from=builder /app/off-chain ./off-chain
COPY --from=builder /app/apps/api ./apps/api

EXPOSE 4000
CMD ["node", "apps/api/dist/main.js"]

# The image virtax unpacks for the bp-agent guest service: Node 22 and the agent bundled into one file.
#
# init runs the service's command from the image's own directory, but in the machine's root: nothing is chrooted, so
# node loads its C and C++ libraries from the machine. postgres:18 (Debian) has them.
#
# Node, not Bun: Bun's HTTP/2 server sends frames that a strict HTTP/2 client counts as invalid (Node's client drops
# the connection every few hundred calls), and init calls the agent every few seconds for as long as the machine runs.
#
# Build from the repository root, for the workers' architecture:
#
#   docker buildx build --platform linux/amd64,linux/arm64 -f agent/Dockerfile -t ghcr.io/<you>/bp-agent:0.1.0 --push .

FROM oven/bun:1.2.22 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY shared ./shared
COPY agent ./agent
RUN bun build agent/main.ts --target=node --external pg-native --outfile /out/bp-agent.js

FROM node:22-bookworm-slim AS node

FROM scratch
COPY --from=node /usr/local/bin/node /node
COPY --from=build /out/bp-agent.js /bp-agent.js
CMD ["/node", "bp-agent.js"]

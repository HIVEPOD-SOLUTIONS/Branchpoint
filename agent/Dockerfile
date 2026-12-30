# The image virtax unpacks for the bp-agent guest service.
#
# init runs the service's command from the image's own directory, but in the machine's root: the binary is not
# chrooted, so it loads its C library from the machine. bun's linux builds need glibc, which postgres:18 (Debian) has.
# Build from the repository root, for the workers' architecture:
#
#   docker buildx build --platform linux/amd64,linux/arm64 -f agent/Dockerfile -t ghcr.io/<you>/bp-agent:0.1.0 --push .

FROM oven/bun:1.2.22 AS build
ARG TARGETARCH
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY shared ./shared
COPY agent ./agent
RUN target=$([ "$TARGETARCH" = "arm64" ] && echo bun-linux-arm64 || echo bun-linux-x64) \
 && bun build agent/main.ts --compile --target=$target --external pg-native --outfile /out/bp-agent

FROM scratch
COPY --from=build /out/bp-agent /bp-agent
CMD ["/bp-agent"]

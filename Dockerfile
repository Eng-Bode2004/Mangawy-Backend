# Mangawy API image.
#
# The base image comes from AWS's public mirror of Docker's official images
# instead of Docker Hub: Docker Hub limits anonymous pulls per IP address, and
# the platform's build servers share theirs ("429 Too Many Requests").
FROM public.ecr.aws/docker/library/debian:trixie-slim

# Bun, pinned and checked against the checksum in the release's SHASUMS256.txt.
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb

# ffmpeg/ffprobe process uploaded videos (probe, thumbnails, HLS packaging).
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip ffmpeg \
 && curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
 && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
 && unzip -q /tmp/bun.zip -d /tmp \
 && install -m 0755 /tmp/bun-linux-x64/bun /usr/local/bin/bun \
 && rm -rf /tmp/bun.zip /tmp/bun-linux-x64 \
 && apt-get purge -y curl unzip \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* \
 && bun --version && ffmpeg -version | head -1

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .

# The platform passes its start command as a build argument; `bun app.ts` otherwise.
ARG START_COMMAND="bun app.ts"
ENV START_COMMAND=${START_COMMAND}
CMD ["sh", "-c", "exec ${START_COMMAND:-bun app.ts}"]

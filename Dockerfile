# Mangawy API image.
#
# The base image comes from AWS's public mirror of Docker's official images
# instead of Docker Hub: Docker Hub limits anonymous pulls per IP address, and
# the platform's build servers share theirs ("429 Too Many Requests").
FROM public.ecr.aws/docker/library/debian:trixie-slim

# Build-time only: apt runs without prompts (no debconf warnings in the log).
ARG DEBIAN_FRONTEND=noninteractive

# Bun, pinned and checked against the checksums in the release's SHASUMS256.txt.
# The build picks the ARM (aarch64) or Intel/AMD (x64) build for the machine.
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256_AARCH64=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
ARG BUN_SHA256_X64=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb

# ffmpeg/ffprobe process uploaded videos (probe, thumbnails, HLS packaging).
RUN set -e \
 && case "$(dpkg --print-architecture)" in \
      arm64) BUN_ARCH=aarch64; BUN_SHA256="$BUN_SHA256_AARCH64" ;; \
      amd64) BUN_ARCH=x64; BUN_SHA256="$BUN_SHA256_X64" ;; \
      *) echo "Unsupported architecture: $(dpkg --print-architecture)"; exit 1 ;; \
    esac \
 && apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip ffmpeg \
 && curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${BUN_ARCH}.zip" \
 && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
 && unzip -q /tmp/bun.zip -d /tmp \
 && install -m 0755 "/tmp/bun-linux-${BUN_ARCH}/bun" /usr/local/bin/bun \
 && rm -rf /tmp/bun.zip "/tmp/bun-linux-${BUN_ARCH}" \
 && apt-get purge -y curl unzip \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* \
 && bun --version && ffmpeg -version | head -1

WORKDIR /app
# Uploaded videos and HLS packages (MEDIA_ROOT, ./media by default). Writable by
# any user, in case the platform runs the app as a non-root user.
RUN mkdir -p media && chmod 1777 media
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .

# The platform passes its start command as a build argument; `bun app.ts` otherwise.
ARG START_COMMAND="bun app.ts"
ENV START_COMMAND=${START_COMMAND}
CMD ["sh", "-c", "exec ${START_COMMAND:-bun app.ts}"]

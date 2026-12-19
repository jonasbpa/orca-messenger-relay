# orca-relay for Linux containers: the relay with the built-in Telegram and whatsapp-rust
# connectors, plus the external whatsmeow connector. Voice transcription needs ffmpeg and a
# whisper.cpp build with a model: build an image FROM this one that adds them, and set
# RELAY_FFMPEG_BIN, RELAY_WHISPER_BIN and RELAY_WHISPER_MODEL.
#
#   docker run -d --name orca-relay -p 127.0.0.1:7780:7780 -v orca-relay:/data \
#     -e RELAY_API_TOKEN=... -e RELAY_WEBHOOK_URL=... -e RELAY_TELEGRAM_BOT_TOKEN=... \
#     -e RELAY_TELEGRAM_ALLOWED_USERS=... ghcr.io/jonasbpa/orca-relay

FROM rust:1.100-bookworm AS relay
# Set by the release workflow only: an image built anywhere else reports a local build.
ARG ORCA_RELAY_RELEASE=
WORKDIR /src
COPY . .
RUN ORCA_RELAY_RELEASE="$ORCA_RELAY_RELEASE" cargo build --release --locked -p orca-relay --features whatsapp-rust,tls \
 && cp target/release/orca-relay /orca-relay

FROM golang:1.27-bookworm AS whatsmeow
WORKDIR /src
COPY connectors/whatsmeow/ .
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /whatsmeow-connector .

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home /data relay \
 && mkdir -p /data && chown relay /data
COPY --from=relay /orca-relay /usr/local/bin/orca-relay
COPY --from=whatsmeow /whatsmeow-connector /usr/local/bin/whatsmeow-connector
USER relay
WORKDIR /data
# Inside a container the API must listen on all interfaces to be reachable through the published
# port; publish it on 127.0.0.1 (or a private network) only. The bearer token is still required.
ENV RELAY_HOST=0.0.0.0 \
    RELAY_ALLOW_NON_LOOPBACK=true \
    RELAY_STATE_DIR=/data
VOLUME ["/data"]
EXPOSE 7780
HEALTHCHECK --interval=30s --timeout=5s CMD ["orca-relay", "health"]
ENTRYPOINT ["orca-relay"]
CMD ["run"]

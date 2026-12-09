# Build stage: compiles pinned RustXNG v0.40.1 from the verified source archive.
FROM rust:1.99.1-slim-bookworm AS build
ARG RUSTXNG_VERSION=0.40.1
ARG RUSTXNG_TARBALL_URL=https://gitlab.com/sahenjp/rustxng-mirror/-/archive/v0.40.1/rustxng-mirror-v0.40.1.tar.gz
ARG RUSTXNG_TARBALL_SHA256=b8220a2f718d4d1f52cbd986df4f5e390dee3b351017786646f67b506975c716

WORKDIR /src
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL "${RUSTXNG_TARBALL_URL}" -o rustxng.tar.gz \
    && echo "${RUSTXNG_TARBALL_SHA256}  rustxng.tar.gz" | sha256sum -c - \
    && tar -xzf rustxng.tar.gz --strip-components=1 \
    && rm -f rustxng.tar.gz \
    && cargo build --release --locked --bin rustxng

# Runtime stage: minimal Debian image running unprivileged RustXNG with Linger's settings overlay.
FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home rustxng

WORKDIR /app
COPY --chmod=755 --from=build /src/target/release/rustxng /usr/local/bin/rustxng
COPY --chmod=644 --from=build /src/LICENSE /src/NOTICE /app/
COPY --chmod=644 settings.toml /app/settings.toml

USER rustxng
ENV SEARXNG_SETTINGS_PATH=/app/settings.toml
EXPOSE 29483
ENTRYPOINT ["/usr/local/bin/rustxng"]
CMD ["--bind", "0.0.0.0", "--port", "29483"]

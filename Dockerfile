FROM debian:trixie-slim AS build
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
    clang-19 lld-19 libc6-dev binutils make pkg-config libsqlite3-dev libevent-dev \
    libjansson-dev libsodium-dev libcurl4-openssl-dev libzstd-dev python3
WORKDIR /src
COPY Makefile schema.sql build-page.py build-web.sh OCR-LICENSES.txt PDD-LICENSES.txt ./
COPY src/ src/
COPY app/ app/
COPY web/ web/
COPY include/ include/
ENV PATH="/usr/lib/llvm-19/bin:${PATH}"
RUN make CC=clang && strip build/cargo

FROM debian:trixie-slim
RUN apt-get update -qq && apt-get install -y --no-install-recommends \
    libsqlite3-0 libevent-2.1-7t64 libjansson4 libsodium23 libcurl4t64 libzstd1 \
    ca-certificates python3 poppler-utils && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data && chown 8777:8777 /data
LABEL org.opencontainers.image.source="https://github.com/IIeTp/cargo-xxl"
WORKDIR /app
COPY --from=build /src/build/cargo ./cargo
COPY --from=build /src/public/index.html public/index.html
COPY public/ocr/ public/ocr/
COPY schema.sql launcher.py start.sh VERSION OCR-LICENSES.txt PDD-LICENSES.txt ./
RUN touch container
ENV CARGO_BIND=0.0.0.0
USER 8777:8777
VOLUME ["/data"]
EXPOSE 8777
ENTRYPOINT ["python3","-I","/app/launcher.py"]

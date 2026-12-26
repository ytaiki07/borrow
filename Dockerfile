# The VM server in a container: build dist/borrow-server first (bun run build:server).
FROM debian:12-slim
COPY dist/borrow-server deploy/borrow-serve /usr/local/bin/
RUN useradd --system --home /data borrow && install -d -m 700 -o borrow -g borrow /data
USER borrow
ENV BORROW_DATA=/data \
    BORROW_LISTEN=0.0.0.0:8787
VOLUME /data
EXPOSE 8787
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/borrow-serve"]

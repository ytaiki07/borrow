FROM gcr.io/distroless/cc-debian12:nonroot
COPY dist/borrow /usr/local/bin/borrow
ENV BORROW_HOST=0.0.0.0 \
    BORROW_PORT=8787 \
    BORROW_DATA=/data
VOLUME /data
EXPOSE 8787
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/borrow"]
CMD ["serve"]

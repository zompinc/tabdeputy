# Firefox trusted input on Linux, end to end: Xvfb, a window manager, the
# current Firefox and tabdeputy, with the test build of the extension loaded.
# Build and run from the repo root:
#   podman build -f tests/linux/Dockerfile -t tabdeputy-linux-e2e .
#   podman run --rm tabdeputy-linux-e2e
# SCALE=2 (podman run -e SCALE=2 ...) runs it at twice the pixel density, and
# XVFB_ARGS passes more arguments to Xvfb.
#
# That builds tabdeputy and the extension here. CI builds them on the runner,
# with its Rust cache, and passes them in instead: `--target ci` with the
# `ci-build` build context holding `tabdeputy` and `extension/`.

# The extension build and the test scripts use Node's own type stripping,
# which Debian's Node (20) lacks.
FROM docker.io/library/node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818 AS node

# Pinned to the toolchain in rust-toolchain.toml.
FROM docker.io/library/rust:1.100.1-slim-trixie@sha256:6a8589f7477584a6dc4e8a573a3469fd8ce973e6c8124089da5bf37820d1c780 AS build
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /src
COPY . .
RUN cargo build --release --locked \
 && TABDEPUTY_TEST_ORIGINS=http://127.0.0.1/* node scripts/build-extension.mts

FROM docker.io/library/debian:trixie-slim@sha256:ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d AS runtime
# Firefox from Mozilla's repository: Debian's own is the ESR, well behind.
# A new FIREFOX_WEEK reinstalls it: CI passes the week, so a cached layer is
# at most a week old.
ARG FIREFOX_WEEK=
RUN echo "Firefox as of ${FIREFOX_WEEK:-now}" \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates wget \
 && install -d -m 0755 /etc/apt/keyrings \
 && wget -q https://packages.mozilla.org/apt/repo-signing-key.gpg -O /etc/apt/keyrings/packages.mozilla.org.asc \
 && echo "deb [signed-by=/etc/apt/keyrings/packages.mozilla.org.asc] https://packages.mozilla.org/apt mozilla main" > /etc/apt/sources.list.d/mozilla.list \
 && printf 'Package: *\nPin: origin packages.mozilla.org\nPin-Priority: 1000\n' > /etc/apt/preferences.d/mozilla \
 && apt-get update \
 && apt-get install -y --no-install-recommends firefox xvfb openbox python3 python3-xlib \
 && rm -rf /var/lib/apt/lists/*
RUN useradd -m tester
COPY --from=node /usr/local/bin/node /usr/local/bin/node
USER tester
WORKDIR /home/tester
CMD ["sh", "/opt/tabdeputy/tests/run.sh"]

# CI: tabdeputy and the extension built on the runner.
FROM runtime AS ci
COPY --from=ci-build tabdeputy /usr/local/bin/tabdeputy
COPY --from=ci-build extension /opt/tabdeputy/extension
COPY tests/linux /opt/tabdeputy/tests

# The default: tabdeputy and the extension built above.
FROM runtime
COPY --from=build /src/target/release/tabdeputy /usr/local/bin/tabdeputy
COPY --from=build /src/artifacts/extension-test/firefox /opt/tabdeputy/extension
COPY tests/linux /opt/tabdeputy/tests

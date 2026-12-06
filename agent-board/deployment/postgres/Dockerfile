FROM postgres:19-trixie@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e

# The upstream image predates these Debian fixes. Pin the installed binary
# packages so an unavailable update fails the build instead of silently retaining
# a vulnerable library; PostgreSQL itself stays on the reviewed upstream build.
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade \
        libzstd1=1.5.7+dfsg-1+deb13u1 \
        zstd=1.5.7+dfsg-1+deb13u1 \
        login.defs=1:4.17.4-2+deb13u1 \
        passwd=1:4.17.4-2+deb13u1 \
        libssl3t64=3.5.10-1~deb13u1 \
        openssl=3.5.10-1~deb13u1 \
        openssl-provider-legacy=3.5.10-1~deb13u1 \
    && rm -rf /var/lib/apt/lists/*

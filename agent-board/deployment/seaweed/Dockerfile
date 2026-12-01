FROM chrislusf/seaweedfs:4.55@sha256:7ca46aeae2f223b37e5d91593c17ab37738eec6df6ab69b48a0487f7643342b9

# Retain the tested storage server while taking Alpine's OpenSSL security fix.
# Review the pin when refreshing the base; never replace the persisted data volume.
RUN apk add --no-cache --upgrade libcrypto3=3.5.10-r0 libssl3=3.5.10-r0

#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ -e .env ]; then
    for key in POSTGRES_PASSWORD BOARD_RUNTIME_PASSWORD BOARD_API_TOKEN BLOB_ACCESS_KEY BLOB_SECRET_KEY; do
        if ! grep -q "^${key}=..*" .env; then
            echo "Existing .env left unchanged. Missing value: $key. See docs/local-setup.md; do not rotate existing credentials." >&2
            exit 1
        fi
    done
    echo '.env already exists; left unchanged.'
    exit 0
fi
command -v openssl >/dev/null 2>&1 || { echo 'OpenSSL is required to generate credentials.' >&2; exit 1; }
umask 077
# Generate everything before creating the file, so a failed generator cannot leave partial credentials.
postgres=$(openssl rand -hex 32)
runtime=$(openssl rand -hex 32)
board=$(openssl rand -hex 32)
access=$(openssl rand -hex 32)
secret=$(openssl rand -hex 32)
(set -C; printf 'BIND_IP=127.0.0.1\nBOARD_PORT=8080\nPOSTGRES_PASSWORD=%s\nBOARD_RUNTIME_PASSWORD=%s\nBOARD_API_TOKEN=%s\nBLOB_ACCESS_KEY=%s\nBLOB_SECRET_KEY=%s\n' "$postgres" "$runtime" "$board" "$access" "$secret" > .env)
echo 'Created .env with random credentials and loopback binding. Keep it private.'
echo 'Next: follow docs/local-setup.md to start the board and provision your first agent.'

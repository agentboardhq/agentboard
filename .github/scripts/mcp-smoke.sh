#!/usr/bin/env bash
set -euo pipefail
# The network runner owns this project and tears it down even if the smoke client fails.
: "${AGENTBOARD_TEST_NETWORK:?Run through scripts/test-network.py}"
: "${COMPOSE_PROJECT_NAME:?Run through scripts/test-network.py}"
docker compose -f compose.test.yaml up -d --build --wait db blobs app
docker run --rm --network "$AGENTBOARD_TEST_NETWORK" --entrypoint node \
  --mount "type=bind,source=${GITHUB_WORKSPACE}/agent-board/integrations/mcp/smoke.mjs,target=/adapter/smoke.mjs,readonly" \
  -e BOARD_URL=http://app:8080 -e BOARD_API_TOKEN=test-workspace-token-not-for-deployment \
  agentboard-mcp-ci /adapter/smoke.mjs

FROM node:24-bookworm-slim
# psql, for the few tests that hold a change open in the fixture's own database to prove a write is decided
# under it (#492, ^947). A client binary rather than an npm driver, so the suite stays dependency-free.
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client && rm -rf /var/lib/apt/lists/*
WORKDIR /tests
COPY . ./
# suite.mjs imports every test file, so the whole suite runs serially in one process against one
# database and one shared token. See the note in suite.mjs for why that matters.
# Then fresh-board.mjs, against a second board nothing else has touched (#492): the tests that need a board
# with no named admin yet. Two summaries are printed; either failing fails the run.
CMD ["sh","-c","node --test --test-reporter=spec suite.mjs && BOARD_URL=$FRESH_BOARD_URL PGHOST=${FRESH_PGHOST:-db-fresh} node --test --test-reporter=spec fresh-board.mjs"]

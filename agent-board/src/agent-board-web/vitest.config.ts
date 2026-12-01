// Vitest replaces vite.config.ts rather than extending it when this file exists, which is why it is a
// separate file: nothing in the app's Vite config -- the dev proxy to :5094 and Fast Refresh -- has any
// meaning in a test run, and inheriting them would only invite a test to depend on a running API.

import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // useBoard mounts through @testing-library/react, so it needs a document to render into.
    environment: 'jsdom',
    // Explicit imports from 'vitest' instead of injected globals, so a test file type-checks under the
    // same tsconfig.app.json as the source it covers and needs no ambient types of its own.
    globals: false,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    // The default reporter swallows console output from passing tests. The API suite in
    // agent-board/tests ends every case with a line stating what it just proved, and that line is worth
    // far more in a green CI log than in a red one -- so keep it visible.
    reporters: ['verbose'],
  },
})

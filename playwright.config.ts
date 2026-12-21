import { defineConfig } from '@playwright/test'

// Tests of the app itself in a browser (npm run e2e). They run against the
// built app, so build first. The files are named *.e2e.ts to keep Vitest off them.
export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.e2e.ts',
  timeout: 60_000,
  fullyParallel: true,
  workers: 2, // each page nests on workers of its own
  use: { baseURL: 'http://localhost:4174', viewport: { width: 1300, height: 850 } },
  webServer: { command: 'npx vite preview --port 4174 --strictPort', port: 4174 },
})

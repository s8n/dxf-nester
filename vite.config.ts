import { execSync } from 'node:child_process'
import { defineConfig } from 'vite'

/**
 * Version shown in the footer: v<commit date, UTC, YYYYMMDDHHMM>-<short hash>,
 * with "+" appended when the build includes uncommitted changes. "dev" if git
 * is not available where the build runs.
 */
function appVersion(): string {
  const git = (args: string): string => execSync(`git ${args}`, { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } }).trim()
  try {
    const stamp = git('log -1 --date=format-local:%Y%m%d%H%M --format=%cd')
    const hash = git('rev-parse --short=7 HEAD')
    const dirty = git('status --porcelain --untracked-files=no') !== ''
    return `v${stamp}-${hash}${dirty ? '+' : ''}`
  } catch {
    return 'dev'
  }
}

export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: { target: 'es2020' },
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  // Vitest (not typed here, to keep vite's own config type).
  // Worktrees under .claude/ hold whole copies of the repository, tests included.
  // Many tests nest for real, some for ten seconds: well past the default limit of five.
  ...{ test: { testTimeout: 60_000, setupFiles: ['tests/setup.ts'], exclude: ['**/node_modules/**', '**/dist/**', '**/.claude/**'] } },
})

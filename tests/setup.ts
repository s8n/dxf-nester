// Loads the Rust core (nest-core/pkg) once for every test file: the nesting
// functions in src/nest/core.ts are calls into it.
import { readFileSync } from 'node:fs'
import { initCoreSync } from '../src/nest/core'

initCoreSync({ module: readFileSync(new URL('../nest-core/pkg/nest_core_bg.wasm', import.meta.url)) })

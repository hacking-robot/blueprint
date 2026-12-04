// Preloaded into a script with `--preload`, by one test of scripts/worker.ts:
// the end() of every pool never settles, as the end of a pool whose last
// connection never came back. This is not a test file.
import pg from 'pg'

pg.Pool.prototype.end = () => new Promise<void>(() => undefined)

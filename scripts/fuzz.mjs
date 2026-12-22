// Довгий фаззинг: випадкове зерно й у багато разів більше прикладів, ніж у npm test.
//   npm run test:fuzz            — 2000 прикладів на властивість
//   npm run test:fuzz -- 20000   — довше
// Знайдений збій друкує seed і path; повторити: FUZZ_SEED=<seed> FUZZ_RUNS=<n> npx vitest run tests/fuzz
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import path from 'path';

const runs = process.argv[2] || process.env.FUZZ_RUNS || '2000';
if (!/^[1-9]\d*$/.test(runs)) {
  console.error('usage: npm run test:fuzz -- <number of runs>');
  process.exit(2);
}
const vitest = path.join(path.dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
const { status } = spawnSync(process.execPath, [vitest, 'run', 'tests/fuzz', '--testTimeout', '600000'], {
  stdio: 'inherit',
  env: { ...process.env, FUZZ_RUNS: runs, FUZZ_SEED: process.env.FUZZ_SEED || 'random' },
});
process.exit(status ?? 1);

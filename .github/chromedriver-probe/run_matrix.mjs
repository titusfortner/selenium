// Runs probe.mjs for every case and strategy, RUNS times, each in its own process group with a
// hard timeout, and appends one JSON line per run to OUT. Verbose driver logs are kept only for
// runs that did not pass.
//
//   CHROMEDRIVER=/path [CHROME=/path] DRIVER_LABEL=control node run_matrix.mjs \
//     --out results.jsonl [--logs dir] [--runs 10] [--strategies normal,eager] [--cases a,b] [--skip a,b] [--shard 1/2]
import { spawn, execFileSync, execSync } from 'node:child_process';
import { appendFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HARD_TIMEOUT_MS = 90000;
const here = dirname(fileURLToPath(import.meta.url));
const probe = join(here, 'probe.mjs');
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const out = arg('out', 'results.jsonl');
const logs = arg('logs');
const runs = Number(arg('runs', 10));
const strategies = arg('strategies', 'normal,eager').split(',');
const skip = (arg('skip', '') || '').split(',').filter(Boolean);
const all = execFileSync(process.execPath, [probe, '--list'], { encoding: 'utf8' }).trim().split('\n');
const [shard, shards] = (arg('shard', '1/1')).split('/').map(Number);
const cases = (arg('cases') ? arg('cases').split(',') : all).filter((c, i) => !skip.includes(c) && i % shards === shard - 1);
const label = process.env.DRIVER_LABEL || 'driver';
if (logs) mkdirSync(logs, { recursive: true });

const cleanup = () => {
  if (process.platform !== 'linux') return;
  // -x for the driver: the runner's own command line contains "chromedriver-probe"
  for (const cmd of ['pkill -9 -x chromedriver', "pkill -9 -f 'chrome-linux64/chrome'"]) {
    try { execSync(cmd, { stdio: 'ignore' }); } catch { /* none left */ }
  }
};

function runOne(name, strategy, run) {
  const logPath = logs ? join(logs, `${label}-${name}-${strategy}-${run}.log`) : undefined;
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [probe, name, strategy], { detached: true, env: { ...process.env, LOG_PATH: logPath ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, HARD_TIMEOUT_MS);
    child.on('exit', () => {
      clearTimeout(timer);
      const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
      const r = line ? JSON.parse(line.slice(7))
        : { case: name, strategy, outcome: 'hang', notes: [`probe killed or crashed after ${Date.now() - t0} ms`, stderr.slice(-400)], t: {} };
      Object.assign(r, { driver: label, run, wall: Date.now() - t0 });
      if (logPath && existsSync(logPath)) { if (r.outcome === 'pass') rmSync(logPath); else r.log = logPath; }
      resolve(r);
    });
  });
}

for (let run = 1; run <= runs; run++) {
  for (const name of cases) {
    for (const strategy of strategies) {
      const r = await runOne(name, strategy, run);
      cleanup();
      appendFileSync(out, `${JSON.stringify(r)}\n`);
      console.log(`[${label}] run ${run} ${name} ${strategy}: ${r.outcome} ${JSON.stringify(r.t)} ${r.notes.join(' / ').slice(0, 300)}`);
    }
  }
}

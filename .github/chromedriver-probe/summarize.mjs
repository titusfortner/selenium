// Summarizes run_matrix.mjs output into markdown: outcome counts per case, strategy and driver,
// with median times (event / reply / command, in ms), then one example note per non-pass outcome.
//
//   node summarize.mjs results-*.jsonl > summary.md
import { readFileSync } from 'node:fs';

const rows = process.argv.slice(2).flatMap((f) => readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const order = ['control', 'cl8756131-ps2', 'cl8756753-ps3'];
const drivers = [...new Set(rows.map((r) => r.driver))].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
const keys = [...new Set(rows.map((r) => `${r.case}|${r.strategy}`))];
const median = (xs) => { const v = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : '-'; };

const out = [];
out.push('Versions:');
for (const d of drivers) {
  const r = rows.find((x) => x.driver === d && x.browserVersion);
  out.push(`- ${d}: Chrome ${r?.browserVersion ?? '?'}, driver ${r?.driverVersion ?? '?'}`);
}
out.push('', `| case | strategy | ${drivers.join(' | ')} |`, `|---|---|${drivers.map(() => '---').join('|')}|`);
for (const key of keys) {
  const [c, strategy] = key.split('|');
  const cells = drivers.map((d) => {
    const rs = rows.filter((r) => r.driver === d && r.case === c && r.strategy === strategy);
    if (!rs.length) return 'not run';
    const counts = {};
    for (const r of rs) counts[r.outcome] = (counts[r.outcome] || 0) + 1;
    const tally = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([o, n]) => `${o} ${n}/${rs.length}`).join(', ');
    return `${tally} (${median(rs.map((r) => r.t.event))} / ${median(rs.map((r) => r.t.reply))} / ${median(rs.map((r) => r.t.command))})`;
  });
  out.push(`| ${c} | ${strategy} | ${cells.join(' | ')} |`);
}
out.push('', 'Cells: outcome counts (median ms for blocked event / handler reply / command).', '', '## Non-pass examples', '');
const seen = new Set();
for (const r of rows) {
  if (r.outcome === 'pass') continue;
  const k = `${r.driver}|${r.case}|${r.strategy}|${r.outcome}`;
  if (seen.has(k)) continue;
  seen.add(k);
  out.push(`- ${r.driver} ${r.case} ${r.strategy} ${r.outcome} (run ${r.run}): ${r.notes.join(' / ').replace(/\|/g, '\\|').slice(0, 500)}`);
}
console.log(out.join('\n'));

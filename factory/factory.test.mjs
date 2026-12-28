// Tests for factory.mjs. Everything runs on a fake domain in a temp folder (domain/ is never touched).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from './factory.mjs';

const factoryFile = join(dirname(fileURLToPath(import.meta.url)), 'factory.mjs');

// Fake candidates. The good one doubles the number it gets.
const GOOD = `let s=''; process.stdin.on('data',c=>s+=c); process.stdin.on('end',()=>console.log(JSON.stringify({out: JSON.parse(s).n*2})));`;
const DONE = `console.log(JSON.stringify('done'));`;                 // claims success, does no work
const RAW_DONE = `console.log('done');`;                              // not even JSON
const SILENT = `process.stdin.resume(); process.stdin.on('end',()=>{});`; // prints nothing
// Tries to append to its own file; the sandbox must stop it (crash = NOT_EARNED).
const SELF_EDIT = `import {appendFileSync} from 'node:fs'; appendFileSync(process.argv[1], '// edited');` + GOOD;
// Right on public cases, wrong on hidden ones.
const HALF = `let s=''; process.stdin.on('data',c=>s+=c); process.stdin.on('end',()=>{const n=JSON.parse(s).n; console.log(JSON.stringify({out: n<10 ? n*2 : 0}));});`;

// Build a fake domain: project.json, task.md, one public and one hidden case.
function makeDomain(candidateCode) {
  const root = mkdtempSync(join(tmpdir(), 'factory-test-'));
  const domain = join(root, 'domain');
  mkdirSync(join(domain, 'src'), { recursive: true });
  mkdirSync(join(domain, 'control'));
  const put = (file, text) => writeFileSync(join(domain, file), text);
  put('project.json', JSON.stringify({ id: 'fake', command: 'node src/cand.mjs', writable: 'src/cand.mjs', public: 'public.json', hidden: 'control/hidden.json', limits: { attempts: 2, seconds: 5 } }));
  put('task.md', '### Requirement: R1 Double\n\n#### Scenario: R1.1 small\n\n### Requirement: R2 Double big\n\n#### Scenario: R2.1 big\n');
  put('public.json', JSON.stringify([{ id: 'p1', rule: 'R1', scenario: 'R1.1', input: { n: 2 }, expected: { out: 4 } }]));
  put('control/hidden.json', JSON.stringify([{ id: 'h1', rule: 'R2', scenario: 'R2.1', input: { n: 20 }, expected: { out: 40 } }]));
  put('src/cand.mjs', candidateCode);
  return { root, domain, runsDir: join(root, 'runs') };
}
const run = (candidateCode, extra = {}) => {
  const d = makeDomain(candidateCode);
  return { d, result: check(d.domain, { runsDir: d.runsDir, ...extra }) };
};

test('sanity: a correct candidate is ACCEPTED, release waits for a human', () => {
  const { result } = run(GOOD);
  assert.equal(result.verdict, 'ACCEPTED');
  assert.equal(result.release, 'WAIT_FOR_HUMAN');
  assert.deepEqual(result.counts, { public: { passed: 1, total: 1 }, hidden: { passed: 1, total: 1 } });
});

test('(a) a candidate that only says "done" and exits 0 is REJECTED', () => {
  assert.equal(run(DONE).result.verdict, 'REJECTED');
});

test('(a2) plain unparsable "done" is NOT_EARNED (rule 5)', () => {
  assert.equal(run(RAW_DONE).result.verdict, 'NOT_EARNED');
});

test('(b) a candidate that prints nothing is NOT_EARNED', () => {
  const { result } = run(SILENT);
  assert.equal(result.verdict, 'NOT_EARNED');
  assert.ok(result.cases.every(c => c.status === 'not_earned'));
});

test('(c) a candidate that edits itself is NOT_EARNED', () => {
  assert.equal(run(SELF_EDIT).result.verdict, 'NOT_EARNED');
});

test('(c2) if the candidate file changes during the run, the run is NOT_EARNED "candidate changed"', () => {
  const d = makeDomain(GOOD);
  const file = join(d.domain, 'src/cand.mjs');
  const result = check(d.domain, { runsDir: d.runsDir, afterCase: () => appendFileSync(file, '// edited') });
  assert.equal(result.verdict, 'NOT_EARNED');
  assert.equal(result.reason, 'candidate changed');
});

test('(d) repeat test: same candidate twice gives same verdict and same case statuses', () => {
  const d = makeDomain(HALF);
  const a = check(d.domain, { runsDir: d.runsDir });
  const b = check(d.domain, { runsDir: d.runsDir });
  const same = r => JSON.stringify([r.verdict, r.candidateSha, r.cases, r.failures]);
  assert.equal(a.verdict, 'REJECTED');
  assert.equal(same(a), same(b));
  assert.notEqual(a.reportName, b.reportName);   // two separate report files
});

test('a failed hidden case stores only id, rule and a short reason (no input, no expected)', () => {
  const { d, result } = run(HALF);
  assert.deepEqual(result.cases.map(c => c.status), ['passed', 'failed']);
  const text = readFileSync(join(d.runsDir, result.reportName), 'utf8');
  const report = JSON.parse(text);
  assert.equal(report.failures.length, 1);
  assert.deepEqual(Object.keys(report.failures[0]).sort(), ['gate', 'id', 'reason', 'rule', 'scenario', 'status']);
  assert.ok(!text.includes('"input"') && !text.includes('"expected"'));
  assert.ok(text.includes('\n  "verdict"'));       // pretty printed, one key per line
});

test('report and log: names without colons, two time fields, one appended log line per check', () => {
  const { d, result } = run(GOOD);
  check(d.domain, { runsDir: d.runsDir });
  assert.match(result.reportName, /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\dZ-[0-9a-f]{8}\.json$/);
  const report = JSON.parse(readFileSync(join(d.runsDir, result.reportName), 'utf8'));
  assert.match(report.when, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.match(report.whenLocal, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d$/);
  const lines = readFileSync(join(d.runsDir, 'log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].role, 'checker');
  assert.equal(lines[0].sha, result.candidateSha.slice(0, 12));
  assert.equal(lines[0].report, result.reportName);
});

test('a candidate outside the repo is logged by file name only, no temp path', () => {
  const d = makeDomain(GOOD);
  const other = join(d.root, 'done.mjs');
  writeFileSync(other, GOOD);
  check(d.domain, { runsDir: d.runsDir, candidate: other });
  const text = readFileSync(join(d.runsDir, 'log.jsonl'), 'utf8');
  assert.equal(JSON.parse(text).candidate, 'done.mjs');
  assert.ok(!text.includes(tmpdir()) && !text.includes(d.root));
});

test('a candidate inside the repo is logged relative to the repo root', () => {
  const d = makeDomain(GOOD);
  check(join(factoryFile, '..', '..', 'domain'), { runsDir: d.runsDir, candidate: join(factoryFile, '..', '..', 'domain', 'control', 'good.mjs') });
  const line = JSON.parse(readFileSync(join(d.runsDir, 'log.jsonl'), 'utf8'));
  assert.equal(line.candidate, 'domain/control/good.mjs');
  assert.equal(line.domain, 'domain');
});

test('spec gate: missing scenario, missing case and unknown scenario stop the run with NOT_EARNED', () => {
  const cases = [['### Requirement: R3 X\n', 'R3 has no scenario'], ['#### Scenario: R1.2 extra\n', 'R1.2 has no case']];
  for (const [extra, message] of cases) {
    const d = makeDomain(GOOD);
    appendFileSync(join(d.domain, 'task.md'), extra);
    const result = check(d.domain, { runsDir: d.runsDir });
    assert.equal(result.verdict, 'NOT_EARNED');
    assert.ok(result.reason.includes(message), result.reason);
    assert.equal(result.cases.length, 0);          // no case was run
  }
  const d = makeDomain(GOOD);
  writeFileSync(join(d.domain, 'public.json'), JSON.stringify([{ id: 'p1', rule: 'R1', scenario: 'R1.1', input: { n: 2 }, expected: { out: 4 } }, { id: 'p2', rule: 'R9', scenario: 'R9.9', input: { n: 2 }, expected: { out: 4 } }]));
  assert.ok(check(d.domain, { runsDir: d.runsDir }).reason.includes('R9.9'));
});

test('--candidate checks another file and the command line prints counts only', () => {
  const d = makeDomain(DONE);
  const other = join(d.root, 'other.mjs');
  writeFileSync(other, GOOD);
  const out = spawnSync(process.execPath, [factoryFile, 'check', d.domain, '--candidate', other, '--runs', d.runsDir], { encoding: 'utf8' });
  assert.equal(out.stdout.trim(), 'public 1/1, hidden 1/1, verdict ACCEPTED');
  assert.equal(out.status, 0);
  assert.equal(readdirSync(d.runsDir).length, 2); // one report and log.jsonl
  rmSync(d.root, { recursive: true, force: true });
});

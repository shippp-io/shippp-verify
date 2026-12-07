// The fire drill for "a Shippp step is red unless Shippp left its result".
//
// Before this, a Shippp command that started, did nothing and ended well left
// the step that ran it green: the check's step had no result to hand on, and
// said so only in a warning. On Linux and macOS, through npx, every release
// of Shippp's package before 0.20.6 did exactly that. So each step that
// starts Shippp now reads what Shippp left, and is red, in words, when it
// left nothing to read.
//
// The two steps that start Shippp, the check in `verify` and the measure in
// `quality`, are taken out of verify.yml as GitHub would hand them to bash,
// with Shippp's command swapped for a real program and nothing else changed,
// written to a file of their own and run as GitHub runs a bash step:
// `bash --noprofile --norc -eo pipefail`, with the runner's temporary folder
// a folder made here. The programs:
//
//   node -e ""                 does nothing and ends well: what Shippp did
//                              through npx before 0.20.6. Red.
//   a writer                   writes a result in the shape the next step
//                              reads, and ends well. Green.
//   node -e "process.exit(1)"  writes nothing and ends badly. Red.
//   an empty file              writes a file with nothing in it. Red.
//
// Nothing stands in for GitHub, git or Shippp: the step's own lines run, and
// the programs are real ones. What this cannot show is the real package on a
// real runner, which only a run in a project's repository shows.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = fs
  .readFileSync(path.join(HERE, "../.github/workflows/verify.yml"), "utf8")
  .replace(/\r\n/g, "\n");

/** One job's lines: from its name to the next job's, or the end. */
function job(name) {
  const start = WORKFLOW.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `the ${name} job is in the workflow`);
  const rest = WORKFLOW.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/**
 * One step of a job, by its name: the script GitHub hands the shell. A
 * `run: |` block with the YAML's indent taken off, or a `run:` of one line.
 */
function step(jobName, stepName) {
  const lines = job(jobName);
  const at = lines.indexOf(`      - name: ${stepName}\n`);
  assert.notEqual(at, -1, `the ${jobName} job has a step called ${stepName}`);
  const end = lines.indexOf("\n      - ", at + 1);
  const text = end === -1 ? lines.slice(at) : lines.slice(at, end + 1);
  assert.doesNotMatch(text, /^ {8}shell:/m, "a bash step: GitHub's default shell on Linux");
  const block = text.indexOf("        run: |\n");
  if (block === -1) {
    const one = /^ {8}run: (\S[^\n]*)$/m.exec(text);
    assert.ok(one, `the step ${stepName} has a script`);
    return one[1] + "\n";
  }
  const body = [];
  for (const line of text.slice(block + "        run: |\n".length).split("\n")) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

/** How a step starts Shippp: the copy the project installed, by either name. */
const SHIPPP = /npx --no-install (?:@shippp-io\/governance|shippp-governance)(?= )/g;

const CHECK = step("verify", "Every layer of the Shippp check");
const HAND_ON = step("verify", "Hand the result to the next job");
const MEASURE = step("quality", "Measure how well the app is built");

let root;
let made = 0;
/** A new folder under the drill's own. */
const folder = (name) => {
  const dir = path.join(root, `${name}-${++made}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shippp-result-or-red-"));
});

/** The report `verify --all --ci-report` writes, in the shape the next jobs read. */
const REPORT = {
  projectId: "8f3a1c2d-4b5e-4f70-8192-a3b4c5d6e7f8",
  verifierVersion: "governance/0.20.6",
  layers: [
    { layer: 2, status: "checked", checks: [], evidenceSha256: null },
    { layer: 5, status: "failed", checks: [], evidenceSha256: null },
  ],
  integrity: "intact",
};

/** What `quality --json` prints, as the command writes it. */
const FIGURES = {
  formula: 1,
  tools: "ESLint 10.13.0 with eslint-plugin-sonarjs 4.2.2, jscpd 5.4.2, madge 8.0.0, Stryker 10.1.1",
  stack: "JavaScript/TypeScript",
  files: ["src/a.ts"],
  unread: [],
  figures: {
    files: 1,
    lines: 10,
    complexFunctions: 0,
    duplicatedPercent: 0,
    importLoops: 0,
    tests: { kind: "measured", caught: 3, made: 4 },
  },
  score: { version: 1, overall: 70, structure: 86, testStrength: 54, parts: null, reasons: [] },
};

/**
 * A real program, written to a file here, run by Node with the arguments the
 * step gives Shippp. `body` is its code; `ciReport` in it is the file the
 * step named after --ci-report=, or null.
 */
function program(body) {
  const file = path.join(folder("program"), "program.js");
  fs.writeFileSync(
    file,
    [
      "const fs = require('fs');",
      "const flag = process.argv.slice(2).find((a) => a.startsWith('--ci-report='));",
      "const ciReport = flag ? flag.slice('--ci-report='.length) : null;",
      body,
      "",
    ].join("\n"),
  );
  return `node '${file}'`;
}

const NO_OP = 'node -e ""';
const FAILS_SILENT = 'node -e "process.exit(1)"';
const WRITES_REPORT = () => program(`fs.writeFileSync(ciReport, JSON.stringify(${JSON.stringify(REPORT)}));`);
const WRITES_EMPTY = () => program("fs.writeFileSync(ciReport, '');");
const WRITES_REPORT_FAILS = () => program(`fs.writeFileSync(ciReport, JSON.stringify(${JSON.stringify(REPORT)}));\nprocess.exitCode = 1;`);
const PRINTS_FIGURES = () => program(`process.stdout.write(JSON.stringify(${JSON.stringify(FIGURES)}, null, 2));`);
const PRINTS = (text) => program(`process.stdout.write(${JSON.stringify(text)});`);
const PRINTS_FIGURES_FAILS = () => program(`process.stdout.write(JSON.stringify(${JSON.stringify(FIGURES)}));\nprocess.exitCode = 3;`);

/**
 * Runs a step's script as GitHub runs a bash step, with Shippp's command
 * swapped for `command`. `temp` is the runner's temporary folder.
 */
function runStep(script, command, temp = folder("runner-temp")) {
  const swapped = script.replace(SHIPPP, () => command);
  assert.equal(script.match(SHIPPP)?.length, 1, "the step starts Shippp once");
  const file = path.join(folder("step"), "step.sh");
  fs.writeFileSync(file, swapped);
  const output = path.join(temp, "github-output");
  if (!fs.existsSync(output)) fs.writeFileSync(output, "");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", file], {
    cwd: folder("checkout"),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
    encoding: "utf8",
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), temp };
}

/** The step after the check, as GitHub runs it: what it handed on, decoded, or null. */
function handOn(temp) {
  const output = path.join(temp, "github-output");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", HAND_ON], {
    env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
    encoding: "utf8",
  });
  const line = fs
    .readFileSync(output, "utf8")
    .split("\n")
    .find((l) => l.startsWith("report="));
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), report: line ? JSON.parse(Buffer.from(line.slice(7), "base64").toString("utf8")) : null };
}

const NO_RESULT = /^::error title=Shippp left no result::/m;
const UPDATE = "node node_modules/@shippp-io/governance/dist/cli.js update";

test("the two steps that start Shippp were found in the workflow, each starting Shippp once", () => {
  for (const script of [CHECK, MEASURE]) assert.equal(script.match(SHIPPP)?.length, 1, script);
  assert.match(CHECK, /verify --all --ci-report="\$RUNNER_TEMP\/shippp-report\.json"/);
  assert.match(MEASURE, /quality --json --minutes=40 > "\$RUNNER_TEMP\/shippp-quality\.json"/);
  assert.match(HAND_ON, /base64 -w0 "\$RUNNER_TEMP\/shippp-report\.json"/);
});

test("both steps start Shippp by its own package's name, from the copy the project installed", () => {
  assert.match(CHECK, /^npx --no-install @shippp-io\/governance verify /m);
  assert.match(MEASURE, /^npx --no-install @shippp-io\/governance quality /m);
});

// ── the check, in the verify job ───────────────────────────────────────────

test("the check: a Shippp that does nothing and ends well is red, and says Shippp left no result", () => {
  const run = runStep(CHECK, NO_OP);
  assert.notEqual(run.code, 0, run.out);
  assert.match(run.out, NO_RESULT);
  assert.equal(handOn(run.temp).report, null, "and nothing is handed on");
});

test("the check: one that writes its result and ends well is green, and its result is handed on as written", () => {
  const run = runStep(CHECK, WRITES_REPORT());
  assert.equal(run.code, 0, run.out);
  assert.doesNotMatch(run.out, /::error|::warning/);
  const handed = handOn(run.temp);
  assert.equal(handed.code, 0, handed.out);
  assert.deepEqual(handed.report, REPORT);
});

test("the check: one that writes nothing and ends badly is red, and says Shippp left no result", () => {
  const run = runStep(CHECK, FAILS_SILENT);
  assert.notEqual(run.code, 0, run.out);
  assert.match(run.out, NO_RESULT);
});

test("the check: an empty result is red, and is not handed on", () => {
  const run = runStep(CHECK, WRITES_EMPTY());
  assert.ok(fs.existsSync(path.join(run.temp, "shippp-report.json")), "the file is there, with nothing in it");
  assert.notEqual(run.code, 0, run.out);
  assert.match(run.out, NO_RESULT);
  assert.equal(handOn(run.temp).report, null);
});

test("the check: a result that is there keeps the check's own failure, with no word of a missing result, and is handed on", () => {
  const run = runStep(CHECK, WRITES_REPORT_FAILS());
  assert.equal(run.code, 1, run.out);
  assert.doesNotMatch(run.out, NO_RESULT);
  assert.deepEqual(handOn(run.temp).report, REPORT);
});

test("the check: a result left by an earlier step is not taken for this one's", () => {
  // The runner's temporary folder is the job's; nothing before the check
  // writes there, and a stale file would read as a result.
  assert.doesNotMatch(job("verify").slice(0, job("verify").indexOf("- name: Every layer")), /shippp-report\.json/);
});

// ── the measure, in the quality job ────────────────────────────────────────

test("the measure: a Shippp that does nothing and ends well is red, and says Shippp left no result", () => {
  const run = runStep(MEASURE, NO_OP);
  assert.notEqual(run.code, 0, run.out);
  assert.match(run.out, NO_RESULT);
});

test("the measure: one that prints its figures and ends well is green", () => {
  const run = runStep(MEASURE, PRINTS_FIGURES());
  assert.equal(run.code, 0, run.out);
  assert.doesNotMatch(run.out, /::error|::warning/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run.temp, "shippp-quality.json"), "utf8")), FIGURES);
});

test("the measure: one that prints nothing and ends badly is red, and says Shippp left no result", () => {
  const run = runStep(MEASURE, FAILS_SILENT);
  assert.notEqual(run.code, 0, run.out);
  assert.match(run.out, NO_RESULT);
});

test("the measure: an empty result, or one that is not JSON, is red", () => {
  for (const text of ["", "\n", "not json", "{\"formula\": 1"]) {
    const run = runStep(MEASURE, PRINTS(text));
    assert.notEqual(run.code, 0, JSON.stringify(text) + run.out);
    assert.match(run.out, NO_RESULT, JSON.stringify(text));
  }
});

test("the measure: figures that are there keep the measure's own failure, with no word of a missing result", () => {
  const run = runStep(MEASURE, PRINTS_FIGURES_FAILS());
  assert.equal(run.code, 3, run.out);
  assert.doesNotMatch(run.out, NO_RESULT);
});

// ── what a founder is told ─────────────────────────────────────────────────

test("the red line tells an install older than 0.20.6 the command that updates it, and to push what it changes", () => {
  for (const script of [CHECK, MEASURE]) {
    const run = runStep(script, NO_OP);
    const line = run.out.split("\n").find((l) => NO_RESULT.test(l));
    assert.ok(line, run.out);
    assert.ok(line.includes("older than 0.20.6"), line);
    assert.ok(line.includes(UPDATE), line);
    assert.match(line, /commit what it changes, and push\.$/);
    // One line, said once.
    assert.equal(run.out.split("\n").filter((l) => NO_RESULT.test(l)).length, 1);
  }
});

test("neither step warns its way past a missing result any more", () => {
  const verify = job("verify");
  const quality = job("quality");
  assert.doesNotMatch(verify, /::warning title=Shippp::The layer check left no result/);
  assert.doesNotMatch(quality, /::warning title=Shippp::The measure left no figures/);
});

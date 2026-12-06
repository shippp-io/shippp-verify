// The fire drill for the tag rule, held to what it may touch, and run for real.
//
// The drill's script is taken out of v1-drill.yml as GitHub would hand it to
// Node, written to a file of its own, and run as a separate process in a
// clone of a real repository made with git here. That repository has no
// rule, as a repository would without the owner's tag rule: the drill must
// fail, say so, and leave v1-drill where it was.
//
// What this cannot show is the drill passing: that takes GitHub's rule
// refusing the push, which only a run on GitHub has.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW = fs
  .readFileSync(path.join(HERE, "../.github/workflows/v1-drill.yml"), "utf8")
  .replace(/\r\n/g, "\n");
const CODE = WORKFLOW.split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");

/** The lines under the step's `run: |`, with the YAML's indent taken off. */
function stepScript() {
  const marker = "        shell: node {0}\n";
  const from = WORKFLOW.indexOf(marker);
  assert.notEqual(from, -1, "the drill runs as Node");
  assert.equal(WORKFLOW.indexOf(marker, from + 1), -1, "in one step");
  const run = WORKFLOW.indexOf("        run: |\n", from);
  assert.notEqual(run, -1);
  const body = [];
  for (const line of WORKFLOW.slice(run + "        run: |\n".length).split("\n")) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

const SCRIPT = stepScript();

let root;
let scriptFile;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shippp-v1-drill-"));
  scriptFile = path.join(root, "drill.js");
  fs.writeFileSync(scriptFile, SCRIPT);
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

let made = 0;
const folder = (name) => {
  const dir = path.join(root, `${name}-${++made}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
function git(cwd, ...args) {
  const r = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args],
    { cwd, encoding: "utf8" },
  );
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A remote with main at two commits, and a checkout of it as a run's is. `drill` is where v1-drill is put, or null. */
function repository({ drill }) {
  const origin = folder("origin");
  git(origin, "init", "-q", "--bare", "-b", "main", ".");
  const work = folder("work");
  git(work, "init", "-q", "-b", "main", ".");
  git(work, "remote", "add", "origin", origin);
  const commit = (message) => {
    fs.writeFileSync(path.join(work, "file.txt"), message + "\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", message);
    return git(work, "rev-parse", "HEAD");
  };
  const first = commit("first");
  const second = commit("second");
  git(work, "push", "-q", "origin", "main");
  if (drill === "first") git(work, "push", "-q", "origin", first + ":refs/tags/v1-drill");
  const checkout = folder("checkout");
  git(checkout, "clone", "-q", origin, ".");
  return { origin, checkout, first, second };
}

function runDrill(cwd) {
  const summary = path.join(folder("out"), "summary.md");
  const r = spawnSync(process.execPath, [scriptFile], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_STEP_SUMMARY: summary, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr, summary: fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "" };
}

test("the script was found in the workflow, whole", () => {
  assert.ok(SCRIPT.length > 2000, "long enough to be the step and not a fragment of it");
  assert.match(SCRIPT, /^const fs = require\("fs"\);/);
  assert.match(SCRIPT, /^try \{\n {2}main\(\);/m);
});

test("with no tag rule, the drill fails red, says the rule is missing, and puts v1-drill back", () => {
  const repo = repository({ drill: "first" });
  const run = runDrill(repo.checkout);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /^::error title=The tag rule did not hold::/m);
  assert.match(run.out, /Moving v1-drill went through\. The tag rule is missing/);
  assert.match(run.out, /Deleting v1-drill went through\. The tag rule is missing/);
  assert.match(run.out, /v1-drill was put back at [0-9a-f]{40}\./);
  assert.match(run.summary, /^### Fire drill failed/);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1-drill"), repo.first);
});

test("wherever v1-drill points, even main's newest commit, the drill reads it there, tries to move it, and puts it back there", () => {
  // A practice run of Move v1 can leave v1-drill at any commit on main.
  const repo = repository({ drill: null });
  git(repo.checkout, "push", "-q", "origin", repo.second + ":refs/tags/v1-drill");
  const run = runDrill(repo.checkout);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /Moving v1-drill went through\. The tag rule is missing/);
  assert.ok(run.out.includes("v1-drill was put back at " + repo.second + "."), run.out);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1-drill"), repo.second);
});

test("a push refused for another reason than a repository rule is not counted as the rule holding", () => {
  // A remote that refuses every push to a tag, in words of its own and not
  // GitHub's: the drill cannot tell that from a network fault, so it fails.
  const repo = repository({ drill: "first" });
  const hook = path.join(repo.origin, "hooks", "pre-receive");
  fs.writeFileSync(hook, '#!/bin/sh\necho "this remote takes no tag pushes" >&2\nexit 1\n');
  fs.chmodSync(hook, 0o755);
  const run = runDrill(repo.checkout);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /Moving v1-drill failed, but not with GitHub's word for a repository rule, so the drill cannot say the rule refused it: .*this remote takes no tag pushes/);
  assert.match(run.out, /Deleting v1-drill failed, but not with GitHub's word for a repository rule/);
  assert.doesNotMatch(run.out, /The tag rule held/);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1-drill"), repo.first);
});

test("with no v1-drill, the drill fails and says to create it, and creates nothing itself", () => {
  const repo = repository({ drill: null });
  const run = runDrill(repo.checkout);
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /v1-drill does not exist/);
  const tags = spawnSync("git", ["ls-remote", "--tags", repo.origin], { encoding: "utf8" });
  assert.equal(tags.stdout.trim(), "");
});

test("starts by hand and once a week, and on nothing else", () => {
  const on = CODE.slice(CODE.indexOf("\non:\n"), CODE.indexOf("\npermissions:"));
  assert.deepEqual(on.match(/^ {2}\w+:/gm), ["  workflow_dispatch:", "  schedule:"]);
  assert.equal(on.match(/- cron: /g).length, 1);
  assert.match(on, /- cron: "\d+ \d+ \* \* \d"/);
  assert.doesNotMatch(WORKFLOW, /pull_request|repository_dispatch|workflow_run|workflow_call|\bpush:/);
});

test("grants nothing at the top, and the one job leave to write contents, with this run's own token", () => {
  assert.match(CODE, /^permissions: \{\}$/m);
  assert.deepEqual(CODE.match(/^ {6}[\w-]+: (read|write)$/gm), ["      contents: write"]);
  assert.doesNotMatch(CODE, /secrets\.|vars\.|environment:/);
  assert.deepEqual(CODE.match(/\buses: \S+/g), ["uses: actions/checkout@v7"]);
});

test("touches v1-drill and no other ref, and never names the release tag itself", () => {
  assert.doesNotMatch(WORKFLOW, /\bv1\b(?!-drill)/, "every v1 in the file is v1-drill");
  assert.deepEqual([...new Set(SCRIPT.match(/refs\/[\w/-]+/g))], ["refs/tags/v1-drill"]);
  // Every push names REF, the practice tag.
  const pushes = SCRIPT.match(/git\("push"[^)]*\)/g);
  assert.equal(pushes.length, 4);
  for (const push of pushes) assert.match(push, /\+ REF\)$/, push);
});

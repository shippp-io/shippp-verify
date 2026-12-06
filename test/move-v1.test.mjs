// The button that moves v1, held to what it may do.
//
// move-v1.yml runs two scripts: .github/move-v1/check.mjs, which decides
// whether a commit may become v1, and .github/move-v1/move.mjs, which moves it
// once the owner has approved. Here:
//
//   - the check's git rules, on real repositories made with git in a folder
//     of their own, and run as its own process the way the workflow runs it;
//   - its rule on the tests having passed, as a function over the answer
//     GitHub's API gives (the shape of a run as GitHub documents it);
//   - the app's signed token, made with a real RSA key pair made here, and
//     its signature checked with the public key;
//   - the workflow itself, read as text, because the file is what GitHub runs.
//
// What this cannot show: that GitHub answers the API calls as written here,
// that the move-v1 environment waits for the owner, and that the tag rule
// refuses every other mover. Only a run on GitHub shows those.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { COMMIT, MAIN_REF, ciRefusal, gitRefusal, jobRefusal, refRefusal, tagCommit } from "../.github/move-v1/check.mjs";
import { REF, appJwt, v1From } from "../.github/move-v1/move.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const read = (name) => fs.readFileSync(path.join(ROOT, name), "utf8").replace(/\r\n/g, "\n");
const WORKFLOW = read(".github/workflows/move-v1.yml");
const CHECK_SCRIPT = read(".github/move-v1/check.mjs");
const MOVE_SCRIPT = read(".github/move-v1/move.mjs");

/** The file without its comments: they say in words what the jobs must not do. */
const CODE = WORKFLOW.split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");

/** One job's lines: from its name to the next job's, or the end. */
function job(name) {
  const start = CODE.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `the ${name} job is in the workflow`);
  const rest = CODE.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

// ── real repositories ──────────────────────────────────────────────────────

let root;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shippp-move-v1-"));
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

/**
 * A clone, as a run's checkout is one: its origin holds main with two
 * commits and a tag v1 at the first; the clone also has a commit on a branch
 * of its own that main never took.
 */
function repository() {
  const origin = folder("origin");
  git(origin, "init", "-q", "--bare", "-b", "main", ".");
  const dir = folder("clone");
  git(dir, "init", "-q", "-b", "main", ".");
  git(dir, "remote", "add", "origin", origin);
  const commit = (message) => {
    fs.writeFileSync(path.join(dir, "file.txt"), message + "\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", message);
    return git(dir, "rev-parse", "HEAD");
  };
  const first = commit("first");
  git(dir, "tag", "v1", first);
  const second = commit("second");
  git(dir, "push", "-q", "origin", "main", "v1");
  git(dir, "checkout", "-q", "-b", "side");
  const side = commit("on a branch main never took");
  git(dir, "checkout", "-q", "main");
  git(dir, "fetch", "-q", "origin");
  return { dir, origin, first, second, side };
}

// ── the check's rule on where the run was started ──────────────────────────

test("a run started from main passes the ref rule", () => {
  assert.equal(MAIN_REF, "refs/heads/main");
  assert.equal(refRefusal("refs/heads/main"), null);
});

test("a run started from another branch, a tag, or no ref at all is refused, saying to start it from main", () => {
  for (const ref of [
    "refs/heads/feature",
    "refs/heads/main-x",
    "refs/heads/mainx",
    "refs/heads/feature/main",
    "refs/heads/main/x",
    "refs/tags/v1",
    "refs/tags/main",
    "refs/pull/1/merge",
    "refs/heads/Main",
    "refs/heads/main ",
    "refs/heads/main\n",
    "main",
    "heads/main",
    "",
    undefined,
    null,
  ]) {
    const said = refRefusal(ref);
    assert.equal(typeof said, "string", String(ref));
    assert.match(said, /not main\. Start Move v1 from main: leave Use workflow from on main\.$/, String(ref));
    assert.doesNotMatch(said, /\n/, "one line, whatever the ref held");
  }
  assert.match(refRefusal("refs/heads/feature"), /started from `refs\/heads\/feature`/);
  assert.match(refRefusal(""), /started from no ref/);
});

// ── the check's git rules ──────────────────────────────────────────────────

test("a commit on main passes the git part of the check, the newest and an older one", () => {
  const repo = repository();
  assert.equal(gitRefusal(repo.dir, repo.second, "origin/main"), null);
  assert.equal(gitRefusal(repo.dir, repo.first, "origin/main"), null);
  assert.equal(tagCommit(repo.dir, "v1"), repo.first);
});

test("a commit that is in the repository but not on main is refused, saying it must be merged first", () => {
  const repo = repository();
  const said = gitRefusal(repo.dir, repo.side, "origin/main");
  assert.match(said, /is not on main/);
  assert.match(said, /merge it through a pull request first/);
});

test("a commit that is not in the repository is refused", () => {
  const repo = repository();
  const missing = crypto.randomBytes(20).toString("hex");
  assert.match(gitRefusal(repo.dir, missing, "origin/main"), /is not in this repository/);
});

test("anything but 40 lowercase hexadecimal characters is refused before git is asked", () => {
  const repo = repository();
  for (const value of [
    "",
    repo.second.slice(0, 7),
    repo.second.slice(0, 39),
    repo.second + "0",
    repo.second.toUpperCase(),
    "g".repeat(40),
    "main",
    "refs/heads/main",
    repo.second + " ",
    "--all",
    undefined,
  ]) {
    const said = gitRefusal(repo.dir, value, "origin/main");
    assert.match(said ?? "", /must be written in full, as 40 lowercase hexadecimal characters/, String(value));
  }
  assert.match(repo.second, COMMIT);
});

/** The check as the workflow runs it: its own process, in the checkout. */
function runCheck(cwd, commit, ref = MAIN_REF) {
  const out = path.join(folder("out"), "output.txt");
  const summary = path.join(folder("out"), "summary.md");
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    RUN_REF: ref,
    COMMIT: commit,
    GITHUB_OUTPUT: out,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_REPOSITORY: "acme/shippp-verify",
    // A port nothing listens on: a refusal here comes before GitHub is asked.
    GITHUB_API_URL: "http://127.0.0.1:9",
    GITHUB_TOKEN: "run-token",
  };
  const r = spawnSync(process.execPath, [path.join(ROOT, ".github/move-v1/check.mjs")], { cwd, env, encoding: "utf8" });
  const readIf = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
  return { code: r.status, out: r.stdout + r.stderr, said: readIf(out), summary: readIf(summary) };
}

test("run as the workflow runs it, the check refuses with one error line, hands on no commit, and asks GitHub nothing", () => {
  const repo = repository();
  for (const [commit, words] of [
    [repo.side, /is not on main/],
    ["abc123", /40 lowercase hexadecimal characters/],
    [crypto.randomBytes(20).toString("hex"), /is not in this repository/],
  ]) {
    const run = runCheck(repo.dir, commit);
    assert.equal(run.code, 1, run.out);
    assert.match(run.out, /^::error title=v1 was not moved::/m);
    assert.match(run.out, words);
    assert.equal(run.out.trim().split("\n").length, 1, "one line");
    assert.equal(run.said, "", "no commit is handed on");
    assert.match(run.summary, /^### v1 was not moved/);
    assert.doesNotMatch(run.out, /GitHub answered|stopped before/, "refused by git, before any request");
  }
});

test("run from another branch or a tag, the check refuses first, before git, even for a commit on main", () => {
  const repo = repository();
  for (const [ref, commit] of [
    ["refs/heads/side", repo.second],
    ["refs/heads/main-x", repo.second],
    ["refs/tags/v1", repo.second],
    ["", repo.second],
    // A commit git would refuse too: the ref is still what is said.
    ["refs/heads/side", "abc123"],
    ["refs/heads/side", repo.side],
  ]) {
    const run = runCheck(repo.dir, commit, ref);
    assert.equal(run.code, 1, run.out);
    assert.match(run.out, /^::error title=v1 was not moved::This run was started from .*, not main\. Start Move v1 from main: leave Use workflow from on main\.$/m);
    assert.equal(run.out.trim().split("\n").length, 1, "one line");
    assert.doesNotMatch(run.out, /hexadecimal|not on main|not in this repository|GitHub answered|stopped before/, "the ref is refused before anything else");
    assert.equal(run.said, "", "no commit is handed on");
    assert.match(run.summary, /^### v1 was not moved\n\nThis run was started from /);
  }
});

test("a commit on main gets past git to the question about its tests, which it cannot answer without GitHub", () => {
  const repo = repository();
  const run = runCheck(repo.dir, repo.second);
  // GitHub is a port nothing listens on here: the check must fail, not pass.
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /^::error title=v1 was not moved::The check stopped before it had an answer/m);
  assert.equal(run.said, "");
});

// ── the check's rule on the tests ──────────────────────────────────────────

const SHA = "a".repeat(40);
/** A run as GitHub's "list workflow runs for a workflow" answer describes one. */
const run = (over = {}) => ({
  id: 101,
  name: "self-test",
  head_sha: SHA,
  head_branch: "main",
  event: "push",
  status: "completed",
  conclusion: "success",
  path: ".github/workflows/self-test.yml",
  html_url: "https://github.com/acme/shippp-verify/actions/runs/101",
  created_at: "2026-12-01T10:00:00Z",
  ...over,
});
const runs = (...list) => ({ total_count: list.length, workflow_runs: list });

test("a passing run for a push to main, for exactly this commit, is accepted", () => {
  const { run: found, refusal } = ciRefusal(runs(run()), SHA);
  assert.equal(refusal, undefined);
  assert.equal(found.id, 101);
});

for (const [what, over, words] of [
  ["a failed run", { conclusion: "failure" }, /ended failure, not success/],
  ["a cancelled run", { conclusion: "cancelled" }, /ended cancelled, not success/],
  ["a run still in progress", { status: "in_progress", conclusion: null }, /has not finished \(in_progress\)/],
  ["a queued run", { status: "queued", conclusion: null }, /has not finished \(queued\)/],
  ["a skipped run", { conclusion: "skipped" }, /ended skipped/],
]) {
  test(`${what} is refused`, () => {
    const { run: found, refusal } = ciRefusal(runs(run(over)), SHA);
    assert.equal(found, undefined);
    assert.match(refusal, words);
  });
}

test("a pull request's run is refused, even one that passed", () => {
  const { run: found, refusal } = ciRefusal(runs(run({ event: "pull_request", head_branch: "feature" })), SHA);
  assert.equal(found, undefined);
  assert.match(refusal, /No self-test run for a push to main/);
  assert.match(refusal, /only runs of other kinds, such as a pull request's/);
});

test("a push to another branch is refused", () => {
  const { refusal } = ciRefusal(runs(run({ head_branch: "feature" })), SHA);
  assert.match(refusal, /No self-test run for a push to main/);
});

test("a passing run for another commit is refused", () => {
  const { run: found, refusal } = ciRefusal(runs(run({ head_sha: "b".repeat(40) })), SHA);
  assert.equal(found, undefined);
  assert.match(refusal, /No self-test run for a push to main has run on commit a{40}\. /);
});

test("no run at all is refused, and so is an answer that is not GitHub's shape", () => {
  assert.match(ciRefusal(runs(), SHA).refusal, /No self-test run for a push to main/);
  for (const answer of [null, {}, { workflow_runs: "none" }, { message: "Not Found" }]) {
    assert.match(ciRefusal(answer, SHA).refusal, /could not be read/);
  }
});

test("the newest run for the commit decides: a newer failure is not hidden by an older pass", () => {
  const older = run({ id: 1, created_at: "2026-12-01T10:00:00Z" });
  const newer = run({ id: 2, created_at: "2026-12-01T11:00:00Z", conclusion: "failure" });
  assert.match(ciRefusal(runs(older, newer), SHA).refusal, /ended failure/);
  assert.match(ciRefusal(runs(newer, older), SHA).refusal, /ended failure/);
  const passedAgain = run({ id: 3, created_at: "2026-12-01T12:00:00Z" });
  assert.equal(ciRefusal(runs(older, newer, passedAgain), SHA).run.id, 3);
});

test("the run's job `test` must itself have passed", () => {
  const job = (over = {}) => ({ id: 9, name: "test", status: "completed", conclusion: "success", ...over });
  assert.equal(jobRefusal({ total_count: 1, jobs: [job()] }), null);
  assert.match(jobRefusal({ jobs: [job({ conclusion: "failure" })] }), /did not pass/);
  assert.match(jobRefusal({ jobs: [job({ status: "in_progress", conclusion: null })] }), /did not pass/);
  assert.match(jobRefusal({ jobs: [job({ name: "lint" })] }), /no job called test/);
  assert.match(jobRefusal({ jobs: [] }), /no job called test/);
  assert.match(jobRefusal(null), /could not be read/);
});

// ── the app's signed token ─────────────────────────────────────────────────

/**
 * The body of a PEM key made here: its base64 lines, without the two lines
 * around them. What a key printed by mistake would show, line by line.
 */
function keyBody(pem) {
  const lines = pem.trim().split("\n");
  const body = lines.slice(1, -1);
  assert.ok(body.length >= 20, "a 2048-bit key has a body of many lines");
  for (const line of body) assert.match(line, /^[A-Za-z0-9+/]+={0,2}$/, "base64");
  return body;
}

/** That no line of the key's body is in anything a run printed or wrote. */
function holdsNoKeyLine(pem, ...printed) {
  const all = printed.join("\n");
  for (const line of keyBody(pem)) assert.equal(all.includes(line), false, "a line of the key's body was printed");
}

test("the app's token is an RS256 JSON Web Token: its header, claims and lifetime, and a signature the app's public key verifies", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  // GitHub hands an app's key out as PKCS#1 PEM.
  const pem = privateKey.export({ type: "pkcs1", format: "pem" });
  // It is one: its body, read as DER, is a PKCS#1 key, and the same key.
  const der = Buffer.from(keyBody(pem).join(""), "base64");
  const asPkcs1 = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs1" });
  assert.equal(asPkcs1.asymmetricKeyType, "rsa");
  assert.deepEqual(asPkcs1.export({ type: "pkcs1", format: "der" }), privateKey.export({ type: "pkcs1", format: "der" }));
  const now = 1_800_000_000;
  const jwt = appJwt("123456", pem, now);

  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  for (const part of parts) assert.match(part, /^[A-Za-z0-9_-]+$/, "base64url, no padding");
  const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  assert.deepEqual(decode(parts[0]), { alg: "RS256", typ: "JWT" });
  const claims = decode(parts[1]);
  assert.deepEqual(claims, { iat: now - 60, exp: now + 540, iss: "123456" });
  assert.ok(claims.exp - claims.iat <= 600, "GitHub takes ten minutes at most");
  assert.ok(claims.exp > now && claims.iat < now);

  const signature = Buffer.from(parts[2], "base64url");
  assert.equal(crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), publicKey, signature), true);
  // Not by another key, and not over other claims.
  const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
  assert.equal(crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), other, signature), false);
  const forged = Buffer.from(JSON.stringify({ ...claims, iss: "999" })).toString("base64url");
  assert.equal(crypto.verify("RSA-SHA256", Buffer.from(parts[0] + "." + forged), publicKey, signature), false);
});

test("the app's token is also made from a PKCS#8 key, and the time defaults to now", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const from = Math.floor(Date.now() / 1000);
  const jwt = appJwt(42, privateKey.export({ type: "pkcs8", format: "pem" }));
  const to = Math.floor(Date.now() / 1000);
  const [h, c, s] = jwt.split(".");
  const claims = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
  assert.equal(claims.iss, "42");
  assert.ok(claims.iat >= from - 60 && claims.iat <= to - 60);
  assert.equal(claims.exp - claims.iat, 600);
  assert.equal(crypto.verify("RSA-SHA256", Buffer.from(h + "." + c), publicKey, Buffer.from(s, "base64url")), true);
});

test("where v1 points is read from git ls-remote, through a tag object to its commit", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  assert.equal(v1From(`${a}\trefs/tags/v1\n`), a);
  assert.equal(v1From(`${a}\trefs/tags/v1\n${b}\trefs/tags/v1^{}\n`), b);
  assert.equal(v1From(`${a}\trefs/tags/v1-drill\n`), null);
  assert.equal(v1From(""), null);
});

test("v1 is read back from a real remote as git ls-remote prints it", () => {
  const repo = repository();
  const r = spawnSync("git", ["ls-remote", repo.origin, REF, REF + "^{}"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(v1From(r.stdout), repo.first);
});

/** The move as the workflow runs it, without GitHub: it must stop before reaching for it. */
function runMove(cwd, env) {
  const summary = path.join(folder("out"), "summary.md");
  const r = spawnSync(process.execPath, [path.join(ROOT, ".github/move-v1/move.mjs")], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: "acme/shippp-verify", GITHUB_API_URL: "http://127.0.0.1:9", ...env },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr, summary: fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "" };
}

test("the move refuses a commit that is not on main, before it makes any token, and v1 stays where it was", () => {
  const repo = repository();
  const pem = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
  const run = runMove(repo.dir, { COMMIT: repo.side, V1_MOVER_APP_ID: "123", V1_MOVER_PRIVATE_KEY: pem });
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /^::error title=v1 was not moved::Commit [0-9a-f]{40} is not on main/m);
  assert.doesNotMatch(run.out, /add-mask/, "no token was made");
  holdsNoKeyLine(pem, run.out, run.summary);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1"), repo.first);
});

test("the move says which setting is missing, and never prints the key", () => {
  const repo = repository();
  const noId = runMove(repo.dir, { COMMIT: repo.second, V1_MOVER_APP_ID: "", V1_MOVER_PRIVATE_KEY: "x" });
  assert.equal(noId.code, 1);
  assert.match(noId.out, /no variable V1_MOVER_APP_ID/);
  const noKey = runMove(repo.dir, { COMMIT: repo.second, V1_MOVER_APP_ID: "123", V1_MOVER_PRIVATE_KEY: "" });
  assert.equal(noKey.code, 1);
  assert.match(noKey.out, /no secret V1_MOVER_PRIVATE_KEY/);
  const pem = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
  const unreachable = runMove(repo.dir, { COMMIT: repo.second, V1_MOVER_APP_ID: "123", V1_MOVER_PRIVATE_KEY: pem });
  assert.equal(unreachable.code, 1);
  assert.doesNotMatch(unreachable.out, /PRIVATE KEY/);
  // It got as far as making the app's token, so the key was read, and still
  // no line of it is in what the run printed or wrote on its page.
  assert.match(unreachable.out, /^::add-mask::/m, "the token was made before GitHub was asked");
  holdsNoKeyLine(pem, unreachable.out, unreachable.summary);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1"), repo.first);
});

// ── the workflow ───────────────────────────────────────────────────────────

const CHECK = job("check");
const MOVE = job("move");

test("read the real file, and found its two jobs whole", () => {
  const jobs = CODE.slice(CODE.indexOf("\njobs:\n"));
  assert.deepEqual(jobs.match(/^ {2}[a-z][\w-]*:$/gm), ["  check:", "  move:"]);
  assert.match(CHECK, /node \.github\/move-v1\/check\.mjs/);
  assert.match(MOVE, /node \.github\/move-v1\/move\.mjs/);
});

test("starts only by hand, from Run workflow, with one input: the commit, required, as text", () => {
  const on = CODE.slice(CODE.indexOf("\non:\n"), CODE.indexOf("\npermissions:"));
  assert.deepEqual(on.match(/^ {2}\w+:/gm), ["  workflow_dispatch:"]);
  assert.equal(
    on,
    "\non:\n" +
      "  workflow_dispatch:\n" +
      "    inputs:\n" +
      "      commit:\n" +
      "        description: The full 40-character commit on main to move v1 to\n" +
      "        required: true\n" +
      "        type: string\n",
  );
  assert.deepEqual(on.match(/^ {6}[\w-]+:$/gm), ["      commit:"], "one input");
  // Nothing else starts it: not a request to the API, a push, a timer or a pull request.
  assert.doesNotMatch(WORKFLOW, /repository_dispatch|client_payload|pull_request|schedule|workflow_run|workflow_call|\bpush:/);
});

test("the run is named after the commit, so it heads the page the owner approves on", () => {
  assert.match(CODE, /^run-name: Move v1 to \$\{\{ inputs\.commit \}\}$/m);
});

/** Every `run:` of the workflow, a one-line one or a block, as GitHub hands it to the shell. */
function runBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(?:- )?run:\s?(.*)$/);
    if (!m) continue;
    const indent = m[1].length;
    const block = [m[2]];
    if (/^[|>]/.test(m[2])) {
      for (let j = i + 1; j < lines.length && (lines[j].trim() === "" || lines[j].search(/\S/) > indent); j++) block.push(lines[j]);
    }
    blocks.push(block.join("\n"));
  }
  return blocks;
}

test("the commit and the ref reach the scripts only through env, never written into a run: line", () => {
  const blocks = runBlocks(WORKFLOW);
  assert.equal(blocks.length, 2, "the check's step and the move's step");
  for (const block of blocks) {
    assert.doesNotMatch(block, /\$\{\{\s*inputs\./, block);
    assert.doesNotMatch(block, /\$\{\{\s*github\.ref/, block);
    assert.doesNotMatch(block, /\$\{\{/, block);
  }
  // The reader of blocks finds a block's lines too, so a block that held one would fail above.
  assert.deepEqual(runBlocks("    steps:\n      - run: |\n          echo ${{ inputs.commit }}\n      - name: x\n"), ["|\n          echo ${{ inputs.commit }}"]);
  // Where they do appear: the check's step's env, and the run's name.
  assert.match(CHECK, /^ {8}env:\n {10}RUN_REF: \$\{\{ github\.ref \}\}\n {10}COMMIT: \$\{\{ inputs\.commit \}\}\n/m);
  assert.equal(CODE.match(/\$\{\{\s*inputs\./g).length, 2, "run-name and the check's env");
  assert.equal(CODE.match(/\$\{\{\s*github\.ref/g).length, 1, "the check's env");
});

test("the check refuses first unless the run is from main, and the move runs only for a run from main", () => {
  assert.match(CHECK_SCRIPT, /\nasync function main\(\) \{\n(?:\s*\/\/[^\n]*\n)*\s*const refusedRef = refRefusal\(process\.env\.RUN_REF\);\n\s*if \(refusedRef\) throw new Refused\(refusedRef\);\n/);
  assert.match(MOVE, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  assert.doesNotMatch(CHECK, /^ {4}if:/m, "the check always runs, so a run from elsewhere is told why");
});

test("grants nothing at the top, and each job only what it needs", () => {
  assert.match(CODE, /^permissions: \{\}$/m);
  assert.deepEqual(CHECK.match(/^ {6}[\w-]+: (read|write)$/gm), ["      contents: read", "      actions: read"]);
  assert.deepEqual(MOVE.match(/^ {6}[\w-]+: (read|write)$/gm), ["      contents: read"]);
  assert.doesNotMatch(CODE, /: write$/m, "the run's own token writes nothing");
});

test("one move at a time, and a move under way is never cancelled", () => {
  assert.match(CODE, /^concurrency:\n {2}group: move-v1\n {2}cancel-in-progress: false$/m);
});

test("only the move job has an environment, and it is move-v1; it waits for the check", () => {
  assert.equal(CODE.match(/environment:/g).length, 1);
  assert.match(MOVE, /^ {4}environment: move-v1$/m);
  assert.doesNotMatch(CHECK, /environment/);
  assert.match(MOVE, /^ {4}needs: check$/m);
  assert.doesNotMatch(CHECK, /needs:/);
});

test("the app's id and key reach the move job's one step, and nothing else does", () => {
  assert.deepEqual([...new Set(CODE.match(/secrets\.\w+/g))], ["secrets.V1_MOVER_PRIVATE_KEY"]);
  assert.deepEqual([...new Set(CODE.match(/vars\.\w+/g))], ["vars.V1_MOVER_APP_ID"]);
  assert.doesNotMatch(CHECK, /secrets\.|vars\./);
  assert.equal(CODE.match(/secrets\./g).length, 1);
  assert.doesNotMatch(CODE, /secrets: inherit|toJSON\(\s*secrets/);
  // The run's token is handed to the check, to read runs, and not to the move.
  assert.match(CHECK, /^ {10}GITHUB_TOKEN: \$\{\{ github\.token \}\}$/m);
  assert.doesNotMatch(MOVE, /github\.token|GITHUB_TOKEN/);
});

test("the commit reaches each script as a value, never as text of a command", () => {
  assert.match(CHECK, /^ {10}COMMIT: \$\{\{ inputs\.commit \}\}$/m);
  // The move takes the commit the check handed on, not the input.
  assert.match(MOVE, /^ {10}COMMIT: \$\{\{ needs\.check\.outputs\.commit \}\}$/m);
  assert.doesNotMatch(MOVE, /inputs\./);
  assert.match(CHECK, /^ {6}commit: \$\{\{ steps\.check\.outputs\.commit \}\}$/m);
  for (const line of CODE.split("\n").filter((l) => /^\s+run: /.test(l))) assert.doesNotMatch(line, /\$\{\{/, line);
});

test("no action but the checkout, which keeps no credentials behind", () => {
  assert.deepEqual(CODE.match(/\buses: \S+/g), ["uses: actions/checkout@v7", "uses: actions/checkout@v7"]);
  assert.equal(CODE.match(/persist-credentials: false/g).length, 2);
  assert.equal(CODE.match(/fetch-depth: 0/g).length, 2);
});

test("the move pushes one ref, refs/tags/v1, and the scripts use nothing but Node's own modules", () => {
  assert.equal(REF, "refs/tags/v1");
  const pushes = MOVE_SCRIPT.match(/\["push"[^\]]*\]/g);
  assert.deepEqual(pushes, ['["push", "--force", "--porcelain", app.remote, commit + ":" + REF]']);
  assert.doesNotMatch(MOVE_SCRIPT, /refs\/heads|refs\/tags\/(?!v1(?![\w-]))|--tags|--all|--mirror|--delete/);
  assert.doesNotMatch(CHECK_SCRIPT, /\["push"/, "the check moves nothing");
  for (const script of [CHECK_SCRIPT, MOVE_SCRIPT]) {
    for (const [, from] of script.matchAll(/^import .* from "([^"]+)";$/gm)) assert.match(from, /^node:|^\.\/check\.mjs$/, from);
    assert.doesNotMatch(script, /require\(/);
  }
});

test("the token is masked as soon as it exists, and is handed to git through the environment, not a command line", () => {
  const made = MOVE_SCRIPT.indexOf("const token = made.body");
  const masked = MOVE_SCRIPT.indexOf("if (token) mask(token);");
  assert.ok(made > 0 && masked > made, "masked on the line after it is read");
  const between = MOVE_SCRIPT.slice(made, masked);
  assert.doesNotMatch(between, /console\.|say\(/);
  assert.match(MOVE_SCRIPT, /GIT_CONFIG_VALUE_0: header/);
  assert.doesNotMatch(MOVE_SCRIPT, /x-access-token:" \+ token \+ "@/);
  // Asked for this repository alone, and to write its contents alone.
  assert.match(MOVE_SCRIPT, /body: \{ repositories: \[name\], permissions: \{ contents: "write" \} \}/);
});

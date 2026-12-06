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
// The same button moves the practice tag, v1-drill, when the owner picks it
// in `tag`: the same check, the same approval and the same app. Here, too:
// which tags it may move, held as a rule, in each script run as its own
// process, and in the workflow's text.
//
// What this cannot show: that GitHub answers the API calls as written here,
// that the move-v1 environment waits for the owner, and that the tag rule
// refuses every other mover and lets the app move both tags. Only a run on
// GitHub shows those.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { COMMIT, MAIN_REF, TAGS, checkSummary, ciRefusal, gitRefusal, jobRefusal, notMoved, refRefusal, tagCommit, tagRefusal } from "../.github/move-v1/check.mjs";
import { REFS, appJwt, moveSummary, refFor, tagFrom } from "../.github/move-v1/move.mjs";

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

// ── the rule on which tag may move ─────────────────────────────────────────

/** Spellings that are not exactly v1 or v1-drill, each of which must be refused. */
const NOT_A_TAG = [
  "",
  "V1",
  "v1 ",
  " v1",
  "v1\n",
  "v2",
  "v1.0",
  "v1-drill ",
  "V1-DRILL",
  "v1-drill/x",
  "v1/x",
  "refs/tags/v1",
  "refs/tags/v1-drill",
  "tags/v1",
  "v1-drill2",
  "v1-dril",
  "main",
  "refs/heads/main",
  "--all",
  ":refs/tags/v1",
  "v1:refs/heads/main",
  "__proto__",
  "constructor",
  "toString",
  undefined,
  null,
  1,
  ["v1"],
];

test("the tag rule passes exactly v1 and v1-drill", () => {
  assert.deepEqual([...TAGS], ["v1", "v1-drill"]);
  assert.ok(Object.isFrozen(TAGS));
  assert.equal(tagRefusal("v1"), null);
  assert.equal(tagRefusal("v1-drill"), null);
  assert.equal(refFor("v1"), "refs/tags/v1");
  assert.equal(refFor("v1-drill"), "refs/tags/v1-drill");
});

test("the tag rule refuses every other spelling with one line saying to pick v1-drill or v1, and no ref is made for one", () => {
  for (const tag of NOT_A_TAG) {
    const said = tagRefusal(tag);
    assert.equal(typeof said, "string", JSON.stringify(tag));
    assert.match(said, /^The tag to move must be exactly v1-drill or v1, and it was .+\. Run Move v1 again and pick v1-drill or v1 in `tag`\.$/, JSON.stringify(tag));
    assert.doesNotMatch(said, /\n/, "one line, whatever the tag held");
    assert.equal(refFor(tag), null, JSON.stringify(tag));
    assert.equal(notMoved(tag), "No tag was moved", JSON.stringify(tag));
  }
  assert.match(tagRefusal(""), /and it was empty\./);
  assert.match(tagRefusal("V1"), /and it was `V1`\./);
  assert.match(tagRefusal("refs/tags/v1"), /and it was `refs\/tags\/v1`\./);
  assert.equal(notMoved("v1"), "v1 was not moved");
  assert.equal(notMoved("v1-drill"), "v1-drill was not moved");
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

/** The check as the workflow runs it: its own process, in the checkout. The tag is v1 unless a test picks another. */
function runCheck(cwd, commit, ref = MAIN_REF, tag = "v1") {
  const out = path.join(folder("out"), "output.txt");
  const summary = path.join(folder("out"), "summary.md");
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    RUN_REF: ref,
    COMMIT: commit,
    TAG: tag,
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

test("run with a tag that is not exactly v1 or v1-drill, the check refuses it after the ref and before git, and hands nothing on", () => {
  const repo = repository();
  for (const tag of ["", "V1", "v1 ", "v2", "refs/tags/v1", "v1-drill/x"]) {
    // A commit git would refuse as well: the tag is still what is said.
    for (const commit of [repo.second, repo.side, "abc123"]) {
      const run = runCheck(repo.dir, commit, MAIN_REF, tag);
      assert.equal(run.code, 1, run.out);
      assert.match(run.out, /^::error title=No tag was moved::The tag to move must be exactly v1-drill or v1, and it was .+\. Run Move v1 again and pick v1-drill or v1 in `tag`\.$/m, JSON.stringify(tag));
      assert.equal(run.out.trim().split("\n").length, 1, "one line");
      assert.doesNotMatch(run.out, /hexadecimal|not on main|not in this repository|GitHub answered|stopped before/, "the tag is refused before git or GitHub is asked");
      assert.equal(run.said, "", "nothing is handed on");
      assert.match(run.summary, /^### No tag was moved\n\nThe tag to move must be exactly/);
    }
  }
  // A run from another branch is still refused for that first, whatever the tag.
  const fromElsewhere = runCheck(repo.dir, repo.second, "refs/heads/side", "v2");
  assert.match(fromElsewhere.out, /^::error title=No tag was moved::This run was started from `refs\/heads\/side`, not main\./m);
  assert.doesNotMatch(fromElsewhere.out, /The tag to move/);
});

test("with v1-drill picked, the check runs the same rules and names v1-drill when it refuses", () => {
  const repo = repository();
  const notOnMain = runCheck(repo.dir, repo.side, MAIN_REF, "v1-drill");
  assert.equal(notOnMain.code, 1, notOnMain.out);
  assert.match(notOnMain.out, /^::error title=v1-drill was not moved::Commit [0-9a-f]{40} is not on main/m);
  assert.match(notOnMain.summary, /^### v1-drill was not moved\n/);
  assert.equal(notOnMain.said, "");
  const fromElsewhere = runCheck(repo.dir, repo.second, "refs/tags/v1-drill", "v1-drill");
  assert.match(fromElsewhere.out, /^::error title=v1-drill was not moved::This run was started from `refs\/tags\/v1-drill`, not main\./m);
  // On main, it gets as far as asking GitHub about the tests, as for v1, and cannot pass without it.
  const onMain = runCheck(repo.dir, repo.second, MAIN_REF, "v1-drill");
  assert.equal(onMain.code, 1, onMain.out);
  assert.match(onMain.out, /^::error title=v1-drill was not moved::The check stopped before it had an answer/m);
  assert.equal(onMain.said, "");
});

test("the check's page names the tag picked and where that tag points, not the other one", () => {
  const repo = repository();
  git(repo.dir, "tag", "v1-drill", repo.second);
  assert.equal(tagCommit(repo.dir, "v1"), repo.first);
  assert.equal(tagCommit(repo.dir, "v1-drill"), repo.second);
  const facts = { commit: repo.first, subject: "first", author: "Test", date: "2026-12-01T10:00:00Z", passedRun: "https://github.com/acme/shippp-verify/actions/runs/101" };

  const drill = checkSummary({ ...facts, tag: "v1-drill", now: tagCommit(repo.dir, "v1-drill") }).join("\n");
  assert.match(drill, /^### Move v1-drill to [0-9a-f]{40}$/m);
  assert.match(drill, /^\| Tag \| `v1-drill` \|$/m);
  assert.ok(drill.includes("| v1-drill now | `" + repo.second + "` |"));
  assert.ok(drill.includes("| v1-drill after | `" + repo.first + "` |"));
  assert.doesNotMatch(drill, /\| v1 (now|after)/);
  assert.doesNotMatch(drill, /every project that calls/);
  assert.match(drill, /moves v1-drill, the practice tag\. No project calls it/);

  const real = checkSummary({ ...facts, commit: repo.second, tag: "v1", now: tagCommit(repo.dir, "v1") }).join("\n");
  assert.match(real, /^### Move v1 to [0-9a-f]{40}$/m);
  assert.ok(real.includes("| v1 now | `" + repo.first + "` |"));
  assert.ok(real.includes("| v1 after | `" + repo.second + "` |"));
  assert.match(real, /every project that calls `@v1` runs this commit next/);

  const already = checkSummary({ ...facts, commit: repo.second, tag: "v1-drill", now: repo.second }).join("\n");
  assert.match(already, /v1-drill already points at this commit; approving changes nothing\./);
  const none = checkSummary({ ...facts, tag: "v1-drill", now: null }).join("\n");
  assert.match(none, /^\| v1-drill now \| no v1-drill yet \|$/m);
  // The script reads where the picked tag points, by that name.
  assert.match(CHECK_SCRIPT, /const now = tagCommit\(cwd, tag\);/);
  assert.doesNotMatch(CHECK_SCRIPT, /tagCommit\(cwd, "/);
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

test("where a tag points is read from git ls-remote, through a tag object to its commit, and only that tag", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const c = "c".repeat(40);
  assert.equal(tagFrom(`${a}\trefs/tags/v1\n`, REFS.v1), a);
  assert.equal(tagFrom(`${a}\trefs/tags/v1\n${b}\trefs/tags/v1^{}\n`, REFS.v1), b);
  assert.equal(tagFrom(`${a}\trefs/tags/v1-drill\n`, REFS.v1), null);
  assert.equal(tagFrom(`${a}\trefs/tags/v1-drill\n`, REFS["v1-drill"]), a);
  assert.equal(tagFrom(`${c}\trefs/tags/v1\n${a}\trefs/tags/v1-drill\n${b}\trefs/tags/v1-drill^{}\n`, REFS["v1-drill"]), b);
  assert.equal(tagFrom(`${a}\trefs/tags/v1\n`, REFS["v1-drill"]), null);
  assert.equal(tagFrom("", REFS.v1), null);
});

test("both tags are read back from a real remote as git ls-remote prints them", () => {
  const repo = repository();
  git(repo.dir, "push", "-q", "origin", repo.second + ":refs/tags/v1-drill");
  for (const [ref, at] of [
    [REFS.v1, repo.first],
    [REFS["v1-drill"], repo.second],
  ]) {
    const r = spawnSync("git", ["ls-remote", repo.origin, ref, ref + "^{}"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(tagFrom(r.stdout, ref), at, ref);
  }
});

/** The move as the workflow runs it, without GitHub: it must stop before reaching for it. The tag is v1 unless a test picks another. */
function runMove(cwd, env) {
  const summary = path.join(folder("out"), "summary.md");
  const r = spawnSync(process.execPath, [path.join(ROOT, ".github/move-v1/move.mjs")], {
    cwd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: "acme/shippp-verify", GITHUB_API_URL: "http://127.0.0.1:9", TAG: "v1", ...env },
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

test("the move refuses a tag that is not exactly v1 or v1-drill first, before any setting is read or any token made, and moves nothing", () => {
  const repo = repository();
  git(repo.dir, "push", "-q", "origin", repo.first + ":refs/tags/v1-drill");
  const pem = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
  for (const tag of ["", "V1", "v1 ", "v2", "refs/tags/v1", "v1-drill/x", "refs/heads/main", "__proto__"]) {
    // Everything else it needs is there, and the commit is on main: only the tag is wrong.
    const run = runMove(repo.dir, { TAG: tag, COMMIT: repo.second, V1_MOVER_APP_ID: "123", V1_MOVER_PRIVATE_KEY: pem });
    assert.equal(run.code, 1, run.out);
    assert.match(run.out, /^::error title=No tag was moved::The tag to move must be exactly v1-drill or v1, and it was .+\.( Run Move v1 again and pick v1-drill or v1 in `tag`\.)$/m, JSON.stringify(tag));
    assert.equal(run.out.trim().split("\n").length, 1, "one line");
    assert.doesNotMatch(run.out, /add-mask/, "no token was made");
    assert.doesNotMatch(run.out, /stopped before|GitHub answered|V1_MOVER/, "refused before the settings or GitHub");
    assert.match(run.summary, /^### No tag was moved\n/);
    holdsNoKeyLine(pem, run.out, run.summary);
  }
  // With no TAG at all, the same.
  const env = { COMMIT: repo.second, V1_MOVER_APP_ID: "123", V1_MOVER_PRIVATE_KEY: pem };
  const unset = spawnSync(process.execPath, [path.join(ROOT, ".github/move-v1/move.mjs")], {
    cwd: repo.dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_REPOSITORY: "acme/shippp-verify", GITHUB_API_URL: "http://127.0.0.1:9", ...env },
    encoding: "utf8",
  });
  assert.equal(unset.status, 1);
  assert.match(unset.stdout, /^::error title=No tag was moved::The tag to move must be exactly v1-drill or v1, and it was empty\./m);
  assert.doesNotMatch(unset.stdout + unset.stderr, /add-mask/);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1"), repo.first);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1-drill"), repo.first);
});

test("with v1-drill picked, the move runs the same steps: a commit off main is refused before a token, and a good one gets as far as the token", () => {
  const repo = repository();
  git(repo.dir, "push", "-q", "origin", repo.first + ":refs/tags/v1-drill");
  const pem = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
  const off = runMove(repo.dir, { TAG: "v1-drill", COMMIT: repo.side, V1_MOVER_APP_ID: "123", V1_MOVER_PRIVATE_KEY: pem });
  assert.equal(off.code, 1, off.out);
  assert.match(off.out, /^::error title=v1-drill was not moved::Commit [0-9a-f]{40} is not on main/m);
  assert.doesNotMatch(off.out, /add-mask/);
  const on = runMove(repo.dir, { TAG: "v1-drill", COMMIT: repo.second, V1_MOVER_APP_ID: "123", V1_MOVER_PRIVATE_KEY: pem });
  assert.equal(on.code, 1, on.out);
  assert.match(on.out, /^::add-mask::/m, "the app's token was made, as for v1");
  assert.match(on.out, /^::error title=v1-drill was not moved::/m);
  holdsNoKeyLine(pem, off.out, off.summary, on.out, on.summary);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1-drill"), repo.first);
  assert.equal(git(repo.origin, "rev-parse", "refs/tags/v1"), repo.first);
});

test("the move's page names the tag it moved, before and after", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  assert.deepEqual(moveSummary({ tag: "v1-drill", before: a, after: b }), ["### v1-drill moved", "", "| | |", "| --- | --- |", "| v1-drill before | `" + a + "` |", "| v1-drill after | `" + b + "` |"]);
  assert.deepEqual(moveSummary({ tag: "v1", before: null, after: b }).slice(4), ["| v1 before | no v1 |", "| v1 after | `" + b + "` |"]);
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

test("starts only by hand, from Run workflow, with two inputs: the commit, required, as text, and the tag, a choice of v1-drill or v1 that starts on v1-drill", () => {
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
      "        type: string\n" +
      "      tag:\n" +
      '        description: "The tag to move: v1-drill for a practice run, v1 for the real one"\n' +
      "        required: true\n" +
      "        type: choice\n" +
      "        default: v1-drill\n" +
      "        options:\n" +
      "          - v1-drill\n" +
      "          - v1\n",
  );
  assert.deepEqual(on.match(/^ {6}[\w-]+:$/gm), ["      commit:", "      tag:"], "two inputs");
  // The choice is the check's own list, and a slip picks the practice tag.
  assert.deepEqual(on.match(/^ {10}- (.+)$/gm).map((l) => l.trim().slice(2)), ["v1-drill", "v1"]);
  assert.deepEqual([...TAGS].sort(), ["v1", "v1-drill"]);
  assert.match(on, /^ {8}default: v1-drill$/m);
  // Nothing else starts it: not a request to the API, a push, a timer or a pull request.
  assert.doesNotMatch(WORKFLOW, /repository_dispatch|client_payload|pull_request|schedule|workflow_run|workflow_call|\bpush:/);
});

test("the run is named after the tag and the commit, so both head the page the owner approves on", () => {
  assert.match(CODE, /^run-name: Move \$\{\{ inputs\.tag \}\} to \$\{\{ inputs\.commit \}\}$/m);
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

test("the commit, the tag and the ref reach the scripts only through env, never written into a run: line", () => {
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
  assert.match(CHECK, /^ {8}env:\n {10}RUN_REF: \$\{\{ github\.ref \}\}\n {10}COMMIT: \$\{\{ inputs\.commit \}\}\n {10}TAG: \$\{\{ inputs\.tag \}\}\n/m);
  assert.equal(CODE.match(/\$\{\{\s*inputs\./g).length, 4, "run-name's two and the check's env's two");
  assert.equal(CODE.match(/\$\{\{\s*inputs\.tag/g).length, 2, "run-name and the check's env");
  assert.equal(CODE.match(/\$\{\{\s*github\.ref/g).length, 1, "the check's env");
});

test("the check refuses first unless the run is from main, and the move runs only for a run from main", () => {
  assert.match(CHECK_SCRIPT, /\nasync function main\(\) \{\n(?:\s*\/\/[^\n]*\n)*\s*const refusedRef = refRefusal\(process\.env\.RUN_REF\);\n\s*if \(refusedRef\) throw new Refused\(refusedRef\);\n/);
  // The tag's rule comes right after the ref's, before the commit is read.
  assert.match(
    CHECK_SCRIPT,
    /if \(refusedRef\) throw new Refused\(refusedRef\);\n\n(?:\s*\/\/[^\n]*\n)*\s*const tag = process\.env\.TAG \?\? "";\n\s*const refusedTag = tagRefusal\(tag\);\n\s*if \(refusedTag\) throw new Refused\(refusedTag\);\n\n\s*const commit = process\.env\.COMMIT/,
  );
  // The move checks the tag first of all, before any setting or token.
  assert.match(MOVE_SCRIPT, /\nasync function main\(\) \{\n(?:\s*\/\/[^\n]*\n)*\s*const tag = process\.env\.TAG \?\? "";\n\s*const ref = refFor\(tag\);\n/);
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

test("the commit and the tag reach each script as values, never as text of a command", () => {
  assert.match(CHECK, /^ {10}COMMIT: \$\{\{ inputs\.commit \}\}$/m);
  assert.match(CHECK, /^ {10}TAG: \$\{\{ inputs\.tag \}\}$/m);
  // The move takes the commit and the tag the check handed on, not the inputs.
  assert.match(MOVE, /^ {10}COMMIT: \$\{\{ needs\.check\.outputs\.commit \}\}$/m);
  assert.match(MOVE, /^ {10}TAG: \$\{\{ needs\.check\.outputs\.tag \}\}$/m);
  assert.doesNotMatch(MOVE, /inputs\./);
  assert.deepEqual(MOVE.match(/\$\{\{[^}]*\}\}/g), ["${{ needs.check.outputs.commit }}", "${{ needs.check.outputs.tag }}", "${{ vars.V1_MOVER_APP_ID }}", "${{ secrets.V1_MOVER_PRIVATE_KEY }}"]);
  assert.match(CHECK, /^ {4}outputs:\n {6}commit: \$\{\{ steps\.check\.outputs\.commit \}\}\n {6}tag: \$\{\{ steps\.check\.outputs\.tag \}\}\n {4}steps:/m);
  // The check writes both outputs, and the tag only once it passed the rule.
  assert.match(CHECK_SCRIPT, /"commit=" \+ commit \+ "\\n" \+ "tag=" \+ tag \+ "\\n"/);
  for (const line of CODE.split("\n").filter((l) => /^\s+run: /.test(l))) assert.doesNotMatch(line, /\$\{\{/, line);
});

test("no action but the checkout, which keeps no credentials behind", () => {
  assert.deepEqual(CODE.match(/\buses: \S+/g), ["uses: actions/checkout@v7", "uses: actions/checkout@v7"]);
  assert.equal(CODE.match(/persist-credentials: false/g).length, 2);
  assert.equal(CODE.match(/fetch-depth: 0/g).length, 2);
});

test("the move pushes one ref, refs/tags/v1 or refs/tags/v1-drill, and the scripts use nothing but Node's own modules", () => {
  assert.deepEqual({ ...REFS }, { v1: "refs/tags/v1", "v1-drill": "refs/tags/v1-drill" });
  assert.ok(Object.isFrozen(REFS));
  const pushes = MOVE_SCRIPT.match(/\["push"[^\]]*\]/g);
  assert.deepEqual(pushes, ['["push", "--force", "--porcelain", app.remote, commit + ":" + ref]']);
  // `ref` is set once, from refFor, and the run stops when that is null.
  assert.deepEqual(MOVE_SCRIPT.match(/\bconst ref = .*$/gm), ["const ref = refFor(tag);"]);
  assert.match(MOVE_SCRIPT, /const ref = refFor\(tag\);\n\s*if \(ref === null\) throw new Refused\(tagRefusal\(tag\)\);\n/);
  // Every ref the script names is one of the two tags.
  assert.deepEqual([...new Set(MOVE_SCRIPT.match(/refs\/[\w/.-]+/g))].sort(), ["refs/tags/v1", "refs/tags/v1-drill"]);
  assert.doesNotMatch(MOVE_SCRIPT, /refs\/heads|--tags|--all|--mirror|--delete/);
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

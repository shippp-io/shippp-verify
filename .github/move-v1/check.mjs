// The first job of move-v1.yml: whether a commit may become v1.
//
// It refuses, with one line saying what to do, unless the run was started
// from main, and then unless the commit is written as 40 lowercase
// hexadecimal characters, is in this repository, is on main, and this
// repository's own tests (self-test.yml, job `test`) passed on it, in a run
// for a push to main. Nothing here moves anything: it reads git and GitHub's
// account of the runs, and hands the commit on.
//
// Node's own modules only: nothing is installed for this job.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

/** The one form a commit is taken in: what git prints, in full. */
export const COMMIT = /^[0-9a-f]{40}$/;

/** The one ref a run may be started from: main, as GitHub names it. */
export const MAIN_REF = "refs/heads/main";

/**
 * Why a run started from this ref may not move v1, or null when it was
 * started from main. Any other branch, a tag, or nothing at all is refused:
 * a run from anywhere else runs that ref's copy of this workflow.
 */
export function refRefusal(ref) {
  if (ref === MAIN_REF) return null;
  const shown = typeof ref === "string" && ref !== "" ? "`" + ref.slice(0, 120).replace(/[^\x20-\x7e]/g, "?") + "`" : "no ref";
  return "This run was started from " + shown + ", not main. Start Move v1 from main: leave Use workflow from on main.";
}

/** The workflow whose run has to have passed, and the job in it. */
export const SELF_TEST = { file: "self-test.yml", job: "test", branch: "main", event: "push" };

/** One git command in `cwd`. Its status and what it printed. */
export function git(cwd, args, env) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: env ?? process.env });
  return { ok: !r.error && r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/**
 * Why git says no to this commit, or null when it is a commit of this
 * repository and on `main` (the ref given, `origin/main` in a run).
 */
export function gitRefusal(cwd, commit, main) {
  if (typeof commit !== "string" || !COMMIT.test(commit)) {
    return (
      "The commit to move v1 to must be written in full, as 40 lowercase hexadecimal characters, and it was " +
      (typeof commit === "string" && commit !== "" ? "`" + commit.slice(0, 80).replace(/[^\x20-\x7e]/g, "?") + "`" : "empty") +
      ". Run Move v1 again with the full commit in `commit`."
    );
  }
  if (!git(cwd, ["cat-file", "-e", commit + "^{commit}"]).ok) {
    return "Commit " + commit + " is not in this repository. Check that it was pushed here, then run Move v1 again.";
  }
  if (!git(cwd, ["rev-parse", "--verify", "--quiet", main + "^{commit}"]).ok) {
    return "This job could not find " + main + ", so it cannot say whether the commit is on it. Run it again.";
  }
  if (!git(cwd, ["merge-base", "--is-ancestor", commit, main]).ok) {
    return "Commit " + commit + " is not on main. v1 only ever points at a commit that was merged into main: merge it through a pull request first.";
  }
  return null;
}

const newestFirst = (a, b) =>
  String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) || (Number(b.id) || 0) - (Number(a.id) || 0);

/**
 * The self-test run that vouches for this commit, from GitHub's answer to
 * "the runs of self-test.yml" (`{ workflow_runs: [...] }`), or why there is
 * none. Only a run for exactly this commit, for a push to main, counts, and
 * the newest such run has to have finished and passed.
 */
export function ciRefusal(answer, commit) {
  const runs = answer && Array.isArray(answer.workflow_runs) ? answer.workflow_runs : null;
  if (runs === null) return { refusal: "GitHub's answer about the self-test runs could not be read. Run this again." };
  const forCommit = runs.filter((r) => r && r.head_sha === commit);
  const counted = forCommit
    .filter((r) => r.event === SELF_TEST.event && r.head_branch === SELF_TEST.branch)
    .sort(newestFirst);
  if (counted.length === 0) {
    const elsewhere = forCommit.length > 0;
    return {
      refusal:
        "No self-test run for a push to main has run on commit " +
        commit +
        (elsewhere ? " (it has only runs of other kinds, such as a pull request's)" : "") +
        ". v1 moves only to a commit whose push to main passed the tests: merge it, wait for that run to pass, then run Move v1 again.",
    };
  }
  const run = counted[0];
  if (run.status !== "completed") {
    return { refusal: "The self-test run on commit " + commit + " has not finished (" + String(run.status) + "). Wait for it to pass, then run Move v1 again." };
  }
  if (run.conclusion !== "success") {
    return {
      refusal:
        "The self-test run on commit " + commit + " ended " + String(run.conclusion) + ", not success. Fix what failed in a new commit, or run the tests again, then run Move v1 for a commit that passed.",
    };
  }
  return { run };
}

/** Whether the run's job `test` itself passed, from GitHub's answer to "the jobs of this run" (`{ jobs: [...] }`). */
export function jobRefusal(answer) {
  const jobs = answer && Array.isArray(answer.jobs) ? answer.jobs : null;
  if (jobs === null) return "GitHub's answer about the self-test run's jobs could not be read. Run this again.";
  const test = jobs.filter((j) => j && j.name === SELF_TEST.job);
  if (test.length === 0) return "The self-test run has no job called " + SELF_TEST.job + ". Run this again once it has.";
  if (!test.every((j) => j.status === "completed" && j.conclusion === "success")) {
    return "The self-test run's job " + SELF_TEST.job + " did not pass. Run Move v1 for a commit whose tests passed.";
  }
  return null;
}

/** GitHub's REST API, read with this run's own token. */
async function ask(path) {
  const res = await fetch(process.env.GITHUB_API_URL + path, {
    headers: {
      Authorization: "Bearer " + process.env.GITHUB_TOKEN,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Refused("GitHub answered " + res.status + " when asked about the self-test runs. Run this again.");
  return res.json();
}

class Refused extends Error {}

/** Where v1 points in this checkout, which fetched every tag. Null when there is no v1. */
export function tagCommit(cwd, tag) {
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", "refs/tags/" + tag + "^{commit}"]);
  return r.ok && COMMIT.test(r.out) ? r.out : null;
}

const cell = (text) => String(text).replace(/[\u0000-\u001f\u007f|]/g, " ").slice(0, 200);

async function main() {
  // First, before anything else is read: the branch the run was started from.
  const refusedRef = refRefusal(process.env.RUN_REF);
  if (refusedRef) throw new Refused(refusedRef);

  const commit = process.env.COMMIT ?? "";
  const cwd = process.cwd();

  const refusedByGit = gitRefusal(cwd, commit, "origin/main");
  if (refusedByGit) throw new Refused(refusedByGit);

  const repository = process.env.GITHUB_REPOSITORY;
  const runs = await ask(
    "/repos/" + repository + "/actions/workflows/" + SELF_TEST.file + "/runs?head_sha=" + commit + "&event=" + SELF_TEST.event + "&branch=" + SELF_TEST.branch + "&per_page=100",
  );
  const { run, refusal } = ciRefusal(runs, commit);
  if (refusal) throw new Refused(refusal);
  const jobs = await ask("/repos/" + repository + "/actions/runs/" + Number(run.id) + "/jobs?per_page=100");
  const refusedJob = jobRefusal(jobs);
  if (refusedJob) throw new Refused(refusedJob);

  const [subject, author, date] = git(cwd, ["log", "-1", "--format=%s%n%an%n%cI", commit]).out.split("\n");
  const now = tagCommit(cwd, "v1");
  const lines = [
    "### Move v1 to " + commit,
    "",
    "| | |",
    "| --- | --- |",
    "| Commit | `" + commit + "` |",
    "| Subject | " + cell(subject) + " |",
    "| Author | " + cell(author) + " |",
    "| Date | " + cell(date) + " |",
    "| Tests passed | " + cell(run.html_url) + " |",
    "| v1 now | " + (now ? "`" + now + "`" : "no v1 yet") + " |",
    "| v1 after | `" + commit + "` |",
    "",
    now === commit ? "v1 already points at this commit; approving changes nothing." : "Approving the `move` job moves v1, and every project that calls `@v1` runs this commit next.",
  ];
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, "commit=" + commit + "\n");
  console.log("Commit " + commit + " is on main and its tests passed: " + run.html_url);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    const why = err instanceof Refused ? err.message : "The check stopped before it had an answer. Run it again.";
    console.log("::error title=v1 was not moved::" + why);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### v1 was not moved\n\n" + why + "\n");
    process.exitCode = 1;
  });
}

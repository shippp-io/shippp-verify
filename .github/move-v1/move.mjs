// The second job of move-v1.yml, which runs only once the owner has approved
// it on the run's page: moves v1 to the commit the first job checked.
//
// The run's own token cannot move v1: the repository's tag rule lets one
// actor do that, the GitHub App this job signs in as. This script makes a
// token for that app that lasts an hour, can do one thing (write this
// repository's contents) and reaches one repository, and masks it before
// anything could print it. Then it checks once more that the commit is on
// main, pushes that commit to refs/tags/v1 and nothing else, and reads v1
// back from GitHub: the job passes only when v1 is that commit.
//
// Node's own modules only: nothing is installed for this job.
import crypto from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { COMMIT, git, gitRefusal } from "./check.mjs";

/** The only ref this script ever writes. */
export const REF = "refs/tags/v1";

const base64url = (data) => Buffer.from(data).toString("base64url");

/**
 * The app's own short proof of who it is: a JSON Web Token signed with its
 * private key (RS256). GitHub takes one that lasts at most ten minutes; this
 * one starts a minute early, for a runner's clock that is behind, and ends
 * nine minutes after `now`.
 */
export function appJwt(appId, privateKey, now = Math.floor(Date.now() / 1000)) {
  const header = { alg: "RS256", typ: "JWT" };
  const claims = { iat: now - 60, exp: now + 540, iss: String(appId) };
  const signed = base64url(JSON.stringify(header)) + "." + base64url(JSON.stringify(claims));
  const signature = crypto.sign("RSA-SHA256", Buffer.from(signed), crypto.createPrivateKey(privateKey));
  return signed + "." + signature.toString("base64url");
}

class Refused extends Error {}

/** Tells the runner to hide a value from every line it shows, before anything else can print it. */
const mask = (value) => console.log("::add-mask::" + value);

async function github(path, { method = "GET", bearer, body } = {}) {
  const res = await fetch(process.env.GITHUB_API_URL + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  // The answer is never printed: a token's answer holds the token.
  const parsed = await res.json().catch(() => ({}));
  return { status: res.status, body: parsed };
}

/** A token for the app, for this repository only, that can write its contents and nothing else. */
async function installationToken(appId, privateKey, repository) {
  const jwt = appJwt(appId, privateKey);
  mask(jwt);
  const found = await github("/repos/" + repository + "/installation", { bearer: jwt });
  if (found.status !== 200 || !Number.isInteger(found.body.id)) {
    throw new Refused(
      "GitHub answered " + found.status + " when asked for the v1 mover app's installation on this repository. Check that the app whose id is in V1_MOVER_APP_ID is installed on this repository and that V1_MOVER_PRIVATE_KEY is its key.",
    );
  }
  const name = repository.split("/")[1];
  const made = await github("/app/installations/" + found.body.id + "/access_tokens", {
    method: "POST",
    bearer: jwt,
    body: { repositories: [name], permissions: { contents: "write" } },
  });
  const token = made.body && typeof made.body.token === "string" ? made.body.token : "";
  if (token) mask(token);
  if (made.status !== 201 || !token) {
    throw new Refused("GitHub answered " + made.status + " when asked for the v1 mover app's token. Check that the app may write this repository's contents.");
  }
  const perms = made.body.permissions ?? {};
  if (perms.contents !== "write") throw new Refused("The v1 mover app's token cannot write this repository's contents. Give the app Contents: read and write.");
  return token;
}

/** Git, signed in as the app: the token goes in a header given through the environment, never on a command line. */
function asApp(token) {
  const header = "AUTHORIZATION: basic " + Buffer.from("x-access-token:" + token).toString("base64");
  mask(Buffer.from("x-access-token:" + token).toString("base64"));
  const server = (process.env.GITHUB_SERVER_URL || "https://github.com").replace(/\/$/, "");
  return {
    remote: server + "/" + process.env.GITHUB_REPOSITORY + ".git",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http." + server + "/.extraheader",
      GIT_CONFIG_VALUE_0: header,
    },
  };
}

/** Where v1 points on GitHub, from `git ls-remote`'s lines. A tag that names a tag object is read through to its commit. */
export function v1From(lsRemote) {
  let direct = null;
  let peeled = null;
  for (const line of String(lsRemote).split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!COMMIT.test(sha ?? "")) continue;
    if (ref === REF) direct = sha;
    if (ref === REF + "^{}") peeled = sha;
  }
  return peeled ?? direct;
}

function v1OnGitHub(cwd, app) {
  const r = git(cwd, ["ls-remote", app.remote, REF, REF + "^{}"], app.env);
  if (!r.ok) throw new Refused("git could not read v1 from GitHub. Run the job again.");
  return v1From(r.out);
}

async function main() {
  const commit = process.env.COMMIT ?? "";
  const cwd = process.cwd();
  const appId = (process.env.V1_MOVER_APP_ID ?? "").trim();
  const privateKey = process.env.V1_MOVER_PRIVATE_KEY ?? "";
  if (!/^\d+$/.test(appId)) throw new Refused("The move-v1 environment has no variable V1_MOVER_APP_ID holding the v1 mover app's id (a number). Add it, then run this again.");
  if (!privateKey.includes("PRIVATE KEY")) throw new Refused("The move-v1 environment has no secret V1_MOVER_PRIVATE_KEY holding the v1 mover app's private key. Add it, then run this again.");

  // Again, here: this job runs later than the one that checked, after an approval.
  const refusedByGit = gitRefusal(cwd, commit, "origin/main");
  if (refusedByGit) throw new Refused(refusedByGit);

  const token = await installationToken(appId, privateKey, process.env.GITHUB_REPOSITORY);
  const app = asApp(token);

  const before = v1OnGitHub(cwd, app);
  // One ref, by its full name. Forced, because v1 is a tag that moves.
  const pushed = git(cwd, ["push", "--force", "--porcelain", app.remote, commit + ":" + REF], app.env);
  if (!pushed.ok) {
    const said = (pushed.err + "\n" + pushed.out).split("\n").filter((l) => /^remote:|^!|error/.test(l)).slice(0, 6).join(" / ");
    throw new Refused("GitHub refused to move v1" + (said ? ": " + said : ".") + " v1 is where it was.");
  }
  const after = v1OnGitHub(cwd, app);
  if (after !== commit) throw new Refused("v1 was pushed, but GitHub now says it points at " + (after ?? "nothing") + ", not " + commit + ". Look at the tag before anything else is moved.");

  const lines = ["### v1 moved", "", "| | |", "| --- | --- |", "| Before | " + (before ? "`" + before + "`" : "no v1") + " |", "| After | `" + after + "` |"];
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  console.log("v1 moved from " + (before ?? "nothing") + " to " + after + ".");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    const why = err instanceof Refused ? err.message : "The move stopped before it was done. Check where v1 points, then run it again.";
    console.log("::error title=v1 was not moved::" + why);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### v1 was not moved\n\n" + why + "\n");
    process.exitCode = 1;
  });
}

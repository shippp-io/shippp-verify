# shippp-verify

Shippp's check of a pushed commit, as a workflow a project's CI calls.

A project holds a few lines that call `.github/workflows/verify.yml` here. What
runs is decided in this repository and cannot be changed from the project.

- **started** runs none of the project's code. It tells Shippp that the run
  has begun, with an identity token for the run, so that a founder's dashboard
  can say "Checking" until the result arrives. It decides nothing, nothing
  waits for it, and it cannot fail the run.
- **plan** runs none of the project's code. It asks Shippp, with the
  project's key, whether the project's plan is paid, and says `off` only
  when Shippp answers that the account has no active plan. While it is off,
  `verify` and `scan` do not run and `approved` passes, saying Shippp is off
  and that the commit was not checked. Every other answer, an outage
  included, is a commit checked as before, and it cannot fail the run.
- **verify** checks out the commit and runs every layer of the Shippp check on
  it. Before any layer, it asks whether Shippp's own files in the commit are
  what Shippp installs, and says one of two words: `intact` or `changed`. The
  project's code runs in this job and in no other, and it has no way to ask
  GitHub for an identity token.
- **scan** reads the commits that were pushed for live credentials. It runs
  none of the project's code and is given nothing but leave to read the
  repository. It says one of three words: `passed`, `credential_found` or
  `not_scanned`.
- **approved** runs none of the project's code. It asks GitHub for an identity
  token for the run and sends what `verify` found, and what `scan` came to, to
  Shippp with it. Shippp's answer is this job's result: the status
  `Shippp / approved`. It also asks GitHub which branch is the default one and
  who that branch's required checks bind (everyone, everyone but
  administrators, or nobody), and sends that beside the result. It reads the
  branch with the run's own token, which is no administrator's; when GitHub
  does not answer, the commit is judged all the same and Shippp is told
  nothing about the branch.

Four of those five run only on a push; `plan` runs on every event. Two more
run only when a project's workflow calls this file for its weekly run
(`schedule`) or its founder's "Run workflow" button (`workflow_dispatch`), and
never on a push. They measure how well the app is built, and decide nothing
about any commit:

- **quality** checks out the code, installs it and runs
  `npx --no-install @shippp-io/governance quality --json`, the command a founder can run on
  their own machine. The project's code runs in this job, so it has no way to
  ask GitHub for an identity token. It hands on the formula version and the
  figures and nothing else: not the list of files it measured, and, where a
  part has no number, only the first line of why, which is Shippp's own
  words; the tools' lines after it stay in this job's log.
- **quality-report** runs none of the project's code. It rebuilds the figures
  field by field, reads which project the commit is for from the install's
  own record, asks GitHub for an identity token for the run and sends the
  figures to Shippp with it. Shippp checks the token as it checks a result's,
  and shows the score on the founder's dashboard. When Shippp does not take
  them, the job fails and says why in Shippp's words.

Neither runs while Shippp is off: the measure waits for `plan`'s word.

## A Shippp step with no result is red

The step that runs the check, in `verify`, and the step that runs the
measure, in `quality`, are red when Shippp leaves no result, or an empty one,
saying "Shippp left no result". A command that did nothing has checked
nothing, so it can no longer pass. Before 0.20.6, Shippp's package could do
exactly that on a Linux or macOS runner. A project on an older release
updates with `node node_modules/@shippp-io/governance/dist/cli.js update`,
then commits and pushes what it changes.

## While Shippp is off

Shippp is rented, not owned (ADR-043, in Shippp's own repository). When a
project's plan has ended, Shippp stands aside rather than stopping the
founder's work: the status `Shippp / approved` passes, with a notice on the
run's page that Shippp is off and the commit was not checked. Nothing is
sent to Shippp for that commit, and nothing is recorded for it.

- **Who decides.** `plan`, from Shippp's own answer to the project's key: a
  402 whose reason is `no_plan`. Not `verify`, which runs the project's
  code and so could say anything.
- **What does not turn it off.** A key Shippp does not accept, a project not
  on the key's account, a missing key, Shippp out of reach, or an answer it
  does not know: each is a commit checked as before, and the check says
  what is wrong.

## The app's test settings

- **What it is.** One optional secret, `SHIPPP_APP_ENV`: the lines of a `.env`
  file (`NAME=value`) as one value. What the app needs to start in test mode,
  and the test account its journeys sign in with. A runner has no
  `.env.local`; this is what stands where that file does on a founder's
  machine.
- **Who is given it.** The one step that runs the check, in `verify`. No other
  step of that job, and no other job. The check hands the settings to an app
  it starts and to the browser that walks the journeys, and to nothing else
  it runs.
- **Named, never inherited.** A project's file names the two secrets it hands
  on. This file is never given every secret a repository has, so what a run
  of the project's code can see is what its founder put in this one.
- **What the check does not take from it.** A setting that names a database:
  the check has its own, to use and throw away. A setting the check or the
  runner decides. A setting the step already has.
- **A live key.** The check uses none of the settings when one is a provider's
  live key, and says which setting, never its value. It sends an app requests
  it must refuse and walks its journeys, so it runs with test keys only.
- **What is shown.** Names. The check leaves the values out of its log and out
  of the report the next job sends.
- **A project that has not filled it** hands on an empty value, and is checked
  as it is without one.

All of that but the second and third is the check's doing, and its tests are
in Shippp's own repository. What this repository holds is who is given the
secret.

## A run's start

- **What is sent.** Which Shippp project the commit belongs to, and nothing
  else. The repository, the commit, the branch and the run are in the identity
  token, which GitHub signs and Shippp checks as it checks a result's.
- **Where the project comes from.** `context/governance-version.json` in the
  pushed commit, the record Shippp's install keeps, read as one file's
  contents through GitHub's API with the run's own token. Nothing is checked
  out and nothing of the project's is run.
- **What it decides.** Nothing. Shippp holds it to the repository the
  project's founder linked, keeps it, and shows the commit as being checked.
  No layer is cleared by it and no verdict reads it.
- **When it cannot be said.** No record in the commit, no token, Shippp out of
  reach, or Shippp refusing it: the job prints a notice and ends well. The
  commit is checked all the same.
- **A run that never reports.** Shippp stops waiting an hour after the start,
  which is longer than the 45 minutes `verify` is given and the 5 `approved`
  is. That hour is kept in Shippp's own repository, so a change to either
  limit here is a change to make there as well.

## The scan

- **Which commits.** The ones the push brought: from the commit the branch was
  at before, when GitHub names one, it is in the repository, and the pushed
  commit grew from it. Otherwise (a new branch, a branch that was rewritten)
  every commit the pushed one grew from. A credential that was added and taken
  out again in the same push is found: it was pushed.
- **What stops a commit.** A credential the scanner tried against the service
  it belongs to, and found working. A string that only looks like a credential
  is counted in the log and stops nothing. The way past a finding is to revoke
  the credential and run the job again.
- **What is never printed.** The credential. The job says the kind, the file,
  the line and the commit.
- **A scan that read nothing has not passed.** A scanner that ends well having
  read 0 bytes of commits that were pushed is `not_scanned`, and so is one
  that did not finish. Shippp does not approve a commit nobody scanned.
- **The scanner is one exact image**, named in `verify.yml` by its digest. A
  tag can be moved to something else; a digest cannot. Changing the scanner is
  a change to that line, and to a tag of this repository.
- **Shippp's own pattern.** The scanner is also given one pattern no service
  issues, `shippp_canary_` followed by 32 hexadecimal characters. It always
  stops a commit. It is how this repository's tests show that the scanner
  really reads what it is given.

What the scan does not do: read commits that were pushed before a project had
this workflow. Only a push whose range reaches them does, which a new branch's
first push is.

## Shippp's own files

- **What is asked.** Whether the hooks in the commit are what the project's
  release of Shippp installs, the files made from its blueprint are as the
  install recorded them, and the hooks are still wired. It is the check
  `shippp-governance verify-gates` runs, and a founder can run that on their
  own machine for the same answer.
- **Who asks.** The `verify` job, as the package's `verify --all --ci-report`
  does it, and writes one word in the report it leaves. The `approved` job
  runs no check of its own: it sends the report as it was written, and never
  makes the word up.
- **What stops a commit.** Anything but `intact`. A report with no word, which
  is what a package from before the check leaves, is sent as it is: its layers
  are kept, and Shippp answers the commit as not approved. A word this file
  does not know is left out for the same reason.
- **Where it is said.** The `approved` job says what Shippp read the word as,
  under the layers and the scan. Which file it was, and the command that puts
  it back, are in the `verify` job's log.
- **How far it is trusted.** As far as a layer's result is. The word is worked
  out in the job that runs the project's code.

## Tests

`node --test`

- `test/approved-step.test.mjs` takes the step's script out of `verify.yml`
  and runs it as its own process, over real HTTP, against a server on the same
  machine that answers as GitHub's token endpoint, GitHub's repository and
  branch endpoints, and Shippp's results endpoint are known to.
- `test/started-step.test.mjs` does the same for the step that says a run has
  started: GitHub's file contents and token endpoints, and Shippp's endpoint
  for a start. Every way it can go wrong ends with the job passing.
- `test/quality-figures-step.test.mjs` runs the step that keeps a
  measurement's figures on the command's real output shape: only the formula
  and the figures leave it, and a file's name never does.
- `test/quality-report-step.test.mjs` runs the step that sends them, against
  GitHub's file contents and token endpoints and Shippp's endpoint for a
  measurement: what is sent, what is never sent, when it tries again, and
  what it says when Shippp refuses.
- `test/scan-job.test.mjs` takes the scan job's three steps out of
  `verify.yml` and runs each as its own process, on real repositories made
  with git, with the real scanner. The string it plants is made when the test
  runs and is in no file here. A credential "found working" is the scanner's
  own verdict: the test adds a detector to the scanner's settings, and the
  scanner asks a server on the same machine whether what it found works.
- `test/result-or-red.test.mjs` is the fire drill for a step with no result:
  it runs the check's step and the measure's step with bash, with Shippp's
  command swapped for real programs that do nothing, write a result, fail
  without one, or write an empty file, and holds each to red or green.
- `test/workflow-shape.test.mjs` holds each job to what it is allowed.
- `test/move-v1.test.mjs` and `test/v1-drill.test.mjs` hold the workflow that
  moves v1, and its fire drill: see "How v1 moves".

Where each part of the scan's tests can run:

| Part                                         | Needs                                             |
| -------------------------------------------- | ------------------------------------------------- |
| which commits were pushed                    | bash and git                                      |
| what the scan came to, on a scanner's output | docker, or the scanner's program named in `SHIPPP_TEST_SCANNER` |
| the scanner step itself, the pinned image    | docker: this repository's own CI                  |

A part that cannot run is skipped and says why. It is never counted as passed.

Not shown by these: that a token GitHub really signed is accepted by Shippp's
real server, which takes a run from a repository a founder has linked. And
that a credential a real service issued is reported as live, which would take
a real, working credential in a test.

## Releases

A project calls a tag (`@v1`). Shippp accepts results only from the tags it
lists, so a change here reaches nobody until a tag is moved or added and
Shippp's list names it.

## How v1 moves

One way, `.github/workflows/move-v1.yml`. The owner starts it, and the owner
approves it.

1. **The owner starts it.** In this repository's Actions tab, the owner
   clicks **Move v1**, then **Run workflow**, leaves **Use workflow from** on
   `main`, picks `v1` in `tag`, pastes the full 40-character commit on `main`
   into `commit`, and runs it. Nothing else starts it: no push, timer or pull
   request. `tag` offers `v1-drill` and `v1` and starts on `v1-drill`, so a
   run started without picking moves only the practice tag.
2. **The first job checks it.** The `check` job moves nothing. It refuses
   first unless the run was started from `main`, then unless the tag is
   exactly `v1` or `v1-drill`. Then the commit must be 40
   lowercase hexadecimal characters, be in this repository, be on `main`,
   and have passed this repository's tests (`self-test.yml`, job `test`) in a
   run for a push to `main`. Otherwise the run stops there, saying what to
   do, and there is nothing to approve. When it passes, the run, named
   `Move <tag> to <commit>`, shows the tag, the commit, its subject, author
   and date, the CI run in which its tests passed, and where that tag points
   now and will point after.
3. **The owner approves it.** The `move` job runs only for a run started from
   `main`, and waits in the `move-v1` environment. The owner clicks **Review
   deployments**, ticks `move-v1` and approves.
4. **The second job moves the tag and reads it back.** The `move` job checks
   the tag again, then signs in as the one GitHub App the tag rule lets move
   `v1` and `v1-drill`, with a token for this repository alone that can write
   its contents and nothing else and is hidden from the log. It checks again
   that the commit is on `main`, pushes it to `refs/tags/v1` or
   `refs/tags/v1-drill`, the one tag picked, and no other ref, reads that tag
   back from GitHub, and fails unless it is that commit.

**Practice run.** To see the whole path work without touching `v1`, run
**Move v1** with `v1-drill` in `tag` and a commit on `main` in `commit`,
approve it, and see `v1-drill` move: the run's page shows where it was before
and where it is after. Then run it again with the commit `v1-drill` pointed at
before, approve, and it is back. It is the same workflow, the same check, the
same approval and the same app as the real move; only the tag differs. The
real move picks `v1`.

- **What else can move v1.** Nothing. A tag rule refuses every other mover:
  creating, moving and deleting `v1` and `v1-drill` is refused to everyone
  but that app, and the app's key is given only to the `move` job, only after
  approval.
- **The fire drill.** `.github/workflows/v1-drill.yml`, once a week and by
  hand, tries to move `v1-drill` and to delete it with the run's own token.
  It passes only when GitHub refuses both under a repository rule. If either
  goes through, it puts `v1-drill` back and fails, saying the rule is missing.

`test/move-v1.test.mjs` and `test/v1-drill.test.mjs` hold the scripts and the
workflows to this. What they cannot show is GitHub's side: its answers to the
API calls, the environment waiting for the owner, and the rule refusing
everyone else. Only a run on GitHub shows those.

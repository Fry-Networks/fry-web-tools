// upstream-sync.yml cannot be run here, so these tests read it and execute its shell steps against stub `git` and `gh`
// commands. They pin the properties that decide whether the weekly sync can open its PR and fails loudly when it cannot:
// every gh call is pinned to this repository, a failed or stale PR lookup is red, both jobs have a timeout, and a conflict
// PR carries the same workflow-change list as a normal one.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const workflowPath = path.resolve(
  __dirname,
  "../.github/workflows/upstream-sync.yml",
);
const text = readFileSync(workflowPath, "utf8");
const REPO = "Fry-Networks/fry-web-tools";

interface Step {
  name: string;
  block: string;
  env: string;
  run: string;
}

/** Steps of the workflow (6-space "- name:" entries), with their env block and run body. */
const stepsOf = (source: string): Step[] => {
  const lines = source.split("\n");
  const steps: Step[] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (/^ {6}- name: /.test(line)) {
      if (current) steps.push(parse(current));
      current = [line];
    } else if (current && (line === "" || /^ {7,}/.test(line))) {
      current.push(line);
    } else if (current) {
      steps.push(parse(current));
      current = undefined;
    }
  }
  if (current) steps.push(parse(current));
  return steps;
};

const parse = (block: string[]): Step => {
  const name = block[0].replace(/^ {6}- name: /, "");
  const envAt = block.findIndex((l) => /^ {8}env:\s*$/.test(l));
  const env: string[] = [];
  if (envAt >= 0) {
    for (const l of block.slice(envAt + 1)) {
      if (!/^ {10}/.test(l)) break;
      env.push(l.trim());
    }
  }
  const runAt = block.findIndex((l) => /^ {8}run: \|\s*$/.test(l));
  const run: string[] = [];
  if (runAt >= 0) {
    for (const l of block.slice(runAt + 1)) {
      if (l !== "" && !/^ {10}/.test(l)) break;
      run.push(l.slice(10));
    }
  } else {
    // a one-line `run: npm ci` is a script too (a safety test must not skip it)
    const one = block
      .map((l) => /^ {8}run: (?!\|\s*$)(.+)$/.exec(l)?.[1])
      .find((x) => x !== undefined);
    if (one !== undefined) run.push(one);
  }
  return {
    name,
    block: block.join("\n"),
    env: env.join("\n"),
    run: run.join("\n"),
  };
};

const GH_CALL = /(^|[\s$(`|;&])gh\s+(pr|api|repo|run|issue|release|workflow)\b/;

/** Names of the steps that call gh without a repository pin (workflow-level or step-level GH_REPO, or --repo/-R). */
const unpinnedGh = (source: string): string[] => {
  const topEnv = /^env:\n((?: {2}.*\n)+)/m.exec(source)?.[1] ?? "";
  const topPinned = /^ {2}GH_REPO: .*github\.repository/m.test(topEnv);
  return stepsOf(source)
    .filter((s) =>
      s.run
        .split("\n")
        .some((l) => !l.trimStart().startsWith("#") && GH_CALL.test(l)),
    )
    .filter(
      (s) =>
        !topPinned &&
        !/GH_REPO: .*github\.repository/.test(s.env) &&
        !/\s(--repo|-R)[ =]/.test(s.run),
    )
    .map((s) => s.name);
};

const step = (name: string): Step => {
  const found = stepsOf(text).filter((s) => s.name === name);
  expect(found, `step "${name}"`).toHaveLength(1);
  return found[0];
};

/** The conflict step is in the publish job; the Plan step in the test job. */
const expressions: Record<string, string> = {
  "github.repository": REPO,
  "needs.test.outputs.date": "20261208-1",
  "needs.test.outputs.usha": "a".repeat(40),
  "needs.test.outputs.msha": "b".repeat(40),
};
const expand = (run: string, more: Record<string, string> = {}): string =>
  run.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr: string) => {
    const all = { ...expressions, ...more };
    if (!(expr in all)) throw new Error(`unmapped expression ${expr}`);
    return all[expr];
  });

let work: string;
let bin: string;
let counter = 0;

beforeAll(() => {
  work = mkdtempSync(path.join(os.tmpdir(), "fry-sync-workflow-"));
  bin = path.join(work, "bin");
  mkdirSync(bin);
  // gh stub: refuses to run without GH_REPO (without it gh would resolve the `upstream` remote), logs its arguments.
  writeFileSync(
    path.join(bin, "gh"),
    [
      "#!/usr/bin/env bash",
      'if [ -z "${GH_REPO:-}" ]; then echo "gh: GH_REPO unset, would resolve the upstream remote" >&2; exit 3; fi',
      'echo "$GH_REPO | $*" >> "$STUB_LOG"',
      // like gh, apply the --jq filter (raw output) to the JSON a real `gh pr list --json` would return
      'jqf=""; prev=""; for a in "$@"; do [ "$prev" = "--jq" ] && jqf="$a"; prev="$a"; done',
      'case "${STUB_GH:-empty}" in',
      "  empty) exit 0 ;;",
      '  json) printf \'%s\' "$STUB_GH_JSON" | jq -r "$jqf"; exit $? ;;',
      '  open) echo "#7 (opened 2026-12-01T00:00:00Z)"; exit 0 ;;',
      '  fail) echo "HTTP 502" >&2; exit 1 ;;',
      "esac",
      "",
    ].join("\n"),
  );
  // git stub: every command succeeds and is logged; the few answers the Plan step needs are canned.
  writeFileSync(
    path.join(bin, "git"),
    [
      "#!/usr/bin/env bash",
      'echo "git $*" >> "$STUB_LOG"',
      'case "$1 $2" in',
      '  "rev-parse upstream/main") echo ' + "c".repeat(40) + " ;;",
      '  "rev-parse HEAD") echo ' + "d".repeat(40) + " ;;",
      '  "merge-base --is-ancestor") exit "${STUB_ANCESTOR:-1}" ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(path.join(bin, "gh"), 0o755);
  chmodSync(path.join(bin, "git"), 0o755);
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

/** Runs a step's shell the way the runner does (`bash -e`), in its own scratch dir, with the stubs first on PATH. */
const runStep = (
  s: Step,
  extra: Record<string, string>,
  exprs: Record<string, string> = {},
) => {
  const dir = path.join(work, `run-${counter++}`);
  mkdirSync(dir);
  const script = path.join(dir, "step.sh");
  writeFileSync(script, expand(s.run, exprs));
  const files = {
    out: path.join(dir, "github-output"),
    summary: path.join(dir, "summary"),
    log: path.join(dir, "stub.log"),
  };
  for (const f of Object.values(files)) writeFileSync(f, "");
  const topEnv = /^ {2}GH_REPO: (.*)$/m.exec(text)?.[1] ?? "";
  const run = spawnSync("bash", ["-e", script], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: dir,
      GITHUB_OUTPUT: files.out,
      GITHUB_STEP_SUMMARY: files.summary,
      GITHUB_RUN_ID: "42",
      RUNNER_TEMP: dir,
      STUB_LOG: files.log,
      GH_TOKEN: "stub",
      // what the workflow-level env block provides to every step
      ...(/github\.repository/.test(topEnv) ? { GH_REPO: REPO } : {}),
      ...extra,
    },
  });
  return {
    status: run.status,
    stderr: run.stderr,
    stdout: run.stdout,
    dir,
    out: readFileSync(files.out, "utf8"),
    summary: readFileSync(files.summary, "utf8"),
    log: readFileSync(files.log, "utf8"),
  };
};

describe("upstream-sync.yml", () => {
  it("pins every gh call to this repository", () => {
    expect(stepsOf(text).length).toBeGreaterThan(10);
    expect(unpinnedGh(text)).toEqual([]);
    // the three gh steps are the ones this check is about: it must actually see them
    const withGh = stepsOf(text)
      .filter((s) => s.run.split("\n").some((l) => GH_CALL.test(l)))
      .map((s) => s.name);
    expect(withGh).toEqual([
      "Plan",
      "Push branch and open the PR",
      "Open a draft PR describing the conflicts",
    ]);
  });

  it("the pin check fails when the pin is removed (negative control)", () => {
    const without = text.replace(/^env:\n {2}GH_REPO: .*\n/m, "");
    expect(without).not.toBe(text);
    expect(unpinnedGh(without)).toEqual([
      "Plan",
      "Push branch and open the PR",
      "Open a draft PR describing the conflicts",
    ]);
    // a step-level pin or --repo is accepted too
    const stepPinned = without.replace(
      /(- name: Plan\n {8}id: plan\n {8}env:\n)/,
      "$1          GH_REPO: ${{ github.repository }}\n",
    );
    expect(unpinnedGh(stepPinned)).not.toContain("Plan");
  });

  it("both jobs have a timeout", () => {
    for (const job of ["test", "publish"]) {
      const section = new RegExp(
        `^ {2}${job}:\\n((?: {4}.*\\n|\\n)+)`,
        "m",
      ).exec(text)?.[1];
      expect(section, job).toBeDefined();
      const minutes = Number(
        /^ {4}timeout-minutes: (\d+)$/m.exec(section!)?.[1],
      );
      expect(minutes, `${job} timeout-minutes`).toBeGreaterThan(0);
      expect(minutes).toBeLessThanOrEqual(60);
    }
  });

  describe("Plan step", () => {
    const plan = (): Step => step("Plan");

    it("is up to date: no PR lookup, nothing to do", () => {
      const r = runStep(plan(), { STUB_ANCESTOR: "0" });
      expect(r.status).toBe(0);
      expect(r.out).toContain("action=none");
      expect(r.log).not.toMatch(/ \| pr /);
    });

    it("looks for sync PRs in this repository with a limit above the default 30, then plans the merge", () => {
      const r = runStep(plan(), { STUB_GH: "empty" });
      expect(r.status, r.stderr).toBe(0);
      expect(r.out).toContain("action=merge");
      expect(r.log).toContain(
        `${REPO} | pr list --state open --base main --limit 100`,
      );
    });

    /** One entry of `gh pr list --json number,createdAt,headRefName,baseRefName`. */
    const pr = (n: number, head: string, base: string): object => ({
      number: n,
      createdAt: "2026-12-01T00:00:00Z",
      headRefName: head,
      baseRefName: base,
    });
    const lookup = (prs: object[]) =>
      runStep(plan(), { STUB_GH: "json", STUB_GH_JSON: JSON.stringify(prs) });

    it("asks gh for open PRs into main only, and filters on head prefix and base itself", () => {
      const r = lookup([]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.log).toContain(
        `${REPO} | pr list --state open --base main --limit 100`,
      );
      expect(r.log).toContain(
        "--json number,createdAt,headRefName,baseRefName",
      );
    });

    it("counts a sync branch whose base is main, and reports every one of them", () => {
      const r = lookup([
        pr(7, "sync/upstream-20261201-1", "main"),
        pr(9, "sync/upstream-20261208-2-conflict", "main"),
      ]);
      expect(r.status).toBe(1);
      expect(r.out).not.toContain("action=merge");
      expect(r.stdout).toContain("#7");
      expect(r.stdout).toContain("#9");
    });

    it("does not count a sync-named PR into another base, or a main PR on another branch name", () => {
      const r = lookup([
        pr(3, "sync/upstream-20261201-1", "release/1.x"),
        pr(4, "feature/sync/upstream-x", "main"),
        pr(5, "dependabot/npm_and_yarn/vitest-5", "main"),
      ]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.out).toContain("action=merge");
    });

    it("an open sync PR makes the run red and opens nothing new", () => {
      const r = runStep(plan(), { STUB_GH: "open" });
      expect(r.status).toBe(1);
      expect(r.out).toContain("action=none");
      expect(r.out).not.toContain("action=merge");
      expect(r.stdout).toContain("::error::");
      expect(r.stdout).toContain("#7");
      expect(r.summary).toContain("already open");
    });

    it("a failing PR lookup fails closed: red, and never plans a second sync PR", () => {
      const r = runStep(plan(), { STUB_GH: "fail" });
      expect(r.status).not.toBe(0);
      expect(r.out).not.toContain("action=merge");
    });

    it("the lookup is not run without the repository pin (stub control)", () => {
      const r = runStep(plan(), { STUB_GH: "empty", GH_REPO: "" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("GH_REPO unset");
    });
  });

  describe("conflict step", () => {
    it("opens a draft PR in this repository whose body lists the conflicts and upstream's workflow changes", () => {
      const s = step("Open a draft PR describing the conflicts");
      const dir = path.join(work, "conflict-fixture");
      mkdirSync(dir);
      writeFileSync(
        path.join(dir, "conflicts.txt"),
        "README.md\nsrc/const.ts\n",
      );
      writeFileSync(
        path.join(dir, "workflow-changes.txt"),
        "M\t.github/workflows/ci.yml\nA\t.github/workflows/new.yml\n",
      );
      const r = runStep(s, { RUNNER_TEMP: dir });
      expect(r.status).toBe(1);
      const body = readFileSync(path.join(r.dir, "CONFLICTS.md"), "utf8");
      expect(body).toContain("- README.md");
      expect(body).toContain("- src/const.ts");
      expect(body).toContain("M\t.github/workflows/ci.yml");
      expect(body).toContain("A\t.github/workflows/new.yml");
      expect(r.log).toContain(`${REPO} | pr create --draft --base main`);
    });

    it("without upstream workflow changes the body has no such section", () => {
      const s = step("Open a draft PR describing the conflicts");
      const dir = path.join(work, "conflict-fixture-empty");
      mkdirSync(dir);
      writeFileSync(path.join(dir, "conflicts.txt"), "README.md\n");
      writeFileSync(path.join(dir, "workflow-changes.txt"), "");
      const r = runStep(s, { RUNNER_TEMP: dir });
      const body = readFileSync(path.join(r.dir, "CONFLICTS.md"), "utf8");
      expect(body).toContain("- README.md");
      expect(body).not.toContain("workflow files");
    });
  });

  it("the normal PR body also lists upstream's workflow changes", () => {
    expect(step("Push branch and open the PR").run).toContain(
      "workflow-changes.txt",
    );
  });

  describe("safety properties (what the weekly unattended run must never do)", () => {
    /** The text of one job: everything indented under "  <name>:" up to the next job. */
    const jobText = (name: string): string => {
      const body = new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n|\\n)+)`, "m").exec(
        text,
      )?.[1];
      expect(body, `job ${name}`).toBeDefined();
      return body!;
    };
    const stepsIn = (job: string): Step[] => stepsOf(jobText(job));
    const checkouts = (job: string): Step[] =>
      stepsIn(job).filter((s) => /uses: actions\/checkout@/.test(s.block));
    /** A line that runs something: not blank, not a comment, not an echo / status= line that only prints PR-body text. */
    const isCommand = (l: string): boolean =>
      l.trim() !== "" && !/^\s*(#|echo\b|status=)/.test(l);
    const commandsOf = (s: Step): string[] =>
      s.run.split("\n").filter(isCommand);
    const runLines = (job: string): { step: string; line: string }[] =>
      stepsIn(job).flatMap((s) =>
        commandsOf(s).map((line) => ({ step: s.name, line })),
      );
    const NPM = /(^|[\s;&|(])(npm|npx|yarn|pnpm)\s/;
    const WRITE_TOKEN =
      /github\.token|secrets\.|GITHUB_TOKEN|GH_TOKEN|x-access-token/;

    it("is only started by the schedule or by hand, never by a pull request or another workflow", () => {
      const on = /^on:\n((?: {2}.*\n)+)/m.exec(text)?.[1] ?? "";
      expect(on.match(/^ {2}(\w+):/gm)?.map((l) => l.trim())).toEqual([
        "schedule:",
        "workflow_dispatch:",
      ]);
      expect(text).not.toMatch(/pull_request_target|workflow_run|^ {2}push:/m);
    });

    it("the workflow default is read-only, and the test job (it runs upstream's npm code) has no write scope", () => {
      expect(/^permissions:\n {2}contents: read\n/m.test(text)).toBe(true);
      const perms =
        /^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(jobText("test"))?.[1] ?? "";
      expect(
        perms
          .split("\n")
          .filter(Boolean)
          .map((l) => l.trim()),
      ).toEqual(["contents: read", "pull-requests: read"]);
      expect(jobText("test")).not.toMatch(/: write\b/);
      // the one job that writes is the publish job, and it runs no upstream code (checked below)
      expect(
        /^ {4}permissions:\n {6}contents: write\n {6}pull-requests: write\n/m.test(
          jobText("publish"),
        ),
      ).toBe(true);
    });

    it("every checkout, in both jobs, drops its credentials (persist-credentials: false)", () => {
      for (const job of ["test", "publish"]) {
        const list = checkouts(job);
        expect(list, `${job}: checkout steps`).toHaveLength(1);
        for (const c of list) {
          expect(c.block, `${job}: ${c.name}`).toMatch(
            /^ {10}persist-credentials: false$/m,
          );
        }
      }
    });

    it("no token is set at workflow or job level (it would reach the npm steps): the only workflow env is GH_REPO", () => {
      const topEnv = /^env:\n((?: {2}.*\n)+)/m.exec(text)?.[1] ?? "";
      expect(topEnv.match(/^ {2}(\w+):/gm)?.map((l) => l.trim())).toEqual([
        "GH_REPO:",
      ]);
      expect(text).not.toMatch(/^ {4}env:/m);
      expect(text).not.toMatch(/^ {2,4}(GH_TOKEN|GITHUB_TOKEN):/m);
    });

    it("steps that run npm never see a token: no token in their env or script, no write permission, only in the test job", () => {
      const npmSteps = ["test", "publish"].flatMap((job) =>
        stepsIn(job)
          .filter((s) => commandsOf(s).some((l) => NPM.test(l)))
          .map((s) => ({ job, s })),
      );
      expect(npmSteps.map((x) => x.s.name)).toEqual([
        "Install dependencies",
        "Test",
        "Build",
      ]);
      for (const { job, s } of npmSteps) {
        expect(job).toBe("test");
        expect(s.env, s.name).not.toMatch(WRITE_TOKEN);
        expect(s.block, s.name).not.toMatch(WRITE_TOKEN);
      }
      // the publish job (write token) runs no upstream code at all: no npm, npx, node_modules binaries or package scripts
      for (const { step: name, line } of runLines("publish")) {
        expect(line, `publish / ${name}`).not.toMatch(NPM);
        expect(line, `publish / ${name}`).not.toMatch(/node_modules/);
      }
      // a token is handed to exactly: Plan (read-only job), the push+PR step and the conflict step
      const withToken = ["test", "publish"].flatMap((job) =>
        stepsIn(job)
          .filter((s) => WRITE_TOKEN.test(s.env))
          .map((s) => `${job}/${s.name}`),
      );
      expect(withToken).toEqual([
        "test/Plan",
        "publish/Push branch and open the PR",
        "publish/Open a draft PR describing the conflicts",
      ]);
      // and the one in the test job is the job's own read-scoped token
      expect(step("Plan").env).toMatch(/GH_TOKEN: \$\{\{ github\.token \}\}/);
    });

    it("main is never a push target: every push sends the sync branch only, and only the publish job pushes or opens PRs", () => {
      const pushes = ["test", "publish"].flatMap((job) =>
        runLines(job)
          .filter(({ line }) => /\bgit\b.*\bpush\b|^\s*push\s/.test(line))
          .map((x) => ({ job, ...x })),
      );
      expect(pushes.map((p) => `${p.job}/${p.step}`)).toEqual([
        "publish/Push branch and open the PR",
        "publish/Open a draft PR describing the conflicts",
      ]);
      for (const p of pushes) {
        expect(p.line.trim(), p.step).toBe(
          'push "https://github.com/${{ github.repository }}.git" "$branch"',
        );
      }
      // the branch is a sync/upstream-<date>[-conflict] name, set in the same step, and a PR always goes into main from it
      for (const name of [
        "Push branch and open the PR",
        "Open a draft PR describing the conflicts",
      ]) {
        const run = step(name).run;
        const commands = commandsOf(step(name)).join("\n");
        expect(run, name).toMatch(
          /^branch="sync\/upstream-\$\{\{ needs\.test\.outputs\.date \}\}(-conflict)?"$/m,
        );
        expect(commands, name).not.toMatch(
          /--force|--delete|--mirror|--all\b|--tags|\+refs|:main|:refs\//,
        );
        expect(commands, name).not.toMatch(
          /git (checkout|switch|branch|reset|merge|rebase)\b[^\n]*\bmain\b/,
        );
      }
      expect(step("Push branch and open the PR").run).toMatch(
        /args=\(--base main --head "\$branch"\)/,
      );
      expect(step("Open a draft PR describing the conflicts").run).toMatch(
        /gh pr create --draft --base main --head "\$branch"/,
      );
      // nobody else writes: gh pr create / merge / edit / close and gh api only in the publish job
      for (const { step: name, line } of runLines("test")) {
        expect(line, `test / ${name}`).not.toMatch(
          /gh\s+pr\s+(create|merge|edit|close|comment|review)\b|gh\s+api\b|gh\s+(repo|release|workflow|run)\b/,
        );
      }
    });

    it("the push waits for the tree check, and the tree check fails the job when the trees differ", () => {
      const names = stepsIn("publish").map((s) => s.name);
      const at = (n: string) => names.indexOf(n);
      expect(at("Re-create the tested merge")).toBeGreaterThan(-1);
      expect(at("Check the tree is the tested tree")).toBeGreaterThan(
        at("Re-create the tested merge"),
      );
      expect(at("Push branch and open the PR")).toBeGreaterThan(
        at("Check the tree is the tested tree"),
      );
      // nothing between check and push can swallow the failure
      for (const s of stepsIn("publish")) {
        expect(s.block, s.name).not.toMatch(/continue-on-error:\s*true/);
      }
      const check = step("Check the tree is the tested tree");
      expect(check.block).toMatch(
        /if: steps\.merge\.outputs\.conflict == 'false'/,
      );
      const same = runStep(
        check,
        {},
        {
          "steps.merge.outputs.tree": "t".repeat(40),
          "needs.test.outputs.tree": "t".repeat(40),
        },
      );
      expect(same.status, same.stderr).toBe(0);
      const differs = runStep(
        check,
        {},
        {
          "steps.merge.outputs.tree": "t".repeat(40),
          "needs.test.outputs.tree": "u".repeat(40),
        },
      );
      expect(differs.status).toBe(1);
      expect(differs.stderr).toContain("not pushing");
      // a tested tree the test job never wrote is a difference, not a match
      const missing = runStep(
        check,
        {},
        {
          "steps.merge.outputs.tree": "t".repeat(40),
          "needs.test.outputs.tree": "",
        },
      );
      expect(missing.status).toBe(1);
    });

    it("the push step only runs on a clean merge; the conflict step only on a conflict", () => {
      expect(step("Push branch and open the PR").block).toMatch(
        /if: steps\.merge\.outputs\.conflict == 'false'/,
      );
      expect(step("Open a draft PR describing the conflicts").block).toMatch(
        /if: steps\.merge\.outputs\.conflict == 'true'/,
      );
      expect(jobText("publish")).toMatch(/needs: test\n/);
      expect(jobText("publish")).toMatch(
        /if: needs\.test\.outputs\.action == 'merge'/,
      );
      expect(jobText("test")).toMatch(
        /if: github\.repository != 'esphome\/esp-web-tools'/,
      );
      // publish merges the tested commits, by sha, not whatever the branches point at now
      expect(jobText("publish")).toMatch(
        /ref: \$\{\{ needs\.test\.outputs\.msha \}\}/,
      );
      expect(step("Re-create the tested merge").run).toContain(
        '"${{ needs.test.outputs.usha }}" "${{ needs.test.outputs.date }}" "${{ needs.test.outputs.msha }}"',
      );
    });

    it("a failing install/test/build opens a DRAFT PR and then fails the run (red whenever the PR needs a human)", () => {
      const push = step("Push branch and open the PR");
      expect(push.run).toMatch(/args\+=\(--draft --title "\[tests failing\]/);
      expect(push.run).toMatch(/if \[ "\$TESTS" = pass \]; then/);
      const fail = step("Fail the run when the PR needs a human");
      expect(fail.block).toMatch(
        /if: steps\.merge\.outputs\.conflict == 'false' && needs\.test\.outputs\.tests != 'pass'/,
      );
      expect(
        stepsIn("publish")
          .map((s) => s.name)
          .indexOf(fail.name),
      ).toBeGreaterThan(
        stepsIn("publish")
          .map((s) => s.name)
          .indexOf(push.name),
      );
      const r = runStep(fail, {});
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("draft PR was opened");
    });

    it("the Verdict step says tests=pass only when install, test and build all succeeded", () => {
      const verdict = step("Verdict");
      const outcomes = ["success", "failure", "skipped", "cancelled"];
      for (const install of outcomes) {
        for (const test of outcomes) {
          for (const build of ["success", "failure"]) {
            const r = runStep(
              verdict,
              {},
              {
                "steps.install.outcome": install,
                "steps.test.outcome": test,
                "steps.build.outcome": build,
              },
            );
            const all =
              install === "success" &&
              test === "success" &&
              build === "success";
            expect(r.status, `${install}/${test}/${build}`).toBe(0);
            expect(r.out, `${install}/${test}/${build}`).toContain(
              all ? "tests=pass" : "tests=fail",
            );
            expect(r.out).not.toContain(all ? "tests=fail" : "tests=pass");
          }
        }
      }
      // install / test / build may fail without stopping the job (publish needs the verdict), and nothing else may
      const soft = stepsIn("test")
        .filter((s) => /continue-on-error:\s*true/.test(s.block))
        .map((s) => s.name);
      expect(soft).toEqual(["Install dependencies", "Test", "Build"]);
    });
  });

  describe("merge, don't squash", () => {
    const RULE = /merge commit, not squash or rebase/;

    it("the normal sync PR body says to merge with a merge commit", () => {
      const run = step("Push branch and open the PR").run;
      expect(run).toMatch(RULE);
      // it is part of the body file, not an unrelated echo
      expect(
        /\{[\s\S]*Merge this PR with a merge commit[\s\S]*\} > "\$RUNNER_TEMP\/pr-body\.md"/.test(
          run,
        ),
      ).toBe(true);
    });

    it("the conflict PR note says the same, and that a delete/modify file can be listed", () => {
      const dir = path.join(work, "conflict-fixture-squash");
      mkdirSync(dir);
      writeFileSync(path.join(dir, "conflicts.txt"), "package-lock.json\n");
      writeFileSync(path.join(dir, "workflow-changes.txt"), "");
      runStep(step("Open a draft PR describing the conflicts"), {
        RUNNER_TEMP: dir,
      });
      const body = readFileSync(
        path.join(work, `run-${counter - 1}`, "CONFLICTS.md"),
        "utf8",
      );
      expect(body).toMatch(/merge commit \(not squash or rebase\)/);
      expect(body).toContain("deleted and this fork modified (or the reverse)");
    });

    it("the workflow header and the README carry the rule too", () => {
      expect(text).toMatch(
        /Merge a sync PR with a merge commit, never squash or rebase/,
      );
      const readme = readFileSync(
        path.resolve(__dirname, "../README.md"),
        "utf8",
      );
      expect(readme).toMatch(
        /Merge sync PRs with a merge commit, not squash or rebase/,
      );
    });
  });

  it("neither the header nor the README claims that every run ends in a PR", () => {
    const readme = readFileSync(
      path.resolve(__dirname, "../README.md"),
      "utf8",
    );
    for (const doc of [text, readme]) {
      expect(doc).not.toMatch(
        /Every (run|sync) that finds new upstream commits ends in a PR/,
      );
      expect(doc).toMatch(/no open sync PR ends in a PR/);
    }
  });
});

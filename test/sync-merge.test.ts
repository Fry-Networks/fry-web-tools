// script/fry-sync-merge.sh is what upstream-sync.yml runs, in both jobs, to merge upstream into the fork. These tests run it
// against a throwaway "upstream" repository (no network) for the cases that decide whether the weekly sync can open its PR.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const FORK = "@fry-networks/fry-web-tools";
let work: string;
let scripts: string;
let env: NodeJS.ProcessEnv;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const put = (file: string, text: string): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string): string => readFileSync(file, "utf8");
const pkg = (name: string, version: string, priv = false): string =>
  JSON.stringify(
    {
      ...(priv ? { private: true } : {}),
      name,
      version,
      scripts: { build: "script/build", test: "vitest run" },
    },
    null,
    2,
  ) + "\n";
const lock = (name: string, version: string): string =>
  JSON.stringify(
    { name, version, packages: { "": { name, version } } },
    null,
    2,
  ) + "\n";
const ci = (guard = "", version = "v1"): string =>
  `name: CI\non: push\njobs:\n  a:\n${guard}    uses: actions/checkout@${version}\n`;

interface Repos {
  dir: string;
  up: string;
  fork: string;
}

/** A fork cloned from an upstream with one commit; the remote is named "upstream" like in the workflow. */
const repos = (name: string): Repos => {
  const dir = path.join(work, name);
  const up = path.join(dir, "up");
  const fork = path.join(dir, "fork");
  mkdirSync(up, { recursive: true });
  git(up, "init", "-q");
  put(path.join(up, "package.json"), pkg("esp-web-tools", "10.0.0"));
  put(path.join(up, "package-lock.json"), lock("esp-web-tools", "10.0.0"));
  put(path.join(up, ".github/workflows/ci.yml"), ci());
  put(path.join(up, "README.md"), "line1\nline2\nline3\nline4\nline5\n");
  git(up, "add", "-A");
  git(up, "commit", "-qm", "upstream 1");
  git(dir, "clone", "-q", up, fork);
  git(fork, "remote", "rename", "origin", "upstream");
  return { dir, up, fork };
};

const sync = (r: Repos) => {
  const base = git(r.fork, "rev-parse", "HEAD");
  const usha = git(r.up, "rev-parse", "HEAD");
  const temp = path.join(r.dir, "runner-temp");
  const output = path.join(r.dir, "github-output");
  mkdirSync(temp, { recursive: true });
  writeFileSync(output, "");
  const run = spawnSync(
    "bash",
    [path.join(scripts, "fry-sync-merge.sh"), usha, "20260101-1", base],
    {
      cwd: r.fork,
      env: { ...env, RUNNER_TEMP: temp, GITHUB_OUTPUT: output },
      encoding: "utf8",
    },
  );
  return {
    status: run.status,
    stderr: run.stderr,
    out: read(output),
    temp,
    base,
    usha,
  };
};

beforeAll(() => {
  work = mkdtempSync(path.join(os.tmpdir(), "fry-sync-"));
  scripts = path.join(work, "scripts");
  mkdirSync(scripts);
  // like the workflow: a copy outside the work tree, next to the identity helper
  for (const f of ["fry-sync-merge.sh", "fry-keep-identity.mjs"]) {
    copyFileSync(path.join(root, "script", f), path.join(scripts, f));
  }
  const cfg = path.join(work, "gitconfig");
  writeFileSync(
    cfg,
    "[user]\n\tname = test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n",
  );
  env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: cfg,
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("fry-sync-merge.sh", () => {
  it("merges upstream, keeps the fork's workflows and identity, and lists upstream's workflow changes", () => {
    const r = repos("identity-and-workflows");
    put(path.join(r.fork, "package.json"), pkg(FORK, "1.0.0-fry.1", true));
    put(path.join(r.fork, "package-lock.json"), lock(FORK, "1.0.0-fry.1"));
    put(
      path.join(r.fork, ".github/workflows/ci.yml"),
      ci('    if: github.repository == "fry"\n'),
    );
    git(r.fork, "commit", "-qam", "fork identity and guarded ci");
    put(
      path.join(r.up, "package.json"),
      JSON.stringify(
        {
          ...JSON.parse(pkg("esp-web-tools", "10.0.1")),
          dependencies: { lit: "^3.0.0" },
        },
        null,
        2,
      ) + "\n",
    );
    put(path.join(r.up, "package-lock.json"), lock("esp-web-tools", "10.0.1"));
    put(path.join(r.up, ".github/workflows/ci.yml"), ci("", "v2"));
    put(path.join(r.up, ".github/workflows/new.yml"), "name: New\non: push\n");
    put(
      path.join(r.up, "README.md"),
      "line1\nline2\nline3\nline4\nchanged upstream\n",
    );
    git(r.up, "add", "-A");
    git(r.up, "commit", "-qm", "upstream 2");

    const s = sync(r);
    expect(s.status, s.stderr).toBe(0);
    expect(s.out).toContain("conflict=false");
    expect(s.out).toContain(`tree=${git(r.fork, "rev-parse", "HEAD^{tree}")}`);
    // a merge commit of the base and upstream
    expect(
      git(r.fork, "rev-list", "--parents", "-n1", "HEAD").split(" "),
    ).toEqual([git(r.fork, "rev-parse", "HEAD"), s.base, s.usha]);
    // the token cannot push workflow files: nothing under .github/workflows differs from the base
    expect(
      git(
        r.fork,
        "diff",
        s.base,
        "HEAD",
        "--name-only",
        "--",
        ".github/workflows",
      ),
    ).toBe("");
    expect(read(path.join(r.fork, ".github/workflows/ci.yml"))).toContain(
      'github.repository == "fry"',
    );
    expect(existsSync(path.join(r.fork, ".github/workflows/new.yml"))).toBe(
      false,
    );
    expect(read(path.join(s.temp, "workflow-changes.txt"))).toMatch(
      /^M\t.*ci\.yml\nA\t.*new\.yml\n$/,
    );
    // package files conflicted: upstream's content, the fork's identity
    const p = JSON.parse(read(path.join(r.fork, "package.json")));
    expect([p.name, p.version, p.private]).toEqual([FORK, "1.0.0-fry.1", true]);
    // and everything else in the file is upstream's, not the fork's
    expect(p.dependencies).toEqual({ lit: "^3.0.0" });
    const l = JSON.parse(read(path.join(r.fork, "package-lock.json")));
    expect([l.name, l.version, l.packages[""].version]).toEqual([
      FORK,
      "1.0.0-fry.1",
      "1.0.0-fry.1",
    ]);
    // non-conflicting upstream changes arrive
    expect(read(path.join(r.fork, "README.md"))).toContain("changed upstream");
    expect(git(r.fork, "status", "--porcelain")).toBe("");
  });

  it("an upstream sync that only changes workflows still records upstream and leaves the tree alone", () => {
    const r = repos("workflow-only");
    put(path.join(r.up, ".github/workflows/ci.yml"), ci("", "v9"));
    git(r.up, "commit", "-qam", "bump action");
    const s = sync(r);
    expect(s.out).toContain("conflict=false");
    expect(git(r.fork, "rev-parse", "HEAD^{tree}")).toBe(
      git(r.fork, "rev-parse", `${s.base}^{tree}`),
    );
    // so the next weekly run sees "already up to date"
    expect(() =>
      git(r.fork, "merge-base", "--is-ancestor", s.usha, "HEAD"),
    ).not.toThrow();
  });

  it("only package-lock.json conflicting is resolved and keeps the fork identity", () => {
    const r = repos("lock-only");
    put(path.join(r.fork, "package.json"), pkg(FORK, "1.0.0-fry.1", true));
    put(path.join(r.fork, "package-lock.json"), lock(FORK, "1.0.0-fry.1"));
    git(r.fork, "commit", "-qam", "fork identity");
    put(path.join(r.up, "package-lock.json"), lock("esp-web-tools", "10.0.1"));
    git(r.up, "commit", "-qam", "upstream lock bump");
    const s = sync(r);
    expect(s.status, s.stderr).toBe(0);
    expect(s.out).toContain("conflict=false");
    const l = JSON.parse(read(path.join(r.fork, "package-lock.json")));
    expect([l.name, l.version]).toEqual([FORK, "1.0.0-fry.1"]);
  });

  it("any other conflict aborts the merge, reports conflict=true and names the files", () => {
    const r = repos("readme-conflict");
    put(
      path.join(r.fork, "README.md"),
      "line1\nline2 fork\nline3\nline4\nline5\n",
    );
    put(path.join(r.fork, "package.json"), pkg(FORK, "1.0.0-fry.1", true));
    git(r.fork, "commit", "-qam", "fork");
    put(path.join(r.up, "README.md"), "line1\nline2 up\nline3\nline4\nline5\n");
    put(path.join(r.up, "package.json"), pkg("esp-web-tools", "10.0.1"));
    git(r.up, "commit", "-qam", "upstream");
    const s = sync(r);
    expect(s.status, s.stderr).toBe(0);
    expect(s.out).toContain("conflict=true");
    expect(s.out).not.toContain("tree=");
    expect(
      read(path.join(s.temp, "conflicts.txt"))
        .split("\n")
        .filter(Boolean)
        .sort(),
    ).toEqual(["README.md", "package.json"]);
    expect(git(r.fork, "rev-parse", "HEAD")).toBe(s.base);
    expect(existsSync(path.join(r.fork, ".git/MERGE_HEAD"))).toBe(false);
    expect(git(r.fork, "status", "--porcelain")).toBe("");
  });

  /** Asserts the shape of every "stop and let a human look" result: exit 0, conflict=true, merge aborted, work tree untouched. */
  const expectConflict = (
    r: Repos,
    s: ReturnType<typeof sync>,
    files: string[],
  ): void => {
    expect(s.status, s.stderr).toBe(0);
    expect(s.out).toContain("conflict=true");
    expect(s.out).not.toContain("conflict=false");
    expect(s.out).not.toContain("tree=");
    expect(
      read(path.join(s.temp, "conflicts.txt"))
        .split("\n")
        .filter(Boolean)
        .sort(),
    ).toEqual(files);
    expect(git(r.fork, "rev-parse", "HEAD")).toBe(s.base);
    expect(existsSync(path.join(r.fork, ".git/MERGE_HEAD"))).toBe(false);
    expect(git(r.fork, "status", "--porcelain")).toBe("");
  };

  describe("a package file that one side deleted and the other modified (modify/delete)", () => {
    // Before this was handled, "git checkout --theirs" died with "does not have their version" under set -e: exit 1 and nothing in
    // $GITHUB_OUTPUT, so the workflow neither opened a conflict PR nor said why.
    it.each(["package.json", "package-lock.json"])(
      "upstream deletes %s that the fork modified: conflict=true, never a bare crash",
      (file) => {
        const r = repos(`up-deletes-${file}`);
        put(path.join(r.fork, "package.json"), pkg(FORK, "1.0.0-fry.1", true));
        put(path.join(r.fork, "package-lock.json"), lock(FORK, "1.0.0-fry.1"));
        git(r.fork, "commit", "-qam", "fork identity");
        git(r.up, "rm", "-q", file);
        git(r.up, "commit", "-qm", `upstream drops ${file}`);
        expectConflict(r, sync(r), [file]);
      },
    );

    it("upstream deletes package-lock.json while package.json conflicts too: both are reported", () => {
      const r = repos("up-deletes-lock-and-edits-pkg");
      put(path.join(r.fork, "package.json"), pkg(FORK, "1.0.0-fry.1", true));
      put(path.join(r.fork, "package-lock.json"), lock(FORK, "1.0.0-fry.1"));
      git(r.fork, "commit", "-qam", "fork identity");
      put(path.join(r.up, "package.json"), pkg("esp-web-tools", "10.0.1"));
      git(r.up, "rm", "-q", "package-lock.json");
      git(r.up, "commit", "-qam", "upstream: new package.json, no lock");
      expectConflict(r, sync(r), ["package-lock.json", "package.json"]);
    });

    it("the fork deletes package-lock.json that upstream modified: conflict=true, the file is not resurrected", () => {
      const r = repos("fork-deletes-lock");
      git(r.fork, "rm", "-q", "package-lock.json");
      git(r.fork, "commit", "-qm", "fork drops the lock");
      put(
        path.join(r.up, "package-lock.json"),
        lock("esp-web-tools", "10.0.1"),
      );
      git(r.up, "commit", "-qam", "upstream lock bump");
      const s = sync(r);
      expectConflict(r, s, ["package-lock.json"]);
      expect(existsSync(path.join(r.fork, "package-lock.json"))).toBe(false);
    });

    it("a lock that upstream deleted and the fork did not touch is simply deleted (no conflict)", () => {
      const r = repos("up-deletes-untouched-lock");
      put(path.join(r.fork, "README.md"), "fork readme\n");
      git(r.fork, "commit", "-qam", "fork readme only");
      git(r.up, "rm", "-q", "package-lock.json");
      git(r.up, "commit", "-qm", "upstream drops the lock");
      const s = sync(r);
      expect(s.status, s.stderr).toBe(0);
      expect(s.out).toContain("conflict=false");
      expect(existsSync(path.join(r.fork, "package-lock.json"))).toBe(false);
    });
  });

  it("a failure while resolving the package files (upstream's package.json is not JSON) is conflict=true, not a crash", () => {
    const r = repos("bad-json");
    put(path.join(r.fork, "package.json"), pkg(FORK, "1.0.0-fry.1", true));
    git(r.fork, "commit", "-qam", "fork identity");
    put(path.join(r.up, "package.json"), "{ not json\n");
    git(r.up, "commit", "-qam", "upstream breaks package.json");
    expectConflict(r, sync(r), ["package.json"]);
  });

  it("a workflow file that upstream deleted and the fork modified keeps the fork's file and is listed as a deletion", () => {
    const r = repos("workflow-modify-delete");
    put(
      path.join(r.fork, ".github/workflows/ci.yml"),
      ci('    if: github.repository == "fry"\n'),
    );
    git(r.fork, "commit", "-qam", "guarded ci");
    git(r.up, "rm", "-q", ".github/workflows/ci.yml");
    git(r.up, "commit", "-qm", "upstream drops ci");
    const s = sync(r);
    expect(s.status, s.stderr).toBe(0);
    expect(s.out).toContain("conflict=false");
    expect(read(path.join(r.fork, ".github/workflows/ci.yml"))).toContain(
      'github.repository == "fry"',
    );
    expect(read(path.join(s.temp, "workflow-changes.txt"))).toMatch(
      /^D\t.*ci\.yml\n$/,
    );
    expect(git(r.fork, "status", "--porcelain")).toBe("");
  });
});

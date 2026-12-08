import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { credentialPath, hookGroup, judgeCommandEnv, upgradeCheckout } from "../src/install";

let root: string;
let cwd: string;
let env: NodeJS.ProcessEnv;
const installer = join(import.meta.dir, "../src/install.ts");

test("project config-directory symlinks refuse preview and apply without crossing scope", () => {
  const project = join(root, "untrusted project");
  const outside = join(root, "other scope");
  mkdirSync(project);
  mkdirSync(outside);
  symlinkSync(outside, join(project, ".claude"));
  const config = join(outside, "settings.json");
  writeFileSync(config, "{}");
  for (const apply of [false, true]) {
    const run = spawnSync(process.execPath, [installer, "--project", project, ...(apply ? ["--apply"] : [])], {
      env: { PATH: process.env.PATH, HOME: root, TYPESAFE_API_KEY: "dummy" },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("is a symlink");
    expect(readFileSync(config, "utf8")).toBe("{}");
  }
  expect(readdirSync(outside)).toEqual(["settings.json"]);
});

test("relocated custom checkouts remove all old provider edits and rechecks", () => {
  const project = join(root, "project");
  mkdirSync(join(project, ".claude"), { recursive: true });
  const config = join(project, ".claude/settings.json");
  const oldMain = {
    type: "command",
    command: "JEV_LINT_PROVIDER=openai JEV_LINT_MODEL=gpt-6-luna bun '/tmp/renamed old/src/hook.ts'",
    statusMessage: "jev-lint",
    timeout: 15,
  };
  const oldRecheck = { type: "command", command: "JEV_LINT_PROVIDER=openai bun '/tmp/renamed old/src/recheck.ts'", timeout: 20 };
  writeFileSync(
    config,
    JSON.stringify({
      hooks: {
        PostToolUse: [{ hooks: [oldMain] }, { hooks: [oldMain] }],
        Stop: [{ hooks: [oldRecheck] }],
        SubagentStop: [{ hooks: [oldRecheck] }],
      },
    }),
  );
  const run = spawnSync(process.execPath, [installer, "--project", project, "--apply", "--no-recheck"], {
    env: { PATH: process.env.PATH, HOME: root, TYPESAFE_API_KEY: "dummy" },
    encoding: "utf8",
  });
  expect(run.status).toBe(0);
  const updated = JSON.parse(readFileSync(config, "utf8"));
  expect(updated.hooks.PostToolUse).toHaveLength(1);
  expect(updated.hooks.Stop).toBeUndefined();
  expect(updated.hooks.SubagentStop).toBeUndefined();
  expect(readFileSync(config, "utf8")).not.toContain("openai");
});
beforeEach(() => {
  root = realpathSync(mkdtempSync("/tmp/jev-install-path-"));
  cwd = process.cwd();
  env = { ...process.env };
  process.env.JEV_LINT_PROVIDER = "typesafe";
  delete process.env.JEV_LINT_MODEL;
});
afterEach(() => {
  process.chdir(cwd);
  process.env = env;
  rmSync(root, { recursive: true, force: true });
});

test("first-time --apply --skills links every documented user skill directory", () => {
  const home = join(root, "fresh-home");
  mkdirSync(home);
  const run = spawnSync(process.execPath, [installer, "--apply", "--skills"], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  expect(run.status).toBe(0);
  const skills = readdirSync(join(import.meta.dir, "../.agents/skills"));
  for (const dir of [".agents/skills", ".claude/skills", ".codex/skills"]) {
    for (const skill of skills) expect(lstatSync(join(home, dir, skill)).isSymbolicLink()).toBe(true);
    expect(run.stdout).toContain(`${join(home, dir, "jev-lint-setup")}: linked`);
  }
});

test("a symlinked shared skills parent skips only that location with a warning", () => {
  const home = join(root, "shared-symlink-home");
  const outside = join(root, "outside-agents");
  mkdirSync(home);
  mkdirSync(outside);
  symlinkSync(outside, join(home, ".agents"));
  const run = spawnSync(process.execPath, [installer, "--apply", "--skills"], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  expect(run.status).toBe(0);
  expect(run.stdout).toContain(
    `${join(home, ".agents/skills")}: skipped (symlinked install path; review its target before linking skills)`,
  );
  expect(existsSync(join(outside, "skills"))).toBe(false);
  expect(lstatSync(join(home, ".claude/skills/jev-lint-setup")).isSymbolicLink()).toBe(true);
  expect(lstatSync(join(home, ".codex/skills/jev-lint-setup")).isSymbolicLink()).toBe(true);
});

test("Codex missing-config instructions print pasteable TOML lines", () => {
  const home = join(root, "codex-home");
  mkdirSync(home);
  const run = spawnSync(process.execPath, [installer, "--apply", "--codex-only"], {
    env: { PATH: process.env.PATH, HOME: home, TYPESAFE_API_KEY: "dummy" },
    encoding: "utf8",
  });
  expect(run.status).toBe(0);
  expect(run.stdout).toContain(
    "Codex: ~/.codex/config.toml missing; add:\n  [features]\n  hooks = true\nCodex: the first run asks you to trust the hook",
  );
  expect(run.stdout).not.toContain("\\nhooks = true");

  const snippet = run.stdout.match(/missing; add:\n((?: {2}.+\n)+)Codex:/)?.[1];
  expect(snippet).toBe("  [features]\n  hooks = true\n");
  writeFileSync(join(home, ".codex/config.toml"), snippet ?? "");
  const rerun = spawnSync(process.execPath, [installer, "--apply", "--codex-only"], {
    env: { PATH: process.env.PATH, HOME: home, TYPESAFE_API_KEY: "dummy" },
    encoding: "utf8",
  });
  expect(rerun.status).toBe(0);
  expect(rerun.stdout).toContain("Codex hooks feature enabled");
});

test("shell commands preserve spaces, quotes and literal shell syntax in binary paths", () => {
  const binary = join(root, "bun folder 'quote' $(literal);", "bun");
  mkdirSync(join(binary, ".."), { recursive: true });
  writeFileSync(binary, `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o700 });
  const command = hookGroup("claude", { bun: binary }).hooks[0].command;
  const run = spawnSync("sh", ["-c", command], { encoding: "utf8" });
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout)).toEqual([join(import.meta.dir, "../src/hook.ts")]);
});

test.each(["typesafe", "cloudflare", "openai"])("%s credential command preserves symlink/.. and does not store secrets", (provider) => {
  const keyName =
    provider === "typesafe" ? "TYPESAFE_API_KEY_FILE" : provider === "cloudflare" ? "CLOUDFLARE_API_TOKEN_FILE" : "OPENAI_API_KEY_FILE";
  mkdirSync(join(root, "target/nested"), { recursive: true });
  symlinkSync(join(root, "target/nested"), join(root, "link"));
  writeFileSync(join(root, "target/key '$(literal)'"), "dummy-private", { mode: 0o600 });
  process.chdir(root);
  process.env.JEV_LINT_PROVIDER = provider;
  process.env.CLOUDFLARE_ACCOUNT_ID = "a".repeat(32);
  process.env[keyName] = "link/../key '$(literal)'";
  const absolute = `${root}/link/../key '$(literal)'`;
  expect(credentialPath(process.env[keyName])).toBe(absolute);
  const command = judgeCommandEnv();
  const run = spawnSync("sh", ["-c", `${command} ${JSON.stringify(process.execPath)} -e 'console.log(process.env.${keyName})'`], {
    cwd: "/tmp",
    encoding: "utf8",
  });
  expect(run.status).toBe(0);
  expect(run.stdout.trim()).toBe(absolute);
  expect(readFileSync(run.stdout.trim(), "utf8")).toBe("dummy-private");
  expect(command).not.toContain("dummy-private");
});

test("local CLI preview writes nothing; apply backs up, preserves unrelated hooks and is idempotent", () => {
  const project = join(root, "project 'quote' with spaces");
  mkdirSync(join(project, ".claude"), { recursive: true });
  const config = join(project, ".claude/settings.json");
  const original = JSON.stringify({ model: "user-choice", hooks: { Stop: [{ hooks: [{ type: "command", command: "user-hook" }] }] } });
  writeFileSync(config, original);
  const run = (apply = false) =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dir, "../src/setup.ts"),
        "--provider",
        "decisions",
        "--claude-only",
        "--project",
        project,
        ...(apply ? ["--apply"] : []),
      ],
      { env: { PATH: process.env.PATH, HOME: root, OPENAI_API_KEY: "dummy-private" }, encoding: "utf8" },
    );
  const preview = run();
  expect(preview.status).toBe(0);
  expect(preview.stdout).toContain("no model request");
  expect(preview.stdout).not.toContain("dummy-private");
  expect(readFileSync(config, "utf8")).toBe(original);
  expect(run(true).status).toBe(0);
  const backups = () => readdirSync(join(project, ".claude")).filter((name) => name.includes("bak-jev-lint"));
  expect(backups()).toHaveLength(1);
  expect(readFileSync(join(project, ".claude", backups()[0]), "utf8")).toBe(original);
  const installed = readFileSync(config, "utf8");
  expect(JSON.parse(installed).model).toBe("user-choice");
  expect(installed).toContain("user-hook");
  expect(installed).toContain("JEV_LINT_PROVIDER=openai");
  expect(installed).not.toContain("dummy-private");
  expect(run(true).status).toBe(0);
  expect(readFileSync(config, "utf8")).toBe(installed);
  expect(backups()).toHaveLength(1);
  expect(existsSync(join(root, ".codex/hooks.json"))).toBe(false);
});

test("a checkout with spaces and apostrophes has recognised, idempotent quoted hook paths", () => {
  const checkout = join(root, "custom checkout 'name'");
  mkdirSync(join(checkout, "src"), { recursive: true });
  for (const file of ["install.ts", "jev.ts", "decisions.ts", "requestDeadline.ts"])
    copyFileSync(join(import.meta.dir, "../src", file), join(checkout, "src", file));
  const probe = `import { hookGroup, isJevLint, mergeHook, recheckGroup, installedMode } from ${JSON.stringify(join(checkout, "src/install.ts"))};
    const group = hookGroup("claude", {bun:"/usr/bin/bun"});
    const config = mergeHook({}, group).config;
    console.log(JSON.stringify({recognised: isJevLint(group.hooks[0]), action: mergeHook(config,group).action,
      installed: installedMode(config).installed, command: group.hooks[0].command, recheck: recheckGroup().hooks[0].command}));`;
  const run = spawnSync(process.execPath, ["--eval", probe], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  expect(run.status).toBe(0);
  const result = JSON.parse(run.stdout);
  expect(result).toMatchObject({ recognised: true, action: "unchanged", installed: true });
  expect(result.command).toContain("custom checkout");
  expect(result.recheck).toContain("custom checkout");
});

test("relative project symlink/.. paths reach the filesystem target rather than a lexical sibling", () => {
  mkdirSync(join(root, "target/nested"), { recursive: true });
  symlinkSync(join(root, "target/nested"), join(root, "link"));
  const run = spawnSync(process.execPath, [installer, "--project", "link/..", "--apply"], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, TYPESAFE_API_KEY: "dummy-private" },
    encoding: "utf8",
  });
  expect(run.status).toBe(0);
  expect(existsSync(join(root, "target/.claude/settings.json"))).toBe(true);
  expect(existsSync(join(root, ".claude/settings.json"))).toBe(false);
});

test("applying to a symlink config refuses without modifying the target or creating backups", () => {
  mkdirSync(join(root, "project/.claude"), { recursive: true });
  const target = join(root, "user-settings.json");
  writeFileSync(target, "{}");
  symlinkSync(target, join(root, "project/.claude/settings.json"));
  const run = spawnSync(process.execPath, [installer, "--project", join(root, "project"), "--apply"], {
    env: { PATH: process.env.PATH, HOME: root, TYPESAFE_API_KEY: "dummy-private" },
    encoding: "utf8",
  });
  expect(run.status).not.toBe(0);
  expect(run.stderr).toContain("is a symlink");
  expect(readFileSync(target, "utf8")).toBe("{}");
  expect(readdirSync(join(root, "project/.claude"))).toEqual(["settings.json"]);
});

test("--no-recheck removes old provider rechecks without removing unrelated Stop hooks", () => {
  const project = join(root, "project");
  mkdirSync(join(project, ".claude"), { recursive: true });
  const config = join(project, ".claude/settings.json");
  const run = (provider: string, ...args: string[]) =>
    spawnSync(process.execPath, [installer, "--project", project, "--apply", ...args], {
      env: { PATH: process.env.PATH, HOME: root, JEV_LINT_PROVIDER: provider, TYPESAFE_API_KEY: "dummy", OPENAI_API_KEY: "dummy" },
      encoding: "utf8",
    });
  expect(run("typesafe").status).toBe(0);
  const parsed = JSON.parse(readFileSync(config, "utf8"));
  parsed.hooks.Stop.push({ hooks: [{ type: "command", command: "user-stop" }] });
  writeFileSync(config, JSON.stringify(parsed));
  expect(run("openai", "--no-recheck").status).toBe(0);
  const updated = JSON.parse(readFileSync(config, "utf8"));
  expect(updated.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "user-stop" }] }]);
  expect(updated.hooks.SubagentStop).toBeUndefined();
  expect(updated.hooks.PostToolUse[0].hooks[0].command).toContain("JEV_LINT_PROVIDER=openai");
});

type UpgradeFixture = { user: string; seed: string; bun: string; argsLog: string };

const baseUpgradeLock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "fixture",
      "devDependencies": {
        "is-number": "^7.0.0",
      },
    },
  },
  "packages": {
    "is-number": ["is-number@7.0.0", "", {}, "sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng=="],
  }
}
`;
const migratedUpgradeLock = baseUpgradeLock.replace('  "lockfileVersion": 1,\n', '  "lockfileVersion": 1,\n  "configVersion": 0,\n');

function git(cwd: string, ...args: string[]) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim()}`);
  return run;
}

function commitAll(cwd: string, message: string) {
  git(cwd, "add", ".");
  git(cwd, "-c", "user.name=Jev Test", "-c", "user.email=jev@example.com", "commit", "-m", message);
}

function upgradeLockfileFixture(): UpgradeFixture {
  const upstream = join(root, "upstream.git");
  const seed = join(root, "seed");
  const user = join(root, "user");
  mkdirSync(seed);
  git(root, "init", "--bare", "-b", "main", upstream);
  git(seed, "init", "-b", "main");
  writeFileSync(
    join(seed, "package.json"),
    '{"name":"fixture","version":"0.0.0","type":"module","devDependencies":{"is-number":"^7.0.0"}}\n',
  );
  writeFileSync(join(seed, "bun.lock"), baseUpgradeLock);
  commitAll(seed, "base before lockfile migration");
  git(seed, "remote", "add", "origin", upstream);
  git(seed, "push", "-u", "origin", "main");
  git(root, "clone", upstream, user);

  writeFileSync(join(user, "bun.lock"), migratedUpgradeLock);
  writeFileSync(join(seed, "bun.lock"), migratedUpgradeLock);
  commitAll(seed, "migrate bun lockfile");
  git(seed, "push");

  const argsLog = join(root, "bun-args.txt");
  const bun = join(root, "fake-bun");
  writeFileSync(bun, `#!/bin/sh\nprintf '%s\\n' "$@" > ${argsLog}\n`, { mode: 0o700 });
  return { user, seed, bun, argsLog };
}

test("--upgrade discards Bun's generated configVersion lockfile migration before pulling", () => {
  const fixture = upgradeLockfileFixture();
  const result = upgradeCheckout(fixture.user, fixture.bun);
  expect(result).toContain("Bun-generated bun.lock migration");
  expect(git(fixture.user, "rev-parse", "HEAD").stdout.trim()).toBe(git(fixture.seed, "rev-parse", "HEAD").stdout.trim());
  expect(git(fixture.user, "status", "--short").stdout).toBe("");
  expect(readFileSync(join(fixture.user, "bun.lock"), "utf8")).toBe(migratedUpgradeLock);
  expect(readFileSync(fixture.argsLog, "utf8").trim().split("\n")).toEqual(["install", "--frozen-lockfile", "--silent"]);
});

test("--upgrade leaves manual bun.lock edits in place", () => {
  const fixture = upgradeLockfileFixture();
  const manualLock = migratedUpgradeLock.replace("is-number@7.0.0", "is-number@7.0.1");
  writeFileSync(join(fixture.user, "bun.lock"), manualLock);
  expect(() => upgradeCheckout(fixture.user, fixture.bun)).toThrow("git pull failed");
  expect(readFileSync(join(fixture.user, "bun.lock"), "utf8")).toBe(manualLock);
});

test("--upgrade leaves a bun.lock executable-bit edit in place", () => {
  const fixture = upgradeLockfileFixture();
  const lock = join(fixture.user, "bun.lock");
  chmodSync(lock, 0o755);
  expect(() => upgradeCheckout(fixture.user, fixture.bun)).toThrow("git pull failed");
  expect(lstatSync(lock).mode & 0o111).not.toBe(0);
  expect(readFileSync(lock, "utf8")).toBe(migratedUpgradeLock);
});

test("--upgrade leaves a symlinked bun.lock in place", () => {
  const fixture = upgradeLockfileFixture();
  const target = join(root, "migrated-lock-target");
  const lock = join(fixture.user, "bun.lock");
  writeFileSync(target, migratedUpgradeLock);
  unlinkSync(lock);
  symlinkSync(target, lock);
  expect(() => upgradeCheckout(fixture.user, fixture.bun)).toThrow("git pull failed");
  expect(lstatSync(lock).isSymbolicLink()).toBe(true);
  expect(readFileSync(lock, "utf8")).toBe(migratedUpgradeLock);
});

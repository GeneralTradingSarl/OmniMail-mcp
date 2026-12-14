import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { VERSION } from "../src/version.js";

/** Run the CLI with no master key and an empty home, capturing stdout and stderr. */
async function run(argv: string[]) {
  const home = mkdtempSync(join(tmpdir(), "omnimail-cli-"));
  const saved = { home: process.env.OMNIMAIL_HOME, key: process.env.OMNIMAIL_MASTER_KEY, pass: process.env.OMNIMAIL_PASSPHRASE, code: process.exitCode };
  process.env.OMNIMAIL_HOME = home;
  delete process.env.OMNIMAIL_MASTER_KEY;
  delete process.env.OMNIMAIL_PASSPHRASE;
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  console.error = (...a: unknown[]) => { err.push(a.join(" ")); };
  let exitCode: number | undefined;
  try {
    process.exitCode = undefined;
    await main(argv);
    exitCode = process.exitCode as number | undefined;
  } finally {
    console.log = log;
    console.error = error;
    process.exitCode = saved.code;
    for (const [k, v] of [["OMNIMAIL_HOME", saved.home], ["OMNIMAIL_MASTER_KEY", saved.key], ["OMNIMAIL_PASSPHRASE", saved.pass]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  return { stdout: out.join("\n"), stderr: err.join("\n"), exitCode, homeFiles: readdirSync(home) };
}

test("cli: --version, -v and version print the package version and nothing else", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  for (const flag of ["--version", "-v", "version"]) {
    const r = await run([flag]);
    assert.equal(r.stdout, VERSION, flag);
    assert.equal(r.stdout, pkg.version, flag);
    assert.equal(r.exitCode, undefined, flag);
    assert.deepEqual(r.homeFiles, [], `${flag} opens no vault or database`);
  }
});

test("cli: help lists --version; an unknown command prints help and fails without asking for the master key", async () => {
  const help = await run(["--help"]);
  assert.match(help.stdout, /omnimail --version/);
  for (const argv of [["acount", "list"], ["config", "allow-sending", "on"], ["--verbose"]]) {
    const r = await run(argv);
    assert.equal(r.exitCode, 1, argv.join(" "));
    assert.match(r.stderr, new RegExp(`Unknown command: omnimail ${argv.join(" ")}`));
    assert.match(r.stdout, /omnimail account add-gmail/, "help is shown");
    assert.doesNotMatch(r.stderr, /master key/i);
    assert.deepEqual(r.homeFiles, [], "nothing was created in OMNIMAIL_HOME");
  }
});

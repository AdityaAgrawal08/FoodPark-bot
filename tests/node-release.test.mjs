import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compareSemver,
  determineUpdate,
  fetchReleaseDetails,
  main,
  normalizeVersion,
  parseSemver,
  readCurrentVersion,
  renderPrBody,
  selectLatestStable,
  updateRepoVersion,
} from "../scripts/node-release.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temp = mkdtempSync(join("/tmp/opencode", "fp-node-release-"));

function makeMockFetch({ version = "26.16.0", failGithub = false, failChecksums = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("api.github.com/repos/nodejs/node/releases/tags/")) {
      if (failGithub) {
        return { ok: false, status: 403, text: async () => "rate limited" };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            html_url: `https://github.com/nodejs/node/releases/tag/v${version}`,
            name: `Node.js v${version}`,
            tag_name: `v${version}`,
            published_at: "2026-12-20T00:00:00Z",
            prerelease: false,
            body: "## Notable Changes\n\n- Updated V8 and npm.\n- Security fixes.",
          }),
      };
    }
    if (url.includes("/en/blog/release/")) {
      return {
        ok: true,
        status: 200,
        text: async () => `
          <html><head>
            <title>Node.js v${version} Release</title>
            <meta name="description" content="Release details for Node.js v${version}">
          </head><body><article><h1>Node.js v${version}</h1>
          <p>This release includes reliability and security updates.</p>
          </article></body></html>`,
      };
    }
    if (url.includes("SHASUMS256.txt")) {
      if (failChecksums) {
        return { ok: false, status: 404, text: async () => "not found" };
      }
      const sha = "a".repeat(64);
      return {
        ok: true,
        status: 200,
        text: async () =>
          `${sha}  node-v${version}-linux-x64.tar.xz\n${"b".repeat(64)}  node-v${version}-darwin-arm64.tar.gz\n`,
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetchImpl, calls };
}

function copyRepoFiles(dest) {
  mkdirSync(dest, { recursive: true });
  for (const file of [
    ".nvmrc",
    "package.json",
    "foodpark.js",
    "bot.js",
    "README.md",
    ".env.example",
  ]) {
    copyFileSync(join(ROOT, file), join(dest, file));
  }
}

try {
  assert.deepEqual(parseSemver("v26.15.1"), [26, 15, 1]);
  assert.deepEqual(parseSemver("26.15.1"), [26, 15, 1]);
  assert.equal(parseSemver("v27.0.0-alpha.1"), null);
  assert.equal(normalizeVersion("v26.15.1"), "26.15.1");
  assert.ok(compareSemver("26.16.0", "26.15.1") > 0);
  assert.ok(compareSemver("26.15.1", "26.15.1") === 0);
  assert.ok(compareSemver("26.15.0", "26.15.1") < 0);

  const index = [
    { version: "v27.0.0-alpha.0.4.0", date: "2026-12-17", lts: false },
    { version: "v26.15.1", date: "2026-12-17", lts: "Lithium", npm: "12.1.0" },
    { version: "v26.15.0", date: "2026-12-07", lts: "Lithium", security: true },
  ];
  const selected = selectLatestStable(index);
  assert.equal(selected.version, "26.15.1");
  assert.equal(selected.entry.lts, "Lithium");
  assert.equal(
    selectLatestStable([...index, { version: "v27.0.0", date: "2026-12-18" }]).version,
    "27.0.0"
  );
  assert.equal(determineUpdate("26.15.1", index).update, false);
  const update = determineUpdate("26.15.0", index);
  assert.equal(update.update, true);
  assert.equal(update.latest, "26.15.1");

  // Release details are fetched from the internet sources and parsed.
  {
    const { fetchImpl, calls } = makeMockFetch();
    const details = await fetchReleaseDetails("26.16.0", {
      entry: index[1],
      fetchImpl,
      token: "",
    });
    assert.equal(details.github.body.includes("Notable Changes"), true);
    assert.equal(details.blog.title, "Node.js v26.16.0 Release");
    assert.equal(details.blog.description, "Release details for Node.js v26.16.0");
    assert.match(details.blog.text, /reliability and security/);
    assert.equal(details.checksums.count, 2);
    assert.equal(details.checksums.linuxX64Sha256, "a".repeat(64));
    assert.deepEqual(details.warnings, []);
    assert.equal(calls.length, 3);

    const body = renderPrBody({
      current: "26.15.1",
      version: "26.16.0",
      entry: index[1],
      details,
    });
    assert.match(body, /26\.15\.1/);
    assert.match(body, /26\.16\.0/);
    assert.match(body, /Notable Changes/);
    assert.match(body, /SHASUMS256\.txt/);
    assert.match(body, /github\.com\/nodejs\/node\/releases/);
    assert.match(body, /automation branch/);
  }

  // Fallback warnings are reported when optional detail sources fail.
  {
    const { fetchImpl } = makeMockFetch({ failGithub: true, failChecksums: true });
    const details = await fetchReleaseDetails("26.16.0", {
      entry: index[1],
      fetchImpl,
      token: "",
    });
    assert.equal(details.github, null);
    assert.equal(details.checksums, null);
    assert.equal(details.blog.title, "Node.js v26.16.0 Release");
    assert.equal(details.warnings.length, 2);
    const body = renderPrBody({
      current: "26.15.1",
      version: "26.16.0",
      entry: index[1],
      details,
    });
    assert.match(body, /Fetch notes/);
    assert.match(body, /reliability and security/);
  }

  // Repository version references are updated together.
  const repoCopy = join(temp, "repo");
  copyRepoFiles(repoCopy);
  const current = readCurrentVersion(repoCopy);
  const parsed = parseSemver(current);
  const nextVersion = `${parsed[0]}.${parsed[1] + 1}.0`;
  const updated = updateRepoVersion({
    root: repoCopy,
    version: nextVersion,
    current,
  });
  assert.deepEqual([...updated.changedFiles].sort(), [
    ".env.example",
    ".nvmrc",
    "README.md",
    "bot.js",
    "foodpark.js",
    "package.json",
  ]);
  assert.equal(readFileSync(join(repoCopy, ".nvmrc"), "utf8").trim(), nextVersion);
  assert.match(
    readFileSync(join(repoCopy, "package.json"), "utf8"),
    new RegExp(`"node": ">=${nextVersion}"`)
  );
  assert.match(
    readFileSync(join(repoCopy, "foodpark.js"), "utf8"),
    new RegExp(`MIN_NODE_VERSION = "${nextVersion}"`)
  );
  assert.match(
    readFileSync(join(repoCopy, "bot.js"), "utf8"),
    new RegExp(`Node\\.js ${nextVersion}\\+`)
  );
  assert.match(
    readFileSync(join(repoCopy, "README.md"), "utf8"),
    new RegExp(`Node\\.js \\*\\*${nextVersion} or newer\\*\\*`)
  );
  assert.match(
    readFileSync(join(repoCopy, ".env.example"), "utf8"),
    new RegExp(`Requires Node\\.js ${nextVersion} or newer`)
  );
  for (const file of [
    ".nvmrc",
    "package.json",
    "foodpark.js",
    "bot.js",
    "README.md",
    ".env.example",
  ]) {
    assert.equal(
      readFileSync(join(repoCopy, file), "utf8").includes(current),
      false,
      `${file} still contains previous version`
    );
  }

  // Full CLI flow with a local index and mocked network details.
  const cliRepo = join(temp, "cli-repo");
  copyRepoFiles(cliRepo);
  const cliVersion = "26.99.0";
  const indexFile = join(temp, "index.json");
  writeFileSync(
    indexFile,
    JSON.stringify([
      {
        version: `v${cliVersion}`,
        date: "2026-12-20",
        lts: "Lithium",
        security: false,
        npm: "12.9.0",
        files: ["linux-x64", "headers"],
      },
      ...index,
    ])
  );
  const bodyFile = join(temp, "pr-body.md");
  const outputFile = join(temp, "github-output.txt");
  const { fetchImpl } = makeMockFetch({ version: cliVersion });
  const result = await main(
    [
      "--root",
      cliRepo,
      "--index-file",
      indexFile,
      "--apply",
      "--body-file",
      bodyFile,
      "--github-output",
      outputFile,
    ],
    { fetchImpl, env: {} }
  );
  assert.equal(result.update, true);
  assert.equal(result.outputs.version, cliVersion);
  assert.equal(result.outputs.branch, `automation/node-v${cliVersion}`);
  assert.equal(existsSync(bodyFile), true);
  assert.match(readFileSync(bodyFile, "utf8"), /26\.99\.0/);
  const outputs = readFileSync(outputFile, "utf8");
  assert.match(outputs, /update=true/);
  assert.match(outputs, new RegExp(`version=${cliVersion}`));
  assert.match(readFileSync(join(cliRepo, ".nvmrc"), "utf8"), /26\.99\.0/);

  // Re-running against the same latest release does not propose an update.
  const noUpdateOutput = join(temp, "no-update-output.txt");
  const noUpdate = await main(
    [
      "--root",
      cliRepo,
      "--index-file",
      indexFile,
      "--github-output",
      noUpdateOutput,
    ],
    { fetchImpl, env: {} }
  );
  assert.equal(noUpdate.update, false);
  assert.match(readFileSync(noUpdateOutput, "utf8"), /update=false/);

  console.log("node release tests passed");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

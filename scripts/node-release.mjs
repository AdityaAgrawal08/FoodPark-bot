#!/usr/bin/env node
/**
 * Dependabot-style Node.js release updater.
 *
 * Reads the current pinned Node.js version from .nvmrc, checks the live
 * nodejs.org release index for a newer stable release, fetches release
 * metadata/notes/checksums from the internet, and can update all repository
 * version references. The GitHub Actions workflow commits the result to a
 * feature branch and opens a pull request; this script itself never pushes.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const NODE_INDEX_URL = "https://nodejs.org/dist/index.json";
export const USER_AGENT = "FoodPark-bot-node-release/1.0";
export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const UPDATED_FILES = [
  ".nvmrc",
  "package.json",
  "foodpark.js",
  "bot.js",
  "README.md",
  ".env.example",
];

export function parseSemver(version) {
  const match = String(version ?? "")
    .trim()
    .match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return null;
  return match.slice(1).map(Number);
}

export function normalizeVersion(version) {
  const parsed = parseSemver(version);
  if (!parsed) {
    throw new Error(`Invalid Node.js version "${version}". Expected X.Y.Z.`);
  }
  return parsed.join(".");
}

export function compareSemver(a, b) {
  const left = Array.isArray(a) ? a : parseSemver(a);
  const right = Array.isArray(b) ? b : parseSemver(b);
  if (!left || !right) {
    throw new Error(`Cannot compare invalid versions "${a}" and "${b}".`);
  }
  for (let i = 0; i < 3; i++) {
    if (left[i] > right[i]) return 1;
    if (left[i] < right[i]) return -1;
  }
  return 0;
}

export function selectLatestStable(entries) {
  if (!Array.isArray(entries)) {
    throw new Error("Node.js release index is not an array.");
  }
  let best = null;
  for (const entry of entries) {
    if (!entry || typeof entry.version !== "string") continue;
    // parseSemver rejects prerelease versions such as v27.0.0-alpha.1.
    const parsed = parseSemver(entry.version);
    if (!parsed) continue;
    if (!best || compareSemver(parsed, best.parsed) > 0) {
      best = { parsed, entry, version: parsed.join(".") };
    }
  }
  if (!best) {
    throw new Error("No stable Node.js release found in the release index.");
  }
  return { version: best.version, entry: best.entry };
}

export function determineUpdate(currentVersion, entries) {
  const current = normalizeVersion(currentVersion);
  const latest = selectLatestStable(entries);
  return {
    update: compareSemver(latest.version, current) > 0,
    current,
    latest: latest.version,
    entry: latest.entry,
  };
}

export function readCurrentVersion(root = DEFAULT_ROOT) {
  const nvmrc = join(root, ".nvmrc");
  if (existsSync(nvmrc)) {
    const raw = readFileSync(nvmrc, "utf8").trim();
    if (raw) return normalizeVersion(raw);
  }
  const packagePath = join(root, "package.json");
  if (existsSync(packagePath)) {
    const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
    const range = String(pkg?.engines?.node ?? "");
    const match = range.match(/(\d+\.\d+\.\d+)/);
    if (match) return normalizeVersion(match[1]);
  }
  throw new Error(`Could not find the current Node.js version in ${root}.`);
}

function timeoutSignal(timeoutMs) {
  return typeof AbortSignal?.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
}

async function fetchText(fetchImpl, url, { headers = {}, timeoutMs = 20_000 } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("No fetch implementation is available.");
  }
  const response = await fetchImpl(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "*/*", ...headers },
    signal: timeoutSignal(timeoutMs),
  });
  if (!response?.ok) {
    throw new Error(`HTTP ${response?.status ?? "error"} from ${url}`);
  }
  return response.text();
}

export async function fetchNodeIndex({ fetchImpl = globalThis.fetch, timeoutMs = 20_000 } = {}) {
  const text = await fetchText(fetchImpl, NODE_INDEX_URL, {
    headers: { Accept: "application/json" },
    timeoutMs,
  });
  const data = JSON.parse(text);
  if (!Array.isArray(data)) {
    throw new Error(`Unexpected response from ${NODE_INDEX_URL}.`);
  }
  return data;
}

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function stripHtml(html) {
  return decodeHtmlEntities(
    String(html)
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

function extractMetaDescription(html) {
  const metas = String(html).match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metas) {
    if (!/(?:name|property)\s*=\s*["'](?:description|og:description)["']/i.test(tag)) {
      continue;
    }
    const content = tag.match(/content\s*=\s*["']([^"']*)["']/i);
    if (content?.[1]) return decodeHtmlEntities(content[1]).trim();
  }
  return "";
}

function extractTitle(html) {
  const match = String(html).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match ? stripHtml(match[1]) : "";
}

function extractBlogText(html) {
  const raw = String(html);
  const article =
    raw.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) ??
    raw.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  return stripHtml(article ? article[1] : raw).slice(0, 4000);
}

async function fetchGithubRelease(version, { fetchImpl, token, timeoutMs }) {
  const url = `https://api.github.com/repos/nodejs/node/releases/tags/v${version}`;
  const headers = { Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const text = await fetchText(fetchImpl, url, { headers, timeoutMs });
  const data = JSON.parse(text);
  return {
    url,
    htmlUrl: data?.html_url ?? null,
    name: data?.name ?? null,
    tagName: data?.tag_name ?? `v${version}`,
    publishedAt: data?.published_at ?? null,
    prerelease: Boolean(data?.prerelease),
    body: typeof data?.body === "string" ? data.body.trim() : "",
  };
}

async function fetchNodeBlog(version, { fetchImpl, timeoutMs }) {
  const url = `https://nodejs.org/en/blog/release/v${version}`;
  const html = await fetchText(fetchImpl, url, { timeoutMs });
  return {
    url,
    title: extractTitle(html),
    description: extractMetaDescription(html),
    text: extractBlogText(html),
  };
}

async function fetchChecksums(version, { fetchImpl, timeoutMs }) {
  const url = `https://nodejs.org/dist/v${version}/SHASUMS256.txt`;
  const text = await fetchText(fetchImpl, url, { timeoutMs });
  let count = 0;
  let linuxX64Sha256 = null;
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+(.+)$/);
    if (!match) continue;
    count += 1;
    if (match[2].trim() === `node-v${version}-linux-x64.tar.xz`) {
      linuxX64Sha256 = match[1].toLowerCase();
    }
  }
  return { url, count, linuxX64Sha256 };
}

export async function fetchReleaseDetails(
  version,
  {
    entry = null,
    fetchImpl = globalThis.fetch,
    token = process.env.GITHUB_TOKEN,
    timeoutMs = 20_000,
  } = {}
) {
  const normalized = normalizeVersion(version);
  const warnings = [];
  const options = { fetchImpl, timeoutMs };

  const [github, blog, checksums] = await Promise.all([
    fetchGithubRelease(normalized, { ...options, token }).catch((err) => {
      warnings.push(`GitHub release notes unavailable: ${err.message}`);
      return null;
    }),
    fetchNodeBlog(normalized, options).catch((err) => {
      warnings.push(`Node.js release blog unavailable: ${err.message}`);
      return null;
    }),
    fetchChecksums(normalized, options).catch((err) => {
      warnings.push(`Node.js checksums unavailable: ${err.message}`);
      return null;
    }),
  ]);

  const indexEntry = entry
    ? {
        version: entry.version,
        date: entry.date ?? null,
        lts: entry.lts ?? false,
        security: Boolean(entry.security),
        npm: entry.npm ?? null,
        v8: entry.v8 ?? null,
        files: Array.isArray(entry.files) ? entry.files : [],
      }
    : null;

  return {
    version: normalized,
    indexEntry,
    github,
    blog,
    checksums,
    warnings,
  };
}

function truncate(text, maxLength) {
  const value = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}\n\n…(truncated; see the linked release page for the full notes)`;
}

export function renderPrBody({ current, version, entry = null, details }) {
  const currentVersion = normalizeVersion(current);
  const nextVersion = normalizeVersion(version);
  const lines = [
    `## Node.js v${nextVersion} release`,
    "",
    `This automated update moves the project minimum Node.js version from \`v${currentVersion}\` to \`v${nextVersion}\`.`,
    "",
    "### Fetched release details",
    "",
  ];

  const facts = [];
  facts.push(`- Previous version: \`v${currentVersion}\``);
  facts.push(`- New version: \`v${nextVersion}\``);
  if (entry?.date) facts.push(`- Release date: ${entry.date}`);
  if (entry?.lts) facts.push(`- LTS line: ${entry.lts}`);
  if (entry && Object.hasOwn(entry, "security")) {
    facts.push(`- Security release: ${entry.security ? "yes" : "no"}`);
  }
  if (entry?.npm) facts.push(`- Bundled npm: \`${entry.npm}\``);
  if (details?.github?.htmlUrl) {
    facts.push(`- GitHub release notes: ${details.github.htmlUrl}`);
  }
  if (details?.blog?.url) {
    facts.push(`- Node.js release blog: ${details.blog.url}`);
  }
  if (details?.indexEntry?.date) {
    facts.push(`- Release index: ${NODE_INDEX_URL} (${details.indexEntry.date})`);
  }
  lines.push(...facts, "");

  const notes = details?.github?.body ?? "";
  const blogDescription = details?.blog?.description ?? "";
  const blogBody = details?.blog?.text ?? "";
  const blogText = [blogDescription, blogBody]
    .filter(Boolean)
    .filter(
      (part, index, all) =>
        all.indexOf(part) === index &&
        !(index > 0 && part.includes(all[0]))
    )
    .join("\n\n");
  if (notes) {
    lines.push("### Release notes", "", truncate(notes, 9000), "");
    if (details.github.htmlUrl) {
      lines.push(`Source: ${details.github.htmlUrl}`, "");
    }
  } else if (blogText) {
    lines.push(
      "### Release notes",
      "",
      details.blog?.title ? `**${details.blog.title}**` : "",
      "",
      truncate(blogText, 4000),
      ""
    );
    if (details.blog?.url) lines.push(`Source: ${details.blog.url}`, "");
  }

  if (details?.checksums) {
    lines.push("### Distribution checksums", "");
    lines.push(`- Source: ${details.checksums.url}`);
    lines.push(`- Artifacts listed: ${details.checksums.count}`);
    if (details.checksums.linuxX64Sha256) {
      lines.push(
        `- \`node-v${nextVersion}-linux-x64.tar.xz\` SHA-256: \`${details.checksums.linuxX64Sha256}\``
      );
    }
    if (details.indexEntry?.files?.length) {
      lines.push(`- Published artifacts in index: ${details.indexEntry.files.length}`);
    }
    lines.push("");
  }

  if (details?.warnings?.length) {
    lines.push("### Fetch notes", "");
    for (const warning of details.warnings) lines.push(`- ${warning}`);
    lines.push("");
  }

  lines.push(
    "### Updated files",
    "",
    "- `.nvmrc`",
    "- `package.json` (`engines.node`)",
    "- `foodpark.js` (`MIN_NODE_VERSION`)",
    "- `bot.js` header requirement comment",
    "- `README.md` Node.js requirements",
    "- `.env.example` Node.js requirement comment",
    "",
    "### Verification",
    "",
    `- The automation workflow runs \`npm test\` under Node.js \`v${nextVersion}\` before opening this PR.`,
    "- This PR was created on an automation branch; the base branch was not pushed to.",
    ""
  );

  return lines.filter((line, index, all) => !(line === "" && all[index - 1] === "")).join("\n");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceRequired(text, pattern, replacement, label) {
  if (!pattern.test(text)) {
    throw new Error(`Could not find the Node.js version reference in ${label}.`);
  }
  return text.replace(pattern, replacement);
}

export function updateRepoVersion({
  root = DEFAULT_ROOT,
  version,
  current = null,
}) {
  const next = normalizeVersion(version);
  const previous = current ? normalizeVersion(current) : null;

  if (previous && compareSemver(next, previous) === 0) {
    return { changedFiles: [] };
  }

  const changedFiles = [];
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  const write = (rel, before, after) => {
    if (after === before) return;
    writeFileSync(join(root, rel), after);
    changedFiles.push(rel);
  };

  // .nvmrc
  const nvmrcBefore = existsSync(join(root, ".nvmrc")) ? read(".nvmrc") : "";
  const nvmrcAfter = `${next}\n`;
  if (!existsSync(join(root, ".nvmrc"))) {
    writeFileSync(join(root, ".nvmrc"), nvmrcAfter);
    changedFiles.push(".nvmrc");
  } else {
    write(".nvmrc", nvmrcBefore, nvmrcAfter);
  }

  // package.json engines.node
  const pkgBefore = read("package.json");
  const pkgAfter = replaceRequired(
    pkgBefore,
    /("node"\s*:\s*">=)[^"]+(")/,
    `$1${next}$2`,
    "package.json"
  );
  JSON.parse(pkgAfter);
  write("package.json", pkgBefore, pkgAfter);

  // foodpark.js minimum runtime version
  const foodparkBefore = read("foodpark.js");
  const foodparkAfter = replaceRequired(
    foodparkBefore,
    /export const MIN_NODE_VERSION = "[^"]+";/,
    `export const MIN_NODE_VERSION = "${next}";`,
    "foodpark.js"
  );
  write("foodpark.js", foodparkBefore, foodparkAfter);

  // bot.js header/comment requirement
  const botBefore = read("bot.js");
  const botAfter = replaceRequired(
    botBefore,
    /Node\.js \d+\.\d+\.\d+\+/g,
    `Node.js ${next}+`,
    "bot.js"
  );
  write("bot.js", botBefore, botAfter);

  // README requirement lines
  const readmeBefore = read("README.md");
  let readmeAfter = replaceRequired(
    readmeBefore,
    /Node\.js \*\*\d+\.\d+\.\d+ or newer\*\*/g,
    `Node.js **${next} or newer**`,
    "README.md"
  );
  readmeAfter = replaceRequired(
    readmeAfter,
    /Node\.js \d+\.\d+\.\d+\+/g,
    `Node.js ${next}+`,
    "README.md"
  );
  write("README.md", readmeBefore, readmeAfter);

  // .env.example requirement comment
  const envBefore = read(".env.example");
  const envAfter = replaceRequired(
    envBefore,
    /Requires Node\.js \d+\.\d+\.\d+ or newer/,
    `Requires Node.js ${next} or newer`,
    ".env.example"
  );
  write(".env.example", envBefore, envAfter);

  if (previous) {
    const stale = new RegExp(`\\b${escapeRegExp(previous)}\\b`);
    for (const rel of UPDATED_FILES) {
      const path = join(root, rel);
      if (!existsSync(path)) continue;
      if (stale.test(read(rel))) {
        throw new Error(
          `Update left an old Node.js version (${previous}) in ${rel}.`
        );
      }
    }
  }

  return { changedFiles };
}

function writeGithubOutputs(path, outputs) {
  if (!path) return;
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const text = Object.entries(outputs)
    .map(([key, value]) => `${key}=${String(value).replace(/\r?\n/g, " ")}\n`)
    .join("");
  appendFileSync(path, text);
}

function parseCliArgs(argv) {
  const opts = {
    apply: false,
    bodyFile: null,
    githubOutput: null,
    current: null,
    indexFile: null,
    root: DEFAULT_ROOT,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--body-file") opts.bodyFile = argv[++i];
    else if (arg === "--github-output") opts.githubOutput = argv[++i];
    else if (arg === "--current") opts.current = argv[++i];
    else if (arg === "--index-file") opts.indexFile = argv[++i];
    else if (arg === "--root") opts.root = resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const HELP_TEXT = `Usage: node scripts/node-release.mjs [options]

Checks nodejs.org for a newer stable Node.js release.

Options:
  --apply                 Update repository version references
  --body-file <path>      Write the pull request body to this file
  --github-output <path>  Append update outputs for GitHub Actions
  --root <dir>            Repository root (default: current repo)
  --current <version>     Override current version (otherwise .nvmrc)
  --index-file <path>     Use a local Node.js index JSON instead of fetching
  -h, --help              Show this help

Branch pushing and pull request creation are done by the GitHub Actions
workflow; this script never pushes to any branch.
`;

export async function main(
  argv = process.argv.slice(2),
  { fetchImpl = globalThis.fetch, env = process.env } = {}
) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return { help: true };
  }

  const current = opts.current
    ? normalizeVersion(opts.current)
    : readCurrentVersion(opts.root);
  const index = opts.indexFile
    ? JSON.parse(readFileSync(opts.indexFile, "utf8"))
    : await fetchNodeIndex({ fetchImpl });
  const update = determineUpdate(current, index);

  if (!update.update) {
    const outputs = {
      update: "false",
      current: update.current,
      latest: update.latest,
      version: "",
      title: "",
      branch: "",
    };
    writeGithubOutputs(opts.githubOutput, outputs);
    console.log(
      `Node.js is up to date at v${update.current} (latest stable v${update.latest}).`
    );
    return { ...update, outputs };
  }

  const details = await fetchReleaseDetails(update.latest, {
    entry: update.entry,
    fetchImpl,
    token: env.GITHUB_TOKEN,
  });
  const body = renderPrBody({
    current: update.current,
    version: update.latest,
    entry: update.entry,
    details,
  });

  let changedFiles = [];
  if (opts.apply) {
    changedFiles = updateRepoVersion({
      root: opts.root,
      version: update.latest,
      current: update.current,
    }).changedFiles;
  }

  if (opts.bodyFile) {
    mkdirSync(dirname(resolve(opts.bodyFile)), { recursive: true });
    writeFileSync(opts.bodyFile, `${body}\n`);
  }

  const outputs = {
    update: "true",
    current: update.current,
    latest: update.latest,
    version: update.latest,
    title: `chore: update Node.js to v${update.latest}`,
    branch: `automation/node-v${update.latest}`,
    release_url: details.github?.htmlUrl ?? details.blog?.url ?? NODE_INDEX_URL,
    release_date: update.entry?.date ?? "",
    lts: update.entry?.lts || "",
    body_file: opts.bodyFile ?? "",
    changed_files: changedFiles.join(","),
  };
  writeGithubOutputs(opts.githubOutput, outputs);

  console.log(
    `Node.js update available: v${update.current} -> v${update.latest}` +
      (update.entry?.date ? ` (${update.entry.date})` : "") +
      (update.entry?.lts ? `, LTS ${update.entry.lts}` : "")
  );
  if (details.github?.htmlUrl) {
    console.log(`Release notes: ${details.github.htmlUrl}`);
  }
  if (opts.apply) {
    console.log(
      changedFiles.length
        ? `Updated: ${changedFiles.join(", ")}`
        : "No repository files changed."
    );
  } else {
    console.log("Dry check only; pass --apply to update repository files.");
  }
  if (opts.bodyFile) console.log(`PR body written to ${opts.bodyFile}`);

  return {
    ...update,
    details,
    body,
    outputs,
    changedFiles,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 1;
  });
}

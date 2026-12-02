import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { access, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const identifier = "com.oleafly.app.e2e";
const binary = process.env.OLEAFLY_E2E_APP_BINARY;
const author = process.env.OLEAFLY_REAL_DOCX;
const expectedHash = process.env.OLEAFLY_REAL_DOCX_SHA256;
const renderer = process.env.OLEAFLY_LIBREOFFICE ?? "/Applications/LibreOffice.app/Contents/MacOS/soffice";
const python = process.env.OLEAFLY_WORKBENCH_PYTHON ?? resolve(repository, "services/research-workbench/.venv/bin/python");
const liveTask = Boolean(process.env.OLEAFLY_DOCX_LIVE_URL);
const attributionRecovery = process.env.OLEAFLY_DOCX_ATTRIBUTION_RECOVERY === "1";
const fontLayout = process.env.OLEAFLY_DOCX_FONT_LAYOUT === "1";
const microsoftFontCache = fontLayout && process.env.OLEAFLY_DOCX_MICROSOFT_FONT_CACHE === "1";
const templateAcceptance = process.env.OLEAFLY_DOCX_TEMPLATE === "1";
const templateLive = process.env.OLEAFLY_WORD_TEMPLATE_LIVE === "1";
const manuscriptLive = process.env.OLEAFLY_WORD_MANUSCRIPT_LIVE === "1";
const interactionPerformance = process.env.OLEAFLY_WORD_INTERACTION_PERFORMANCE === "1";
const keepWorkspace = process.env.OLEAFLY_DOCX_KEEP_WORKSPACE === "1";
const candidateTimeoutMinutes = Number(process.env.OLEAFLY_WORD_FORMAT_CANDIDATE_TIMEOUT_MINUTES ?? 25);
if (!Number.isInteger(candidateTimeoutMinutes) || candidateTimeoutMinutes < 1) {
  throw new Error("OLEAFLY_WORD_FORMAT_CANDIDATE_TIMEOUT_MINUTES must be a positive integer.");
}
const templateInput = process.env.OLEAFLY_JOURNAL_TEMPLATE;
const templateInputHash = process.env.OLEAFLY_JOURNAL_TEMPLATE_SHA256;
const englishInput = process.env.OLEAFLY_NATIVE_DOCX_EN;
const englishInputHash = process.env.OLEAFLY_NATIVE_DOCX_EN_SHA256;
const chineseInput = process.env.OLEAFLY_NATIVE_DOCX_ZH;
const chineseInputHash = process.env.OLEAFLY_NATIVE_DOCX_ZH_SHA256;
const fontPackages = templateAcceptance || microsoftFontCache ? process.env.OLEAFLY_FONT_SOURCE_EVIDENCE : undefined;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const exists = async (path) => lstat(path).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });

async function fileSha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function liveRelayRoute(upstream) {
  const basePath = upstream.pathname.replace(/\/$/, "");
  const requestPath = `${basePath}/chat/completions`;
  return { basePath, requestPath, upstreamUrl: new URL(requestPath, upstream.origin) };
}

export async function startLiveRelay(upstream, wire, forwarded) {
  const route = liveRelayRoute(upstream);
  const relay = createServer((request, response) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const entry = { path: request.url, startedAt: new Date().toISOString() };
      if (body.length) {
        try {
          const value = JSON.parse(body.toString());
          entry.model = value.model;
          entry.reasoningEffort = value.reasoning_effort ?? value.reasoning?.effort;
          entry.tools = (value.tools ?? []).map(tool => tool.function?.name ?? tool.name);
          entry.messages = value.messages?.length;
        } catch {
          entry.metadataError = "Request metadata was not valid JSON.";
        }
      }
      wire.push(entry);
      if (request.method !== "POST" || request.url !== route.requestPath) {
        entry.status = request.url === route.requestPath ? 405 : 404;
        response.writeHead(entry.status, entry.status === 405 ? { allow: "POST" } : {});
        response.end();
        return;
      }
      const upstreamRequest = httpRequest(route.upstreamUrl, {
        method: "POST", headers: { ...request.headers, host: route.upstreamUrl.host },
      }, incoming => {
        entry.status = incoming.statusCode;
        response.writeHead(incoming.statusCode, incoming.headers);
        let partial = "";
        const calledTools = new Map();
        incoming.on("data", chunk => {
          partial += chunk.toString();
          const lines = partial.split("\n");
          partial = lines.pop();
          for (const line of lines) {
            if (!line.startsWith("data: ") || line.trim() === "data: [DONE]") continue;
            try {
              const value = JSON.parse(line.slice(6));
              if (value.model) entry.returnedModel = value.model;
              if (value.usage) entry.usage = value.usage;
              for (const choice of value.choices ?? []) {
                for (const call of choice.delta?.tool_calls ?? []) {
                  const name = call.function?.name;
                  if (!name) continue;
                  const key = `${choice.index}:${call.index}`;
                  calledTools.set(key, (calledTools.get(key) ?? "") + name);
                }
              }
            } catch { /* Other SSE records are passed through unchanged. */ }
          }
        });
        incoming.on("end", () => {
          entry.finishedAt = new Date().toISOString();
          if (calledTools.size) entry.calledTools = [...calledTools.values()];
        });
        incoming.pipe(response);
      });
      forwarded.add(upstreamRequest);
      upstreamRequest.on("close", () => forwarded.delete(upstreamRequest));
      upstreamRequest.on("error", error => {
        entry.error = error.message;
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      response.on("close", () => { if (!response.writableFinished) upstreamRequest.destroy(); });
      upstreamRequest.end(body);
    });
  });
  await new Promise((accept, reject) => { relay.once("error", reject); relay.listen(0, "127.0.0.1", accept); });
  return { relay, baseURL: `http://127.0.0.1:${relay.address().port}${route.basePath}` };
}

async function main() {
process.chdir(repository);
if (templateLive && manuscriptLive) throw new Error("Choose title repair or whole-manuscript live acceptance.");
if ((templateLive || manuscriptLive) && (!templateAcceptance || !liveTask || attributionRecovery || fontLayout || interactionPerformance)) throw new Error("Word live acceptance needs template and live provider modes together.");
if (!templateLive && !manuscriptLive && [liveTask, attributionRecovery, fontLayout, templateAcceptance, interactionPerformance].filter(Boolean).length > 1) throw new Error("Choose one isolated DOCX acceptance mode.");
const liveUpstream = liveTask ? new URL(process.env.OLEAFLY_DOCX_LIVE_URL) : undefined;
if (liveUpstream && (liveUpstream.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(liveUpstream.hostname)
    || liveUpstream.username || liveUpstream.password || liveUpstream.search || liveUpstream.hash)) {
  throw new Error("The live DOCX acceptance requires a credential-free local HTTP provider URL.");
}
if (process.platform !== "darwin") throw new Error("This recovery acceptance runner currently supports packaged macOS Tauri apps only.");
if (!binary) throw new Error("Set OLEAFLY_E2E_APP_BINARY.");
if (microsoftFontCache && !fontPackages) {
  throw new Error("Set OLEAFLY_FONT_SOURCE_EVIDENCE for the explicit Microsoft package-cache scenario.");
}
if (fontLayout && process.env.OLEAFLY_FONT_SOURCE_EVIDENCE && !microsoftFontCache) {
  throw new Error("Microsoft package seeding in font mode requires OLEAFLY_DOCX_MICROSOFT_FONT_CACHE=1.");
}
if (fontLayout && author && !/^[a-f0-9]{64}$/.test(expectedHash ?? "")) {
  throw new Error("Set OLEAFLY_REAL_DOCX_SHA256 with OLEAFLY_REAL_DOCX.");
}
if (microsoftFontCache && !author) {
  throw new Error("The Microsoft package-cache scenario requires OLEAFLY_REAL_DOCX.");
}
if (templateAcceptance) {
  if (
    !templateInput ||
    !englishInput ||
    !chineseInput ||
    !/^[a-f0-9]{64}$/.test(templateInputHash ?? "") ||
    !/^[a-f0-9]{64}$/.test(englishInputHash ?? "") ||
    !/^[a-f0-9]{64}$/.test(chineseInputHash ?? "")
  ) {
    throw new Error("Set OLEAFLY_JOURNAL_TEMPLATE, OLEAFLY_NATIVE_DOCX_EN, OLEAFLY_NATIVE_DOCX_ZH and their exact lowercase SHA-256 values.");
  }
  if (!templateInput.toLowerCase().endsWith(".doc")) throw new Error("OLEAFLY_JOURNAL_TEMPLATE must name a legacy .doc file.");
} else if (!fontLayout && (!author || !/^[a-f0-9]{64}$/.test(expectedHash ?? ""))) {
  throw new Error("Set OLEAFLY_REAL_DOCX and its exact OLEAFLY_REAL_DOCX_SHA256.");
}
await Promise.all([
  access(binary),
  ...(templateAcceptance
    ? [access(templateInput), access(englishInput), access(chineseInput)]
    : fontLayout ? (author ? [access(author)] : []) : [access(author)]),
  ...(fontLayout && !author ? [] : [access(renderer)]),
  access(python),
]);
const runningApps = execFileSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8" }).split("\n");
for (const line of runningApps) {
  const executable = line.trim().replace(/^\d+\s+/, "");
  if (!executable.includes("/Contents/MacOS/")) continue;
  const plist = resolve(dirname(executable), "../Info.plist");
  if (!await exists(plist)) continue;
  let appIdentifier;
  try { appIdentifier = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", plist], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { continue; }
  if (appIdentifier === identifier) throw new Error("An E2E app is already running. Close that instance before isolated acceptance.");
}
const infoPlist = resolve(dirname(binary), "../Info.plist");
const bundledIdentifier = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", infoPlist], { encoding: "utf8" }).trim();
if (bundledIdentifier !== identifier) throw new Error(`Refusing app identifier ${bundledIdentifier}. Build with src-tauri/tauri.e2e.conf.json.`);
const binarySha256 = await fileSha256(binary);
const acceptanceInputs = templateAcceptance
  ? [
      { role: "template", path: resolve(templateInput), expectedHash: templateInputHash },
      { role: "english", path: resolve(englishInput), expectedHash: englishInputHash },
      { role: "chinese", path: resolve(chineseInput), expectedHash: chineseInputHash },
    ]
  : fontLayout ? (author ? [{ role: "author", path: resolve(author), expectedHash }] : []) : [{ role: "author", path: resolve(author), expectedHash }];
const inputHashes = async () => Promise.all(acceptanceInputs.map(async (input) => ({
  ...input,
  sha256: sha256(await readFile(input.path)),
})));
function assertInputsUnchanged(inputs) {
  for (const input of inputs) {
    if (input.sha256 !== input.expectedHash) {
      throw new Error(`${input.role} input SHA-256 changed: expected ${input.expectedHash}, found ${input.sha256}.`);
    }
  }
}
const initialInputs = await inputHashes();
assertInputsUnchanged(initialInputs);
if (templateAcceptance) {
  const signature = (await readFile(resolve(templateInput))).subarray(0, 8);
  if (!signature.equals(Buffer.from("d0cf11e0a1b11ae1", "hex"))) {
    throw new Error("The legacy template does not have a Compound File Binary signature.");
  }
}

const parent = resolve(manuscriptLive ? ".private/whole-manuscript" : interactionPerformance ? ".private/material-workspace/performance" : templateAcceptance ? ".private/journal-template-native" : fontLayout ? ".private/docx-font-layout" : liveTask ? ".private/docx-task-live" : attributionRecovery ? ".private/docx-task-recovery" : ".private/docx-recovery-native");
await mkdir(parent, { recursive: true });
const run = await mkdtemp(join(await realpath(parent), "run-"));
const work = join(run, "work");
const data = join(work, "data");
const receipt = join(run, "runner.json");
const keepReason = keepWorkspace ? "requested" : templateAcceptance && !manuscriptLive ? "template-evidence-in-library" : undefined;
const workspace = { path: work, keepReason, disposition: "retained" };
const socket = `/tmp/oleafly-docx-${process.pid}.sock`;
const lock = process.env.OLEAFLY_E2E_LOCK_DIR ?? "/tmp/oleafly-e2e-bridge.lock";
const webStores = [
  `Library/WebKit/${identifier}`,
  `Library/Caches/${identifier}`,
  `Library/HTTPStorages/${identifier}`,
  `Library/HTTPStorages/${identifier}.binarycookies`,
  `Library/Application Support/${identifier}`,
  `Library/Saved Application State/${identifier}.savedState`,
  `Library/Logs/${identifier}`,
].map((path) => join(homedir(), path));
const moves = [];
const lifecycle = [];
const interruption = new AbortController();
let app;
let appClosed;
let playwright;
let locked = false;
let outcome = "RUNNING";
let failure;
let relay;
let normalizedTemplate;
let finalInputs;
let reclaiming = false;
const wire = [];
const forwarded = new Set();

async function move(source, target) {
  await mkdir(dirname(target), { recursive: true });
  try { await rename(source, target); }
  catch (error) {
    if (error.code !== "EXDEV") throw error;
    const pending = `${target}.copying`;
    await cp(source, pending, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    await rename(pending, target);
    await rm(source, { recursive: true, force: true });
  }
}

async function record() {
  const pending = `${receipt}.tmp`;
  await writeFile(pending, JSON.stringify({
    outcome,
    failure,
    mode: manuscriptLive ? "word-manuscript-live" : interactionPerformance ? "interaction-performance" : templateAcceptance ? "journal-template-native" : fontLayout ? "font-layout" : liveTask ? "live-task" : attributionRecovery ? "attribution-recovery" : "recovery",
    inputs: [...(finalInputs ?? initialInputs), ...(normalizedTemplate ? [normalizedTemplate] : [])],
    ...(fontLayout ? {
      fontLayout: {
        realManuscript: Boolean(author),
        microsoftPackageCache: microsoftFontCache,
      },
    } : {}),
    ...(templateAcceptance || (fontLayout && !author) ? {} : { author, expectedHash }),
    binary,
    binarySha256,
    bundleIdentifier: bundledIdentifier,
    data,
    workspace,
    socket,
    ...(manuscriptLive ? {
      wordFormatCandidate: {
        timeoutMinutes: candidateTimeoutMinutes,
      },
    } : {}),
    lifecycle,
    webStorage: moves,
  }, null, 2), { mode: 0o600, flush: true });
  await rename(pending, receipt);
}

function noteFailure(error, context) {
  const detail = error instanceof Error ? error.stack ?? error.message : String(error);
  const message = context ? `${context}: ${detail}` : detail;
  failure = [failure, message].filter(Boolean).join("\n");
  outcome = "FAILED";
  console.error(message);
}

async function stopApp(signal, required = false) {
  const running = app?.pid && app.exitCode === null && app.signalCode === null;
  if (required && !running) throw new Error(`The app exited before the required ${signal} fault injection.`);
  if (!app) return;
  const { pid } = app;
  if (running) {
    lifecycle.push({ action: "signal", pid, signal, at: new Date().toISOString() });
    if (!app.kill(signal)) throw new Error(`Could not send ${signal} to owned app PID ${pid}.`);
  }
  const timeout = new AbortController();
  let result;
  try { result = await Promise.race([appClosed, delay(10_000, null, { signal: timeout.signal })]); }
  finally { timeout.abort(); }
  if (result === null) throw new Error(`Owned app PID ${pid} did not close after ${signal}.`);
  if (required && result.signal !== signal) throw new Error(`Owned app PID ${pid} exited without the requested ${signal}.`);
  lifecycle.push({ action: "exit", pid, ...result, at: new Date().toISOString() });
  app = undefined;
  await rm(socket, { force: true });
}

async function cleanup() {
  await stopApp("SIGKILL");
  if (relay) {
    for (const request of forwarded) request.destroy();
    relay.closeAllConnections();
    await new Promise(accept => relay.close(accept));
  }
  for (const entry of [...moves].reverse()) {
    try {
      const backupExists = await exists(entry.backup);
      const originalExists = await exists(entry.original);
      if (entry.existed && !backupExists) {
        if (entry.backedUp || !originalExists) throw new Error(`Missing WebKit backup: ${entry.backup}`);
      } else {
        if (originalExists) await move(entry.original, entry.after);
        if (backupExists) await move(entry.backup, entry.original);
      }
      if (await exists(entry.original) !== entry.existed || await exists(entry.backup)) {
        throw new Error(`WebKit storage did not return to its original location: ${entry.original}`);
      }
      entry.restored = true;
    } catch (error) { noteFailure(error, `Restoring ${entry.original}`); }
    try { await record(); }
    catch (error) { noteFailure(error, "Writing restore progress"); }
  }
  if (locked && moves.every((entry) => entry.restored)) {
    const owner = await readFile(join(lock, "owner"), "utf8");
    if (owner.trim() !== String(process.pid)) throw new Error(`E2E lock ownership changed: ${lock}`);
    await rm(lock, { recursive: true });
    locked = false;
  }
}

const bootSeed = {
  "oleafly.locale": "en",
  "oleafly.tours": JSON.stringify({ state: { schemaVersion: 1, enabled: false, tours: {} }, version: 1 }),
  "oleafly.latexTools": "1", "oleafly.openInTree": "0", "oleafly.appFontSize": "16",
  "oleafly.assistant-runtime.v1": JSON.stringify({ state: { runtime: "built-in" }, version: 0 }),
};
const templateOutput = templateAcceptance ? join(run, "template") : undefined;
const environment = {
  ...process.env,
  OLEAFLY_DATA_DIR: data,
  OLEAFLY_WORKBENCH_PYTHON: python,
  OLEAFLY_LIBREOFFICE: renderer,
  OLEAFLY_E2E_PRODUCTION: "1",
  OLEAFLY_DOCX_RECOVERY_RUN: run,
  ...(liveTask ? { OLEAFLY_DOCX_LIVE_RUN: run } : {}),
  ...(manuscriptLive ? {
    OLEAFLY_WORD_MANUSCRIPT_RUN: run,
    OLEAFLY_WORD_FORMAT_CANDIDATE_TIMEOUT_MINUTES: String(candidateTimeoutMinutes),
  } : {}),
  ...(templateAcceptance ? {
    OLEAFLY_TEMPLATE_NATIVE_ACCEPTANCE: "1",
    OLEAFLY_NATIVE_TEMPLATE_DOC: resolve(templateInput),
    OLEAFLY_NATIVE_DOCX_EN: resolve(englishInput),
    OLEAFLY_NATIVE_DOCX_ZH: resolve(chineseInput),
    OLEAFLY_NATIVE_TEMPLATE_OUTPUT: templateOutput,
  } : fontLayout ? {
    ...(author ? { OLEAFLY_REAL_DOCX: resolve(author), OLEAFLY_REAL_DOCX_SHA256: expectedHash } : {}),
    ...(microsoftFontCache ? { OLEAFLY_DOCX_MICROSOFT_FONT_CACHE: "1" } : {}),
  } : { OLEAFLY_REAL_DOCX: resolve(author) }),
  OLEAFLY_E2E_BOOT_LOCALSTORAGE: JSON.stringify(bootSeed),
  OLEAFLY_E2E_LAUNCH_LOCALSTORAGE: JSON.stringify({ "oleafly.liveCollaboration": "0", "oleafly.preview.detached.*": null }),
  TAURI_PLAYWRIGHT_SOCKET: socket,
};

async function startApp(stage) {
  await rm(socket, { force: true });
  interruption.signal.throwIfAborted();
  const log = createWriteStream(join(run, `${stage}-app.log`));
  app = spawn(binary, [], { cwd: repository, env: environment, stdio: ["ignore", "pipe", "pipe"] });
  app.stdout.pipe(log, { end: false });
  app.stderr.pipe(log, { end: false });
  appClosed = new Promise(accept => app.once("close", (code, signal) => {
    log.end();
    accept({ code, signal });
  }));
  let launchError;
  app.once("error", (error) => { launchError = error; });
  lifecycle.push({ action: "launch", pid: app.pid, stage, at: new Date().toISOString() });
  await record();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    interruption.signal.throwIfAborted();
    if (launchError) throw launchError;
    if (app.exitCode !== null || app.signalCode !== null) throw new Error(`Native app exited during ${stage}; see ${stage}-app.log.`);
    if (await exists(socket)) return;
    await delay(250, undefined, { signal: interruption.signal });
  }
  throw new Error(`Native bridge did not appear during ${stage}; see ${stage}-app.log.`);
}

async function runStage(stage) {
  await startApp(stage);
  interruption.signal.throwIfAborted();
  console.log(`docx-recovery: ${stage}, owned app PID ${app.pid}`);
  const log = createWriteStream(join(run, `${stage}-playwright.log`));
  const testResult = join(work, `${stage}-playwright.json`);
  const specifications = manuscriptLive
    ? ["e2e/tests/145-word-manuscript-live.spec.ts"]
    : interactionPerformance
    ? ["e2e/tests/144-word-interaction-performance.spec.ts"]
    : templateAcceptance
    ? ["e2e/tests/139-journal-template-native.spec.ts", "e2e/tests/140-docx-format-task.spec.ts", ...(templateLive ? ["e2e/tests/141-word-template-live.spec.ts"] : []), "e2e/tests/142-word-product-entry.spec.ts"]
    : fontLayout
      ? ["e2e/tests/131-docx-font-layout.spec.ts"]
      : liveTask
        ? ["e2e/tests/129-docx-task-live.spec.ts"]
        : attributionRecovery
          ? ["e2e/tests/130-docx-task-recovery.spec.ts"]
          : ["e2e/tests/127-docx-recovery.spec.ts"];
  const filter = templateAcceptance || liveTask || fontLayout || interactionPerformance ? [] : ["--grep", `${stage} native`];
  playwright = spawn(process.execPath, [
    "node_modules/@playwright/test/cli.js",
    "test",
    "-c",
    "e2e/playwright.config.ts",
    ...specifications,
    ...filter,
    "--retries=0",
    "--reporter=list,json",
    "--output",
    join(run, stage),
  ], {
    cwd: repository,
    env: { ...environment, OLEAFLY_DOCX_RECOVERY_STAGE: stage, PLAYWRIGHT_JSON_OUTPUT_FILE: testResult },
    stdio: ["ignore", "pipe", "pipe"],
  });
  playwright.stdout.pipe(process.stdout, { end: false });
  playwright.stderr.pipe(process.stderr, { end: false });
  playwright.stdout.pipe(log, { end: false });
  playwright.stderr.pipe(log, { end: false });
  const code = await new Promise((accept, reject) => {
    playwright.once("error", reject);
    playwright.once("close", accept);
  });
  log.end();
  playwright = undefined;
  interruption.signal.throwIfAborted();
  if (code !== 0) throw new Error(`${stage} failed with Playwright exit ${code}.`);
  const { stats } = JSON.parse(await readFile(testResult, "utf8"));
  if (!(stats.expected > 0)) throw new Error(`${stage} did not pass any tests.`);
  lifecycle.push({ action: "stage-passed", stage, testsPassed: stats.expected, testsSkipped: stats.skipped });
  if (manuscriptLive) {
    const reportPath = join(run, "word-manuscript-live-report.json");
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    if (report.outcome !== "PASSED") throw new Error(`Whole-manuscript evidence report did not pass: ${reportPath}`);
    const expected = Object.fromEntries(acceptanceInputs.map((input) => [input.role, input.expectedHash]));
    for (const role of ["template", "english", "chinese"]) {
      if (report.initialHashes?.[role] !== expected[role] || report.finalHashes?.[role] !== expected[role]) {
        throw new Error(`Whole-manuscript evidence ${role} hash differs from the runner input: ${reportPath}`);
      }
    }
    const normalizedPath = join(run, "word-manuscript-template-normalized.docx");
    const normalizedHash = sha256(await readFile(normalizedPath));
    if (report.normalizedTemplate?.sourceSha256 !== normalizedHash) {
      throw new Error(`Whole-manuscript normalized template hash differs from its retained bytes: ${reportPath}`);
    }
    normalizedTemplate = { role: "normalized_template", path: normalizedPath, expectedHash: normalizedHash };
    lifecycle.push({ action: "normalized-template-hash", sha256: normalizedHash, path: normalizedPath, at: new Date().toISOString() });
  } else if (templateAcceptance) {
    const templateRuns = (await readdir(templateOutput, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(templateOutput, entry.name))
      .sort();
    for (const templateRun of templateRuns) {
      const normalizedPath = join(templateRun, "normalized-template.docx");
      const reportPath = join(templateRun, "report.json");
      if (!await exists(normalizedPath) || !await exists(reportPath)) continue;
      const report = JSON.parse(await readFile(reportPath, "utf8"));
      if (report.outcome !== "PASSED") throw new Error(`Template evidence report did not pass: ${reportPath}`);
      const expected = Object.fromEntries(acceptanceInputs.map((input) => [input.role, input.expectedHash]));
      if (
        report.initialHashes?.template !== expected.template ||
        report.initialHashes?.english !== expected.english ||
        report.initialHashes?.chinese !== expected.chinese ||
        report.finalHashes?.template !== expected.template ||
        report.finalHashes?.english !== expected.english ||
        report.finalHashes?.chinese !== expected.chinese
      ) {
        throw new Error(`Template evidence hashes differ from the runner inputs: ${reportPath}`);
      }
      normalizedTemplate = {
        role: "normalized_template",
        path: normalizedPath,
        expectedHash: sha256(await readFile(normalizedPath)),
      };
      lifecycle.push({
        action: "normalized-template-hash",
        sha256: normalizedTemplate.expectedHash,
        path: normalizedPath,
        at: new Date().toISOString(),
      });
      break;
    }
    if (!normalizedTemplate) throw new Error(`Template acceptance did not retain normalized-template.docx under ${templateOutput}.`);
  }
  await stopApp("SIGKILL", true);
  await record();
}

const handleSignal = (signal) => {
  if (reclaiming) return;
  interruption.abort(new Error(`Runner received ${signal}`));
  if (playwright && playwright.exitCode === null && playwright.signalCode === null) playwright.kill("SIGTERM");
};
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, handleSignal);

try {
  await mkdir(lock);
  locked = true;
  await writeFile(join(lock, "owner"), `${process.pid}\n`);
  await mkdir(work);
  await mkdir(data);
  await writeFile(join(data, "config.json"), JSON.stringify({ ui_locale: "en", checkpoints_enabled: false }));
  if (fontPackages) {
    const catalog = JSON.parse(await readFile(resolve("src-tauri/resources/font-packs.json"), "utf8"));
    const packages = [...new Map(catalog.filter(pack => pack.package).map(pack => [pack.package.id, pack.package])).values()];
    const source = resolve(fontPackages);
    const cache = join(data, "assets", "font-packages");
    await mkdir(cache, { recursive: true });
    for (const pack of packages) {
      interruption.signal.throwIfAborted();
      const original = join(source, pack.name);
      const metadata = await stat(original);
      if (!metadata.isFile() || metadata.size !== pack.size) throw new Error(`Retained font package size or type differs from the catalog: ${pack.name}`);
      const archive = join(cache, `${pack.sha256}-${pack.name}`);
      await copyFile(original, archive, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of createReadStream(archive, { signal: interruption.signal })) {
        size += chunk.length;
        hash.update(chunk);
      }
      if (size !== pack.size || hash.digest("hex") !== pack.sha256) throw new Error(`Retained font package differs from the catalog: ${pack.name}`);
    }
    await writeFile(join(run, "font-package-seed.json"), JSON.stringify({ source, packages, scope: "Verified official packages in the isolated archive cache. The cache follows the workspace retention policy. This tests native package reuse and extraction, not a new network download." }, null, 2));
  }
  if (liveTask) {
    const started = await startLiveRelay(liveUpstream, wire, forwarded);
    relay = started.relay;
    environment.OLEAFLY_DOCX_LIVE_URL = started.baseURL;
  }
  for (const [index, original] of webStores.entries()) {
    interruption.signal.throwIfAborted();
    const entry = { original, backup: join(run, "webkit-before", String(index)), after: join(work, "webkit-after", String(index)), existed: await exists(original), backedUp: false, restored: false };
    moves.push(entry);
    await record();
    if (entry.existed) { await move(original, entry.backup); entry.backedUp = true; await record(); }
  }
  console.log(`docx-recovery: evidence ${run}, working state ${work}`);
  for (const stage of manuscriptLive
    ? ["whole-manuscript"]
    : interactionPerformance
    ? ["interaction-performance"]
    : templateAcceptance
    ? ["template-native"]
    : fontLayout
      ? ["font-layout"]
      : liveTask
        ? ["live-task"]
        : attributionRecovery
          ? ["prepare", "restore-save", "reconcile"]
          : ["prepare", "restore", "discard"]) await runStage(stage);
  const liveEffort = manuscriptLive ? "max" : "high";
  const liveModel = manuscriptLive ? (process.env.OLEAFLY_WORD_MANUSCRIPT_MODEL ?? "gpt/gpt-6.2-sol") : "gpt/gpt-6.1-sol";
  const returnedModelLabel = liveModel.split("/").at(-1);
  const completedLiveRequests = wire.filter(request => request.model === liveModel && request.reasoningEffort === liveEffort && request.status === 200 && request.finishedAt && request.returnedModel?.split("/").at(-1) === returnedModelLabel);
  if (liveTask && completedLiveRequests.length < (manuscriptLive ? 2 : 1)) {
    throw new Error(`The transparent relay did not verify at least ${manuscriptLive ? 2 : 1} completed ${liveModel} (${liveEffort}) request(s) with matching returned model labels.`);
  }
  if (manuscriptLive && !completedLiveRequests.some((request) => request.calledTools?.includes("create_docx_format_candidate"))) {
    throw new Error("The live model response did not call the Word candidate tool from ordinary chat.");
  }
} catch (error) {
  noteFailure(error);
} finally {
  try { await cleanup(); }
  catch (error) { noteFailure(error, "Stopping the run or restoring E2E storage"); }
  try {
    if (liveTask) await writeFile(join(run, "live-wire.json"), JSON.stringify({ upstream: liveUpstream.href, requests: wire }, null, 2));
  } catch (error) { noteFailure(error, "Writing live evidence"); }
  try {
    finalInputs = await inputHashes();
    for (const input of finalInputs) {
      lifecycle.push({
        action: "input-hash-after",
        role: input.role,
        path: input.path,
        sha256: input.sha256,
        at: new Date().toISOString(),
      });
    }
    assertInputsUnchanged(finalInputs);
    if (normalizedTemplate) {
      normalizedTemplate.sha256 = await fileSha256(normalizedTemplate.path);
      assertInputsUnchanged([normalizedTemplate]);
    }
    if (!failure && await fileSha256(binary) !== binarySha256) throw new Error("The packaged executable changed during acceptance.");
  } catch (error) { noteFailure(error, "Verifying retained inputs"); }

  if (!failure && !keepReason && !interruption.signal.aborted) {
    try {
      if (await realpath(work) !== work) throw new Error(`Working directory is no longer at its recorded path: ${work}`);
      workspace.disposition = "ready-to-reclaim";
    } catch (error) { noteFailure(error, "Verifying workspace for reclamation"); }
  }
  function retainAfterInterruption() {
    workspace.disposition = "retained";
    if (!failure?.includes(interruption.signal.reason.message)) noteFailure(interruption.signal.reason);
  }
  if (interruption.signal.aborted) retainAfterInterruption();
  if (!failure) outcome = "PASSED";
  let receiptUpdateFailed = false;
  try {
    await record();
    if (interruption.signal.aborted) {
      retainAfterInterruption();
      await record();
    } else if (workspace.disposition === "ready-to-reclaim") {
      reclaiming = true;
      try {
        await rm(work, { recursive: true });
        workspace.disposition = "reclaimed";
      } catch (error) {
        workspace.disposition = "reclaim-failed";
        workspace.error = String(error);
        console.error(`Could not reclaim ${work}: ${error}`);
      }
      try { await record(); }
      catch (error) {
        receiptUpdateFailed = true;
        console.error(`Acceptance passed; workspace ${workspace.disposition}, but could not update ${receipt}: ${error}`);
      }
    }
  } finally {
    for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, handleSignal);
  }
  if (interruption.signal.aborted) process.exitCode = 130;
  else if (outcome === "FAILED" || workspace.disposition === "reclaim-failed" || receiptUpdateFailed) process.exitCode = 1;
  console.log(`docx-recovery: ${outcome}, work ${workspace.disposition}, evidence ${run}`);
}
}

if (invokedDirectly) await main();

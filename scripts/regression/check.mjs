import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {randomBytes, randomUUID} from "node:crypto";
import {createWriteStream} from "node:fs";
import {copyFile, mkdir, mkdtemp, readFile, readdir, writeFile} from "node:fs/promises";
import {request as httpRequest} from "node:http";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";

const desktop = fileURLToPath(new URL("../../", import.meta.url));
const mobile = path.resolve(desktop, "../Time Tracker Moblie");
const backend = path.resolve(desktop, "../Time-Tracker-Backend");
const gradle = path.join(mobile, "src-tauri", "gen", "android");
const {identifier: androidPackage} = JSON.parse(await readFile(path.join(mobile, "src-tauri", "tauri.conf.json"), "utf8"));
const devPackage = `${androidPackage}.regression`;
const levels = ["fast", "basic", "default", "full-mobile", "full-server", "full-desktop", "full"];
const {values} = parseArgs({options: {
    level: {type: "string", default: "default"}, serial: {type: "string"}, help: {type: "boolean"},
}});
if (values.help) {
    console.log(`npm run test:regression -- --level <${levels.join("|")}> [--serial emulator-5554]`);
    process.exit(0);
}
assert(levels.includes(values.level), "Unknown test level");
const level = values.level;
const output = await mkdtemp(path.join(tmpdir(), "tt-regression-"));
const report = [];
const androidEnv = {TT_REGRESSION_ANDROID: "1"};
const npmCli = process.env.npm_execpath;
assert(npmCli, "Run this command through npm run test:regression");

function run(stage, executable, args, cwd, extraEnv = {}, timeout = 600_000) {
    return new Promise((resolve, reject) => {
        const log = createWriteStream(path.join(output, `${stage}.log`));
        const child = spawn(executable, args, {
            cwd, env: {...process.env, ...extraEnv}, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        });
        let tail = "";
        let timedOut = false;
        const append = chunk => {
            log.write(chunk);
            tail = (tail + chunk).slice(-48_000);
        };
        child.stdout.on("data", append);
        child.stderr.on("data", append);
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill();
        }, timeout);
        let startError;
        child.once("error", error => { startError = error; });
        child.once("close", (code, signal) => {
            clearTimeout(timer);
            log.end();
            if (startError) reject(startError);
            else if (timedOut) reject(new Error(`${stage} timed out`));
            else if (code !== 0) reject(new Error(`${stage} exited with ${code ?? signal}`));
            else resolve(tail);
        });
    });
}

class Blocked extends Error {}
async function stage(name, action, prerequisites = []) {
    const started = Date.now();
    try {
        const missing = prerequisites.filter(required => !report.some(entry => entry.name === required && entry.status === "passed"));
        if (missing.length) throw new Blocked(`Required stages did not pass: ${missing.join(", ")}`);
        await action();
        report.push({name, status: "passed", milliseconds: Date.now() - started});
    } catch (error) {
        report.push({name, status: error instanceof Blocked ? "blocked" : "failed",
            milliseconds: Date.now() - started, reason: error.message});
    }
    const result = report[report.length - 1];
    console.log(`${result.status} ${name}${result.reason ? ` — ${result.reason}` : ""}`);
    await writeFile(path.join(output, "summary.json"), JSON.stringify({level, report}, null, 2));
}

const npm = (name, cwd, script, extra = {}) => run(name, process.execPath, [npmCli, "run", script], cwd, extra);

async function jsonRequest(origin, endpoint, {method = "GET", token, device, data, status = 200} = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (device) headers["X-Device-UUID"] = device;
    if (data !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(origin + endpoint, {method, headers, body: data === undefined ? undefined : JSON.stringify(data),
        signal: AbortSignal.timeout(12_000), redirect: "error"});
    const body = await response.text();
    assert.equal(response.status, status, `${method} ${endpoint} returned ${response.status}`);
    if (!body) return null;
    if (status >= 400) return body;
    return response.headers.get("content-type")?.includes("json") ? JSON.parse(body) : body;
}

async function port() {
    const socket = createServer();
    await new Promise((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
    const number = socket.address().port;
    await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    return number;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const executableName = `Time-Tracker-Backend${process.platform === "win32" ? ".exe" : ""}`;
const binary = path.join(output, executableName);
const backendBuildCache = path.join(desktop, "private", "regression-build", "backend");

async function startServer(dir) {
    await mkdir(dir, {recursive: true});
    const listenPort = await port();
    const key = randomBytes(32).toString("hex");
    await writeFile(path.join(dir, "managed.json"), JSON.stringify({token: key, address: "127.0.0.1", port: listenPort}));
    const child = spawn(binary, ["--managed"], {cwd: dir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]});
    const log = createWriteStream(path.join(dir, "process.log"), {flags: "a"});
    child.stdout.on("data", data => log.write(data));
    child.stderr.on("data", data => log.write(data));
    let launchError;
    child.once("error", error => { launchError = error; });
    const closed = new Promise(resolve => child.once("close", () => { log.end(); resolve(); }));
    let admin;
    const address = `http://127.0.0.1:${listenPort}`;
    const stop = async () => {
        if (admin && child.exitCode === null) {
            try { await jsonRequest(admin, "/stop", {method: "POST", token: key, status: 204}); }
            catch { child.kill(); }
        } else if (child.exitCode === null) child.kill();
        const timer = setTimeout(() => child.kill(), 5000);
        await closed;
        clearTimeout(timer);
    };
    try {
        const deadline = Date.now() + 45_000;
        for (;;) {
            if (launchError) throw launchError;
            if (child.exitCode !== null) throw new Error("Disposable backend exited before readiness");
            try {
                const ready = JSON.parse(await readFile(path.join(dir, "ready.json"), "utf8"));
                assert(Number.isInteger(ready.admin_port));
                admin = `http://127.0.0.1:${ready.admin_port}`;
                await jsonRequest(admin, "/health", {token: key, status: 204});
                break;
            } catch (error) {
                if (Date.now() >= deadline) throw error;
                await delay(100);
            }
        }
        return {address, listenPort, stop,
            api: (endpoint, options) => jsonRequest(address, `/v1${endpoint}`, options),
            admin: (endpoint, options) => jsonRequest(admin, endpoint, {token: key, ...options}),
        };
    } catch (error) {
        await stop();
        throw error;
    }
}

async function onServer(name, callback) {
    const server = await startServer(path.join(output, name));
    try { return await callback(server); }
    finally { await server.stop(); }
}

async function register(server, name, role = "logger", approve = true) {
    const device = await server.api("/register", {method: "POST", data: {name, role}});
    assert(device.uuid && device.token);
    assert.equal(device.is_active, false);
    if (approve) await server.admin(`/devices/${device.uuid}`, {method: "POST", data: {active: true}, status: 204});
    return device;
}

const pattern = "^Regression editor$";
const desktopSkip = "^Regression desktop skip$";
const baseRules = {
    categories: [{name: "Coding", priority: 400, color: "#1100ff"}],
    category_rules: [{category_name: "Coding", regex: pattern}],
    skipped_apps: [desktopSkip],
    settings: {day_start_hour: 6, min_log_duration: 1, max_attach_distance: 400, lookahead_window: 500, min_timeblock_duration: 300},
};
const submitRules = (server, device, revision, payload, operation_id = randomUUID()) =>
    server.api("/rules", {method: "POST", token: device.token, data: {base_revision: revision, operation_id, payload}});

// Newest first so bulk seeds stay in the past and do not overlap: id 1 is 25 minutes ago.
function sampleLog(device, id, app = "Regression editor", duration = id === 1 ? 900 : 50) {
    return {id, device_uuid: device.uuid, app, timestamp: Math.floor(Date.now() / 1000) - 1500 - (id - 1) * 60, duration};
}

async function serverSmoke(server) {
    assert.equal(await server.api("/check"), "Time Tracker Backend v1");
    assert.equal((await server.api("/info")).full_sync, true);
    const logger = await register(server, "Regression Logger", "logger", false);
    assert.equal(await server.api("/rules", {token: logger.token, status: 403}), "device is waiting for admin approval");
    await server.admin(`/devices/${logger.uuid}`, {method: "POST", data: {active: true}, status: 204});
    const consumer = await register(server, "Regression Consumer", "consumer");
    const log = sampleLog(logger, 1);
    await server.api("/upload_all_logs", {method: "POST", data: {token: logger.token, logs: [log]}});
    const received = await server.api(`/devices/${logger.uuid}?after=0`, {token: consumer.token});
    assert.deepEqual(received.map(row => row.id), [1]);
    const fixture = await submitRules(server, logger, 0, baseRules);
    const pulled = await server.api("/rules", {token: consumer.token});
    assert.deepEqual(pulled, fixture);
    assert(pulled.payload.category_rules.some(rule => rule.regex === pattern));
}

async function serverRestartAndReplay() {
    const dir = path.join(output, "restart-db");
    let server = await startServer(dir);
    try {
        const device = await register(server, "Regression Restart");
        const stableOperation = randomUUID();
        const saved = await submitRules(server, device, 0, baseRules, stableOperation);
        const log = sampleLog(device, 1);
        await server.api("/upload_all_logs", {method: "POST", data: {token: device.token, logs: [log]}});
        const serverId = (await server.api("/info")).id;
        const backup = await server.admin("/backup", {method: "POST"});
        assert(/^time-tracker-[\da-f-]+\.db$/.test(backup));
        const restoreDir = path.join(output, "restored-db");
        await mkdir(restoreDir);
        await copyFile(path.join(dir, "backups", backup), path.join(restoreDir, "server.db"));
        const restored = await startServer(restoreDir);
        try {
            assert.deepEqual(await restored.api("/rules", {token: device.token}), saved);
            assert.deepEqual((await restored.api(`/devices/${device.uuid}?after=0`, {token: device.token})).map(row => row.id), [1]);
        } finally {
            await restored.stop();
        }
        await server.stop();
        server = await startServer(dir);
        assert.equal((await server.api("/info")).id, serverId);
        assert.deepEqual(await server.api("/rules", {token: device.token}), saved);
        assert.deepEqual(await submitRules(server, device, 0, baseRules, stableOperation), saved);
        assert.deepEqual((await server.api(`/devices/${device.uuid}?after=0`, {token: device.token})).map(row => row.id), [1]);
        assert.deepEqual(await server.api(`/devices/${device.uuid}?after=1`, {token: device.token}), []);
    } finally {
        await server.stop();
    }
}

async function serverAfkReplay(server) {
    const logger = await register(server, "Regression AFK Logger");
    const consumer = await register(server, "Regression AFK Consumer", "consumer");
    const evidence = {id: 1, start_time: 100, end_time: 200, state: 2, known_mask: 1, active_mask: 0, settings_json: "{}"};
    const endpoint = `/afk/${logger.uuid}`;
    assert.equal(await server.api("/afk", {method: "POST", token: consumer.token, data: [evidence], status: 403}),
        "Only logger devices can upload activity");
    assert.deepEqual(await server.api(endpoint, {token: consumer.token}), []);
    await server.api("/afk", {method: "POST", token: logger.token, data: [evidence]});
    const first = await server.api(endpoint, {token: consumer.token});
    assert.equal(first.length, 1);
    assert(first[0].revision > 0);
    await server.api("/afk", {method: "POST", token: logger.token, data: [evidence]});
    assert.deepEqual(await server.api(`${endpoint}?after=${first[0].revision}`, {token: consumer.token}), []);
    await server.api("/afk", {method: "POST", token: logger.token, data: [{...evidence, end_time: 280}]});
    const next = await server.api(`${endpoint}?after=${first[0].revision}`, {token: consumer.token});
    assert.equal(next.length, 1);
    assert.equal(next[0].id, evidence.id);
    assert.equal(next[0].end_time, 280);
    assert(next[0].revision > first[0].revision);
}

async function serverNotesOffline(server) {
    const a = await register(server, "Regression Notes Desktop");
    const b = await register(server, "Regression Notes Android", "consumer");
    const save = (device, data) => server.api("/notes", {method: "POST", token: device.token, data});
    const initial = await save(a, {base_revision: 0, operation_id: randomUUID(), text: "Shared regression note"});
    const first = await save(a, {base_revision: initial.revision, operation_id: randomUUID(), text: "Desktop offline change"});
    const retry = {base_revision: initial.revision, operation_id: randomUUID(), text: "Android offline change"};
    const merged = await save(b, retry);
    assert(merged.revision > first.revision);
    assert(merged.text.includes("Desktop offline change") && merged.text.includes("Android offline change"));
    assert.deepEqual(await save(b, retry), merged);
    assert.deepEqual(await server.api("/notes", {token: a.token}), merged);
}

async function serverConflict(server) {
    const desktopDevice = await register(server, "Regression Conflict Desktop");
    const phone = await register(server, "Regression Conflict Phone", "consumer");
    const initial = await submitRules(server, desktopDevice, 0, baseRules);
    const deleted = await submitRules(server, desktopDevice, initial.revision, {
        ...initial.payload, skipped_apps: [],
        settings: {...initial.payload.settings, max_attach_distance: 450},
    });
    assert(!deleted.payload.skipped_apps.includes(desktopSkip));
    const stale = await submitRules(server, phone, initial.revision, {
        ...initial.payload,
        category_rules: [...initial.payload.category_rules, {category_name: "Coding", regex: "^Regression offline addition$"}],
        settings: {...initial.payload.settings, min_timeblock_duration: 360},
    });
    assert(stale.payload.category_rules.some(rule => rule.regex === "^Regression offline addition$"), "Offline addition was lost");
    assert(!stale.payload.skipped_apps.includes(desktopSkip), "Concurrent sync resurrected a deleted skipped-app rule");
    assert.equal(stale.payload.settings.max_attach_distance, 450);
    assert.equal(stale.payload.settings.min_timeblock_duration, 360);
}

async function serverRuleOrder(server) {
    const device = await register(server, "Regression Rule Order");
    const regex = "^Same regression title$";
    const saved = await submitRules(server, device, 0, {
        categories: [{name: "Z first", priority: 100}, {name: "A second", priority: 100}],
        category_rules: [{category_name: "Z first", regex}, {category_name: "A second", regex}],
    });
    const pulled = await server.api("/rules", {token: device.token});
    assert.deepEqual(pulled, saved);
    assert.deepEqual(pulled.payload.category_rules.filter(rule => rule.regex === regex).map(rule => rule.category_name),
        ["Z first", "A second"], "Sync changed precedence for overlapping rules of equal priority");
}

async function desktopPhase(server, device, phase) {
    await writeFile(path.join(output, ".time-tracker-regression"), "disposable database");
    const result = await run(`desktop-rules-${phase}`, "cargo", [
        "test", "--locked", "--lib", "rules_sync::tests::regression_desktop_rules_over_http", "--", "--ignored", "--exact",
    ], path.join(desktop, "src-tauri"), {
        TT_QA_SERVER: server.address, TT_QA_DESKTOP_TOKEN: device.token, TT_QA_RUN_DIR: output, TT_QA_DESKTOP_PHASE: phase,
    });
    assert.match(result, /test result: ok\. 1 passed/);
}

async function waitFor(label, action, timeout = 45_000) {
    const deadline = Date.now() + timeout;
    do {
        const result = await action();
        if (result) return result;
        await delay(250);
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${label}`);
}

async function desktopPackagedUi() {
    if (process.platform !== "win32") throw new Blocked("The packaged desktop UI stage requires Windows");
    await run("desktop-package", process.execPath, [npmCli, "run", "tauri", "--", "build", "--debug", "--no-bundle"],
        desktop, {}, 900_000);
    const profile = path.join(output, "desktop-ui-profile");
    await mkdir(profile);
    await writeFile(path.join(profile, ".time-tracker-regression"), "disposable database and WebView profile");
    const debugPort = await port();
    const child = spawn(path.join(desktop, "src-tauri", "target", "debug", "time-tracker.exe"), [], {
        cwd: profile,
        env: {
            ...process.env,
            TT_QA_DESKTOP_PROFILE: profile,
            WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${debugPort}`,
        },
        windowsHide: true,
        stdio: "ignore",
    });
    let launchError;
    child.on("error", error => { launchError = error; });
    const closed = new Promise(resolve => child.once("close", resolve));
    let socket;
    try {
        const target = await waitFor("the packaged Time Tracker WebView", async () => {
            if (launchError) throw launchError;
            if (child.exitCode !== null) throw new Error(`Desktop app exited with code ${child.exitCode}`);
            try {
                const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`,
                    {signal: AbortSignal.timeout(1500)});
                const targets = await response.json();
                return targets.find(page => page.type === "page" && new URL(page.url).hostname === "tauri.localhost");
            } catch {
                return undefined;
            }
        });
        socket = new WebSocket(target.webSocketDebuggerUrl);
        await waitFor("the WebView debugging connection", () => {
            if (socket.readyState > WebSocket.OPEN) throw new Error("WebView debugging connection closed");
            return socket.readyState === WebSocket.OPEN;
        }, 5000);
        let id = 0;
        function evaluate(expression) {
            const requestId = ++id;
            return new Promise((resolve, reject) => {
                const timeout = setTimeout(() => {
                    socket.removeEventListener("message", receive);
                    reject(new Error("Packaged desktop WebView did not respond"));
                }, 8000);
                function receive(event) {
                    const result = JSON.parse(event.data);
                    if (result.id !== requestId) return;
                    clearTimeout(timeout);
                    socket.removeEventListener("message", receive);
                    if (result.error || result.result.exceptionDetails) {
                        reject(new Error(result.error?.message ??
                            result.result.exceptionDetails.exception?.description ?? "WebView evaluation failed"));
                    } else {
                        resolve(result.result.result.value);
                    }
                }
                socket.addEventListener("message", receive);
                socket.send(JSON.stringify({
                    id: requestId, method: "Runtime.evaluate",
                    params: {expression, awaitPromise: true, returnByValue: true},
                }));
            });
        }
        await waitFor("the packaged desktop bridge", () =>
            evaluate("typeof window.__TAURI_INTERNALS__?.invoke === 'function'"));
        const actualDb = await evaluate("window.__TAURI_INTERNALS__.invoke('get_db_path_cmd')");
        assert.equal(path.resolve(actualDb), path.join(profile, "apptest.db"));
        const calendar = "button[aria-label='Show Miscellaneous in week view']";
        const stats = "button[aria-label='Include Miscellaneous in statistics']";
        const pressed = selector => `document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-pressed')`;
        const states = () => evaluate(`[${pressed(calendar)}, ${pressed(stats)}].join(',')`);
        await waitFor("both category toggles to start enabled", async () => await states() === "true,true");
        await evaluate(`document.querySelector(${JSON.stringify(calendar)}).closest('[role=button]').click()`);
        await waitFor("the row click to disable Calendar and Stats", async () => await states() === "false,false");
        const saved = await waitFor("both flags to persist in SQLite", async () => {
            const row = await evaluate(`window.__TAURI_INTERNALS__.invoke('get_categories')
                .then(rows => rows.find(category => category.name === 'Miscellaneous'))`);
            return row?.is_visible === false && row.in_stats === false && row;
        });
        assert.equal(saved.is_visible, false);
        assert.equal(saved.in_stats, false);
    } finally {
        socket?.close();
        if (child.exitCode === null && child.pid) child.kill();
        await closed;
    }
}

async function androidArtifacts(dir, suffix) {
    const entries = await readdir(dir, {recursive: true});
    const matches = entries.filter(entry => path.basename(entry) === suffix);
    assert.equal(matches.length, 1, `Expected exactly one ${suffix}`);
    return path.join(dir, matches[0]);
}

async function emulatorCommand(name, args, timeout) {
    return run(name, "adb", ["-s", values.serial, ...args], mobile, {}, timeout);
}

async function verifyEmulator() {
    if (!/^emulator-\d+$/.test(values.serial ?? "")) throw new Blocked("Pass --serial for the dedicated TimeTrackerRegression emulator");
    const name = await emulatorCommand("android-avd", ["emu", "avd", "name"], 10_000);
    if (name.split(/\r?\n/)[0].trim() !== "TimeTrackerRegression") throw new Blocked("Selected serial is not the TimeTrackerRegression AVD");
    const boot = await emulatorCommand("android-boot", ["shell", "getprop", "sys.boot_completed"], 10_000);
    if (boot.trim() !== "1") throw new Blocked("Finish booting the dedicated emulator");
}

async function instrument(name, server, className, methods, extra) {
    const androidPort = `tcp:${server.listenPort}`;
    await emulatorCommand(`${name}-reverse`, ["reverse", "--no-rebind", androidPort, androidPort], 10_000);
    try {
        const testArgs = Object.entries({server: server.address, ...extra}).flatMap(([key, value]) => ["-e", key, String(value)]);
        for (const method of methods) {
            await emulatorCommand(`${name}-${method}-stop`, ["shell", "am", "force-stop", devPackage], 10_000);
            const result = await emulatorCommand(`${name}-${method}`, [
                "shell", "am", "instrument", "-w", "-r", "-e", "waitForActivitiesToComplete", "false",
                "-e", "class", `${androidPackage}.${className}#${method}`, ...testArgs,
                `${devPackage}.test/androidx.test.runner.AndroidJUnitRunner`,
            ], 420_000);
            assert.doesNotMatch(result, /FAILURES!!!|INSTRUMENTATION_FAILED|Process crashed/, `${className}#${method} failed`);
            assert.match(result, /OK \(1 test\)/, `${className}#${method} did not report success`);
        }
    } catch (error) {
        await emulatorCommand(`${name}-crashes`, ["logcat", "-d", "-b", "crash", "-t", "300"], 10_000).catch(logError => {
            console.error(logError.message);
        });
        throw error;
    } finally {
        await emulatorCommand(`${name}-reverse-cleanup`, ["reverse", "--remove", androidPort], 10_000);
    }
}

async function mobileJourney(server, logger) {
    const phone = await register(server, "Regression Android", "consumer");
    // Seed an entire readable week-view block, even when the run is close to a day boundary.
    const now = new Date();
    now.setUTCHours(12, 0, 0, 0);
    now.setUTCDate(now.getUTCDate() - 1);
    const log = {...sampleLog(logger, 1, "Regression editor", 3600), timestamp: now.getTime() / 1000};
    await server.api("/upload_all_logs", {method: "POST", data: {token: logger.token, logs: [log]}});
    await instrument("android-journey", server, "RegressionJourneyTest", [
        "upgradesVersionSevenAndPreservesRulesFromDuplicateCategories",
        "sameAddressWithDifferentServerIdentityClearsSyncCursorsAndKeepsLocalEdits",
        "rejectsIncompatiblePatternsBeforeSaving",
        "appGroupCombinesUsageFromDifferentPackages",
        "backingOutAndReopeningKeepsThePackagedAppAlive",
        "desktopRulesClassifyActivityAndAndroidEditsReachTheServer",
        "readOnlyRuleEditsStayLocalAfterProcessRestart",
    ], {uuid: phone.uuid, token: phone.token, logger: logger.uuid, logStart: log.timestamp * 1000});
    const persisted = await server.api("/rules", {token: logger.token});
    assert(persisted.payload.category_rules.some(rule => rule.regex === "^Regression editor for Android$"));
    assert(!persisted.payload.category_rules.some(rule => rule.regex === "^Regression editor readonly$"));
}

const seededLogs = 1250;
async function uploadLogs(server, logger, first, last, batch = 400) {
    for (let start = first; start <= last; start += batch) {
        const logs = [];
        for (let id = start; id <= Math.min(last, start + batch - 1); id++) logs.push(sampleLog(logger, id));
        await server.api("/upload_all_logs", {method: "POST", data: {token: logger.token, logs}});
    }
}

async function mobileSync(server) {
    const logger = await register(server, "Regression Desktop");
    const phone = await register(server, "Regression Android", "consumer");
    await uploadLogs(server, logger, 1, seededLogs);
    // A retried batch must not create duplicates on the server.
    await uploadLogs(server, logger, 401, 800);
    assert.equal((await server.api(`/devices/${logger.uuid}?after=0`, {token: phone.token})).length, seededLogs);
    await instrument("android-sync", server, "RegressionSyncTest", [
        "pagedRemoteLogsDownloadExactlyOnce",
        "pagedRemoteLogsSurviveProcessRestart",
        "offlineNoteEditMergesWithConcurrentDesktopEditAfterReconnect",
    ], {
        uuid: phone.uuid, token: phone.token, logger: logger.uuid, loggerToken: logger.token, seeded: seededLogs,
    });
    const rows = await server.api(`/devices/${logger.uuid}?after=0`, {token: phone.token});
    assert.deepEqual(rows.map(row => row.id).sort((a, b) => a - b), Array.from({length: seededLogs + 5}, (_, index) => index + 1));
}

async function mobileManualTimers(server) {
    const logger = await register(server, "Regression Desktop");
    const phone = await register(server, "Regression Android", "consumer");
    await submitRules(server, logger, 0, baseRules);
    const seeded = 30;
    await uploadLogs(server, logger, 1, seeded);
    await instrument("android-manual-timers", server, "RegressionManualTimerTest", [
        "timerStartedOnDesktopIsStoppedFromTheAndroidUiAndRecordedOnce",
        "desktopTimerEntrySurvivesProcessRestart",
        "timerStartedOnAndroidIsSharedAndStoppedFromDesktop",
        "readOnlyEditsStayOnTheDeviceAndRemoteEntriesStillArrive",
        "unsubscribeAndResubscribeKeepRemoteLogsExactAndWeekNavigationShowsOlderWeeks",
    ], {
        uuid: phone.uuid, token: phone.token, logger: logger.uuid, loggerToken: logger.token, seeded,
        desktopTimerSession: randomUUID(),
    });
    assert.equal(await server.api("/manual/timer", {token: logger.token}), null, "A test left a timer running");
    const entries = await server.api("/manual/entries?after=0", {token: logger.token});
    assert.equal(new Set(entries.map(entry => entry.session_id)).size, entries.length, "A session was recorded twice");
    assert(!entries.some(entry => entry.title === "Read-only timer"), "A read-only session reached the server");
    assert.equal(entries.length, 3);
    assert.equal((await server.api(`/devices/${logger.uuid}?after=0`, {token: phone.token})).length, seeded + 1);
}

async function serverLogCursor(server) {
    const logger = await register(server, "Regression Cursor Logger");
    const consumer = await register(server, "Regression Cursor Consumer", "consumer");
    const total = 1200;
    // Out of order, with one batch replayed after a simulated lost acknowledgement.
    await uploadLogs(server, logger, 601, total, 300);
    await uploadLogs(server, logger, 1, 600, 300);
    await uploadLogs(server, logger, 301, 600, 300);
    const seen = new Set();
    let after = 0;
    for (const size of [250, 250, 250, 250, 200]) {
        const page = (await server.api(`/devices/${logger.uuid}?after=${after}`, {token: consumer.token}))
            .sort((a, b) => a.id - b.id).slice(0, size);
        assert(page.length > 0, `Cursor ${after} returned no rows before all logs were seen`);
        for (const row of page) {
            assert(row.id > after, `Cursor ${after} returned row ${row.id}`);
            assert(!seen.has(row.id), `Row ${row.id} was returned twice`);
            seen.add(row.id);
        }
        after = page[page.length - 1].id;
    }
    assert.equal(seen.size, total);
    assert.deepEqual(await server.api(`/devices/${logger.uuid}?after=${after}`, {token: consumer.token}), []);
    const denied = await server.api("/upload_all_logs", {method: "POST",
        data: {token: consumer.token, logs: [sampleLog(consumer, 1)]}, status: 403});
    assert.equal(denied, "Only logger devices can upload activity");
    assert.equal(await server.api("/upload_all_logs", {method: "POST",
        data: {token: "not-a-token", logs: [sampleLog(logger, total + 1)]}, status: 401}), "invalid token");
    assert.equal((await server.api(`/devices/${logger.uuid}?after=0`, {token: consumer.token})).length, total);
    assert.deepEqual(await server.api(`/devices/${consumer.uuid}?after=0`, {token: consumer.token, status: 404}), "device not found");
}

const unixNow = () => Math.floor(Date.now() / 1000);

/** Minimal client for /v1/ws; Node's WebSocket cannot send the bearer header the backend requires. */
function timerSocket(server, token) {
    return new Promise((resolve, reject) => {
        const upgrade = httpRequest(`${server.address}/v1/ws`, {timeout: 10_000, headers: {
            Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": randomBytes(16).toString("base64"), Authorization: `Bearer ${token}`,
        }});
        upgrade.on("response", response => {
            let body = "";
            response.on("data", chunk => body += chunk).on("end", () => reject(Object.assign(
                new Error(`WebSocket upgrade returned ${response.statusCode}: ${body}`), {status: response.statusCode, body})));
        });
        upgrade.on("timeout", () => upgrade.destroy(new Error("WebSocket upgrade timed out")));
        upgrade.on("error", reject);
        upgrade.on("upgrade", (_response, socket, head) => {
            let buffer = head;
            let closed = false;
            const messages = [];
            const waiters = [];
            const deliver = () => { while (waiters.length && (messages.length || closed)) waiters.shift()(messages.shift()); };
            socket.on("data", chunk => {
                buffer = Buffer.concat([buffer, chunk]);
                for (;;) {
                    if (buffer.length < 2) break;
                    let length = buffer[1] & 0x7f;
                    let offset = 2;
                    if (length === 126) { if (buffer.length < 4) break; length = buffer.readUInt16BE(2); offset = 4; }
                    else if (length === 127) { if (buffer.length < 10) break; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
                    if (buffer.length < offset + length) break;
                    const opcode = buffer[0] & 0x0f;
                    const payload = buffer.subarray(offset, offset + length);
                    buffer = buffer.subarray(offset + length);
                    if (opcode === 1) messages.push(JSON.parse(payload.toString("utf8")));
                    else if (opcode === 8) closed = true;
                }
                deliver();
            });
            socket.on("close", () => { closed = true; deliver(); });
            const next = (ms = 8_000) => new Promise((done, fail) => {
                const timer = setTimeout(() => fail(new Error("Timed out waiting for a WebSocket event")), ms);
                waiters.push(message => {
                    clearTimeout(timer);
                    if (message === undefined) fail(new Error("WebSocket closed before the expected event"));
                    else done(message);
                });
                deliver();
            });
            resolve({
                next,
                async until(label, predicate, ms = 8_000) {
                    const deadline = Date.now() + ms;
                    for (;;) {
                        const left = deadline - Date.now();
                        if (left <= 0) throw new Error(`No WebSocket event: ${label}`);
                        const message = await next(left).catch(error => { throw new Error(`${label}: ${error.message}`); });
                        if (predicate(message)) return message;
                    }
                },
                close: () => socket.destroy(),
            });
        });
        upgrade.end();
    });
}

async function serverManualTimers(server) {
    const desktop = await register(server, "Regression Timer Desktop");
    const phone = await register(server, "Regression Timer Phone", "consumer");
    const pending = await register(server, "Regression Timer Pending", "consumer", false);
    const timer = token => server.api("/manual/timer", {token});
    const putTimer = (device, data, status = 200) => server.api("/manual/timer", {method: "PUT", token: device.token, data, status});
    const cancel = (device, session_id) => server.api("/manual/timer", {method: "DELETE", token: device.token, data: {session_id}, status: 204});
    const finish = (device, data, status = 200) => server.api("/manual/entries", {method: "POST", token: device.token, data, status});
    const entries = (after = 0) => server.api(`/manual/entries?after=${after}`, {token: phone.token});
    assert.equal(await timer(desktop.token), null);

    const socket = await timerSocket(server, phone.token);
    try {
        assert.deepEqual(await socket.next(), {type: "timer", timer: null}, "Connect must send the current timer");
        const start = unixNow() - 1200;
        const first = {session_id: randomUUID(), title: "Regression focus", project_name: "Regression", start_time: start};
        const saved = await putTimer(desktop, first);
        assert.equal(saved.version, 1);
        assert.equal(saved.device_uuid, desktop.uuid);
        assert.deepEqual((await socket.until("started timer", event => event.timer?.session_id === first.session_id)).timer, saved);
        assert.deepEqual(await timer(phone.token), saved, "A second device must see the running timer");

        // Intentional rejection: a second timer must not replace the running one.
        const conflict = JSON.parse(await putTimer(phone, {...first, session_id: randomUUID(), title: "Rival"}, 409));
        assert.deepEqual(conflict, saved);
        assert.deepEqual(await timer(desktop.token), saved);

        const renamed = await putTimer(phone, {...first, title: "Regression focus renamed"});
        assert.equal(renamed.version, 2);
        assert.equal(renamed.device_uuid, phone.uuid);
        assert.equal(renamed.start_time, start, "Renaming must keep the original start");
        assert.equal((await socket.until("renamed timer", event => event.timer?.version === 2)).timer.title, renamed.title);

        const entry = {session_id: first.session_id, title: renamed.title, project_name: "Regression", start_time: start, end_time: unixNow() - 60};
        const stored = await finish(phone, entry);
        assert(stored.id > 0);
        assert.equal(stored.device_uuid, phone.uuid);
        await socket.until("cleared timer", event => event.type === "timer" && event.timer === null);
        assert.equal((await socket.until("entry event", event => event.type === "entry")).entry.session_id, first.session_id);
        assert.equal(await timer(desktop.token), null, "Stopping on another device must clear the shared timer");
        // A retried upload after a lost acknowledgement must return the original row.
        assert.deepEqual(await finish(desktop, entry), stored);
        assert.deepEqual(await entries(), [stored]);

        // Intentional rejection: a delayed edit cannot revive a finished session.
        assert.equal(await putTimer(desktop, first, 410), "manual timer already finished");
        assert.equal(await timer(desktop.token), null);

        const discarded = {session_id: randomUUID(), title: "Regression discarded", project_name: null, start_time: unixNow() - 300};
        await putTimer(desktop, discarded);
        await cancel(phone, discarded.session_id);
        assert.equal(await timer(desktop.token), null);
        assert.equal(await finish(desktop, {...discarded, end_time: unixNow()}, 410), "manual timer cancelled");
        assert.equal(await putTimer(phone, discarded, 410), "manual timer already finished");
        assert.deepEqual(await entries(), [stored], "Cancelled time must not be recorded");

        // A late cancel of an old session must not clear a newer running timer.
        const third = await putTimer(phone, {session_id: randomUUID(), title: "Regression third", project_name: null, start_time: unixNow() - 30});
        await cancel(desktop, discarded.session_id);
        assert.deepEqual(await timer(desktop.token), third);

        // Intentional rejections: invalid input leaves the running timer and history alone.
        assert.equal(await putTimer(desktop, {...first, session_id: randomUUID(), start_time: unixNow() + 3600}, 400), "invalid manual timer");
        assert.equal(await putTimer(desktop, {...first, session_id: "not a session!"}, 400), "invalid manual timer");
        assert.equal(await putTimer(desktop, {...third, title: "bad\u0007title"}, 400), "invalid manual timer");
        assert.equal(await finish(desktop, {...entry, session_id: randomUUID(), end_time: entry.start_time}, 400), "invalid manual entry");
        assert.deepEqual(await timer(phone.token), third);
        assert.deepEqual(await entries(), [stored]);
        await cancel(phone, third.session_id);

        await server.api("/manual/projects", {method: "PUT", token: desktop.token, data: [{name: "Regression", color: "#00aa55"}]});
        await socket.until("projects event", event => event.type === "projects");
        const projects = await server.api("/manual/projects", {token: phone.token});
        assert(projects.some(project => project.name === "Regression" && project.color === "#00aa55"), JSON.stringify(projects));
        assert.equal(await server.api("/manual/projects", {method: "PUT", token: phone.token,
            data: [{name: "Regression", color: "green"}], status: 400}), "invalid manual projects");
        assert.equal(await server.api("/manual/projects", {method: "PUT", token: phone.token,
            data: [{name: "  ", color: "#123456"}], status: 400}), "invalid manual projects");
        assert.deepEqual(await server.api("/manual/projects", {token: phone.token}), projects);
    } finally {
        socket.close();
    }

    // Paging: the Android pull walks ?after= until an empty page.
    for (let index = 0; index < 505; index++) {
        const begin = unixNow() - 400_000 + index * 600;
        await finish(desktop, {session_id: `regression-page-${index}`, title: `Paged ${index}`, project_name: null, start_time: begin, end_time: begin + 120});
    }
    const pages = [];
    for (let after = 0; ;) {
        const page = await entries(after);
        if (!page.length) break;
        pages.push(page.length);
        assert(page.every((row, index) => row.id > after && (index === 0 || row.id > page[index - 1].id)), `Page after ${after} is out of order`);
        after = page[page.length - 1].id;
    }
    assert.deepEqual(pages, [500, 6], "Manual entries must page 500 at a time without gaps");

    // Intentional rejections: unapproved and unknown devices see nothing and change nothing.
    assert.equal(await server.api("/manual/timer", {token: pending.token, status: 403}), "device is waiting for admin approval");
    assert.equal(await putTimer(pending, {session_id: randomUUID(), title: "Pending", project_name: null, start_time: unixNow()}, 403),
        "device is waiting for admin approval");
    assert.equal(await server.api("/manual/timer", {token: "not-a-token", status: 401}), "invalid token");
    const refused = await timerSocket(server, pending.token).then(open => { open.close(); return null; }, error => error);
    assert.equal(refused?.status, 403, "Unapproved devices must not receive live timer events");
    assert.equal(await timer(desktop.token), null);
    assert.equal((await entries()).length, 500);
}

async function serverDeviceRevocation(server) {
    const logger = await register(server, "Regression Revoked Logger");
    const consumer = await register(server, "Regression Revoked Consumer", "consumer");
    await uploadLogs(server, logger, 1, 20);
    const listed = async () => (await server.api("/devices", {token: consumer.token})).map(device => device.uuid);
    const ids = async after => (await server.api(`/devices/${logger.uuid}?after=${after}`, {token: consumer.token}))
        .map(row => row.id).sort((a, b) => a - b);
    const range = (first, last) => Array.from({length: last - first + 1}, (_, index) => first + index);
    assert((await listed()).includes(logger.uuid));

    await server.admin(`/devices/${logger.uuid}`, {method: "POST", data: {active: false}, status: 204});
    // Intentional rejections: a revoked logger cannot upload or sync, and its logs are no longer served.
    assert.equal(await server.api("/upload_all_logs", {method: "POST",
        data: {token: logger.token, logs: [sampleLog(logger, 21)]}, status: 403}), "device is waiting for admin approval");
    assert.equal(await server.api("/rules", {token: logger.token, status: 403}), "device is waiting for admin approval");
    assert.equal(await server.api(`/devices/${logger.uuid}?after=0`, {token: consumer.token, status: 404}), "device not found");
    assert(!(await listed()).includes(logger.uuid), "Revoked logger is still listed");

    await server.admin(`/devices/${logger.uuid}`, {method: "POST", data: {active: true}, status: 204});
    assert.deepEqual(await ids(0), range(1, 20), "Reactivation lost or changed logs");
    await uploadLogs(server, logger, 21, 25);
    assert.deepEqual(await ids(20), range(21, 25));

    await server.admin(`/devices/${consumer.uuid}`, {method: "POST", data: {active: false}, status: 204});
    assert.equal(await server.api(`/devices/${logger.uuid}?after=0`, {token: consumer.token, status: 403}), "device is waiting for admin approval");
    assert.equal(await server.api("/notes", {token: consumer.token, status: 403}), "device is waiting for admin approval");
    await server.admin(`/devices/${consumer.uuid}`, {method: "POST", data: {active: true}, status: 204});
    assert.deepEqual(await ids(0), range(1, 25));
    // Intentional rejection: approving an unknown device must not create one.
    const ghost = randomUUID();
    await server.admin(`/devices/${ghost}`, {method: "POST", data: {active: true}, status: 404});
    assert(!(await listed()).includes(ghost));
}

console.log(`Time Tracker regression ${level}\nArtifacts: ${output}`);
if (level === "fast") {
    await stage("mobile-ui-focused", () => npm("mobile-ui-focused", desktop, "check:mobile"));
    await stage("server-rules-focused", () => run("server-rules-focused", "cargo", ["test", "--locked", "rules::"], backend));
} else {
    // Leave capacity for the emulator and WebView so parallel DOM tests don't time out under load.
    await stage("frontend", () => run("frontend", process.execPath,
        [npmCli, "run", "test", "--", "--maxWorkers=4", "--testTimeout=10000"], desktop));
    await stage("desktop-rust", () => run("desktop-rust", "cargo", ["test", "--lib", "--locked"], path.join(desktop, "src-tauri")));
    await stage("backend-rust", () => run("backend-rust", "cargo", ["test", "--locked"], backend));
    if (!["full-mobile", "full"].includes(level)) {
        await stage("android-check", () => npm("android-check", mobile, "android:check"));
    }
}

if (!["fast", "basic"].includes(level)) {
    await stage("backend-build", async () => {
        await run("backend-build", "cargo", ["build", "--locked"], backend, {CARGO_TARGET_DIR: backendBuildCache});
        await copyFile(path.join(backendBuildCache, "debug", executableName), binary);
    });
    await stage("backend-smoke", () => onServer("smoke-db", serverSmoke), ["backend-build"]);
    await stage("backend-log-cursor", () => onServer("cursor-db", serverLogCursor), ["backend-build"]);
}

if (["full-mobile", "full"].includes(level)) {
    await stage("android-emulator", verifyEmulator);
    await stage("android-packages", async () => {
        const buildFile = path.join(gradle, "app", "build.gradle.kts");
        const original = await readFile(buildFile, "utf8");
        try {
            await npm("android-build", mobile, "android:qa", androidEnv);
            await run("android-instrumentation-build", process.execPath, ["scripts/android.mjs", "regression-test-apk"], mobile, androidEnv);
            const apkRoot = path.join(gradle, "app", "build", "outputs", "apk");
            const app = await androidArtifacts(path.join(apkRoot, "universal", "debug"), "app-universal-debug.apk");
            const tests = await androidArtifacts(path.join(apkRoot, "androidTest"), "app-universal-debug-androidTest.apk");
            await emulatorCommand("android-install-app", ["install", "-r", app], 90_000);
            await emulatorCommand("android-install-tests", ["install", "-r", tests], 90_000);
        } finally {
            const generated = await readFile(buildFile, "utf8");
            const expected = original.replace('applicationIdSuffix = ".dev"', 'applicationIdSuffix = ".regression"');
            if (generated !== original && generated.replaceAll("\r\n", "\n") === expected.replaceAll("\r\n", "\n")) {
                await writeFile(buildFile, original);
            }
        }
    }, ["android-emulator"]);
    // Tauri's package build creates the Kotlin sources for the current Android namespace.
    await stage("android-check", () => npm("android-check", mobile, "android:check"));
    await stage(level === "full" ? "desktop-android-roundtrip" : "android-real-backend", () => onServer("journey-db", async server => {
        const logger = await register(server, "Regression Desktop");
        if (level === "full") await desktopPhase(server, logger, "publish");
        else await submitRules(server, logger, 0, baseRules);
        await mobileJourney(server, logger);
        if (level === "full") await desktopPhase(server, logger, "verify");
    }), ["backend-build", "android-packages"]);
    await stage("android-sync-recovery", () => onServer("android-sync-db", mobileSync), ["backend-build", "android-packages"]);
    await stage("android-manual-timers", () => onServer("android-timer-db", mobileManualTimers), ["backend-build", "android-packages"]);
}

if (["full-desktop", "default"].includes(level)) {
    await stage("desktop-native-sync", () => onServer("desktop-db", async server => {
        const logger = await register(server, "Regression Desktop");
        await desktopPhase(server, logger, "publish");
        if (level === "full-desktop") {
            const phone = await register(server, "Regression Rules Peer", "consumer");
            const revision = await server.api("/rules", {token: phone.token});
            revision.payload.category_rules.find(rule => rule.regex === pattern).regex = "^Regression editor for Android$";
            await submitRules(server, phone, revision.revision, revision.payload);
            await desktopPhase(server, logger, "verify");
        }
    }), ["backend-build"]);
}

if (["full-server", "full"].includes(level)) {
    await stage("backend-restart-replay", serverRestartAndReplay, ["backend-build"]);
    await stage("backend-afk-cursor", () => onServer("afk-db", serverAfkReplay), ["backend-build"]);
    await stage("backend-offline-notes", () => onServer("notes-db", serverNotesOffline), ["backend-build"]);
    await stage("backend-concurrent-rules", () => onServer("conflict-db", serverConflict), ["backend-build"]);
    await stage("backend-rule-precedence", () => onServer("precedence-db", serverRuleOrder), ["backend-build"]);
    await stage("backend-manual-timers", () => onServer("manual-db", serverManualTimers), ["backend-build"]);
    await stage("backend-device-revocation", () => onServer("revocation-db", serverDeviceRevocation), ["backend-build"]);
}

if (["full-desktop", "full"].includes(level)) {
    await stage("desktop-packaged-ui", desktopPackagedUi);
}

if (report.some(entry => entry.status !== "passed")) process.exitCode = 1;

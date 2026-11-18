import assert from "node:assert/strict";
import { test, TestContext } from "node:test";

import { refreshRecoveryCoverage } from "../src/alerts.js";
import { validateSnapshot } from "../src/config.js";
import { readStatistics } from "../src/statistics.js";
import { openStore } from "../src/storage.js";

function fixture(context: TestContext) {
    const store = openStore(":memory:");
    context.after(() => store.close());
    store.installConfig(validateSnapshot({ routes: [], signal: { enabled: false } }));
    return store;
}

test("disabled optional history recovery stays visible without reporting a configuration failure", context => {
    const store = fixture(context);
    store.alert("history_coverage_degraded", "Previous default warning");
    refreshRecoveryCoverage(store, { recoveryAccountId: "", loggerDatabase: "", botHistoryEnabled: false });
    const data = readStatistics(store);
    assert.equal(data.recovery.status, "not_configured");
    assert.equal(data.health, "healthy");
    assert.equal(store.db.prepare("SELECT 1 FROM alerts WHERE code='history_coverage_degraded' AND active=1").get(), undefined);
});

test("requested history recovery without its capture account remains degraded", context => {
    const store = fixture(context);
    refreshRecoveryCoverage(store, { recoveryAccountId: "", loggerDatabase: "", botHistoryEnabled: true });
    const data = readStatistics(store);
    assert.equal(data.recovery.status, "misconfigured");
    assert.equal(data.health, "degraded");
    assert.ok(store.db.prepare("SELECT 1 FROM alerts WHERE code='history_coverage_degraded' AND active=1").get());
});

test("configured recovery never suppresses actual source failures", context => {
    const store = fixture(context);
    store.alert("logger_recovery_failed", "Recovery source is unavailable");
    refreshRecoveryCoverage(store, { recoveryAccountId: "1", loggerDatabase: "/private/logger.sqlite3", botHistoryEnabled: false });
    const data = readStatistics(store);
    assert.equal(data.recovery.status, "configured");
    assert.equal(data.health, "degraded");
    assert.doesNotMatch(JSON.stringify(data), /private\/logger/);
    assert.ok(store.db.prepare("SELECT 1 FROM alerts WHERE code='logger_recovery_failed' AND active=1").get());
});

test("enabled Bot history without its credential remains degraded", context => {
    const store = fixture(context);
    refreshRecoveryCoverage(store, { recoveryAccountId: "1", loggerDatabase: "", botHistoryEnabled: true }, false);
    const data = readStatistics(store);
    assert.equal(data.recovery.status, "misconfigured");
    assert.equal(data.health, "degraded");
    assert.ok(store.db.prepare("SELECT 1 FROM alerts WHERE code='history_coverage_degraded' AND active=1").get());
});

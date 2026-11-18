import assert from "node:assert/strict";
import { test, TestContext } from "node:test";

import { refreshHealthAlerts } from "../src/alerts.js";
import { validateSnapshot } from "../src/config.js";
import { readStatistics } from "../src/statistics.js";
import { openStore } from "../src/storage.js";

function fixture(context: TestContext, age = 20 * 60_000) {
    const store = openStore(":memory:");
    context.after(() => store.close());
    const config = store.installConfig(validateSnapshot({
        routes: [{ routeId: "route", enabled: true, serverId: "2", channelId: "3", targetChannelId: "5" }],
        signal: { enabled: false },
    }));
    const timestamp = new Date(Date.now() - age).toISOString();
    const event = {
        schemaVersion: 2 as const, eventId: "expiry", eventType: "MESSAGE_CREATE" as const,
        capturedAt: timestamp, accountId: "1", serverId: "2", channelId: "3", excludedServerIds: [],
        message: { id: "4", timestamp, content: "saved message" },
    };
    store.ingest(event, JSON.stringify(event));
    store.db.prepare("UPDATE messages SET state='routed'").run();
    const enqueue = (kind: string, state: string, error: string, part = 0) => {
        const id = store.enqueue("discord:2:3:4", kind, "route", kind === "extract" ? "" : "5", part, { content: "saved payload" }, config.hash);
        store.db.prepare("UPDATE jobs SET state=?,error=?,recovery_cycles=3 WHERE id=?").run(state, error, id);
        return id;
    };
    return { store, enqueue, config };
}

test("health monitoring retires expired extraction work without retaining obsolete retry alerts", context => {
    const { store, enqueue } = fixture(context);
    const held = enqueue("extract", "held", "current_safety_or_config_veto");
    const review = enqueue("extract", "review", "stale_signal", 1);
    store.alert("delivery_retries_exhausted", "Previous extraction retries", "critical");
    store.alert("delivery_attention", "Previous work");
    refreshHealthAlerts(store);
    for (const id of [held, review]) {
        const job = store.db.prepare("SELECT state,body,recovery_cycles FROM jobs WHERE id=?").get(id) as any;
        assert.equal(job.state, "expired");
        assert.equal(JSON.parse(job.body).content, "saved payload");
        assert.equal(job.recovery_cycles, 3);
    }
    assert.equal(readStatistics(store).health, "healthy");
    assert.equal((store.db.prepare("SELECT count(*) AS total FROM alerts WHERE active=1").get() as any).total, 0);
    store.installConfig(store.config()!.snapshot);
    assert.equal((store.db.prepare("SELECT state FROM jobs WHERE id=?").get(held) as any).state, "expired");
});

test("fresh extraction work retains its actual safety and retry alerts", context => {
    const { store, enqueue } = fixture(context, 60_000);
    const job = enqueue("extract", "held", "current_safety_or_config_veto");
    store.alert("delivery_retries_exhausted", "Current extraction retries", "critical");
    refreshHealthAlerts(store);
    assert.equal((store.db.prepare("SELECT state FROM jobs WHERE id=?").get(job) as any).state, "held");
    assert.equal(readStatistics(store).health, "degraded");
    assert.ok(store.db.prepare("SELECT 1 FROM alerts WHERE code='delivery_retries_exhausted' AND active=1").get());
});

test("signal expiration never releases active or ambiguous writes and never expires ordinary deliveries", context => {
    const { store, enqueue } = fixture(context);
    const ordinary = enqueue("deliver", "retry_wait", "discord_http_503");
    const uncertain = enqueue("signal", "uncertain", "send_outcome_unknown");
    const sending = enqueue("signal", "sending", "", 1);
    const leased = enqueue("extract", "leased", "", 2);
    const intent = enqueue("signal", "held", "current_safety_or_config_veto", 3);
    const now = Date.now();
    store.db.prepare("INSERT INTO sink_deliveries VALUES(?,?, 'webhook:9','5','','uncertain','',?,?)").run(intent, intent, now, now);
    refreshHealthAlerts(store);
    for (const [id, state] of [[ordinary, "retry_wait"], [uncertain, "uncertain"], [sending, "sending"], [leased, "leased"], [intent, "held"]]) {
        assert.equal((store.db.prepare("SELECT state FROM jobs WHERE id=?").get(id) as any).state, state);
    }
    assert.equal(readStatistics(store).health, "degraded");
    assert.ok(store.db.prepare("SELECT 1 FROM alerts WHERE code='delivery_uncertain' AND active=1").get());
});

test("expired unsent signal payloads remain archived without delivery or extraction replay", context => {
    const { store, enqueue } = fixture(context);
    const job = enqueue("signal", "pending", "");
    refreshHealthAlerts(store);
    const row = store.db.prepare("SELECT state,error,body FROM jobs WHERE id=?").get(job) as any;
    assert.equal(row.state, "expired");
    assert.equal(row.error, "stale_signal");
    assert.equal(JSON.parse(row.body).content, "saved payload");
    assert.equal(store.claim("signal"), undefined);
    assert.equal(store.recoverDeliveries(), 0);
    assert.equal(readStatistics(store).summary.queued, 0);
});

import assert from "node:assert/strict";
import { test, TestContext } from "node:test";

import { validateSnapshot } from "../src/config.js";
import { createDiscordSender } from "../src/discord.js";
import { planMessages } from "../src/queue.js";
import { openStore } from "../src/storage.js";

async function fixture(context: TestContext, body = { content: "hello" } as any, failure: unknown = new TypeError("fetch failed", { cause: Object.assign(new Error("private webhook URL"), { code: "ECONNRESET" }) })) {
    const store = openStore(":memory:");
    context.after(() => store.close());
    store.installConfig(validateSnapshot({ routes: [{ routeId: "route", name: "Webhook route", enabled: true, serverId: "2", channelId: "3", targetChannelId: "5" }], signal: { enabled: false } }));
    const event = {
        schemaVersion: 2 as const, eventId: "test:100", eventType: "MESSAGE_CREATE" as const, capturedAt: new Date().toISOString(),
        accountId: "1", serverId: "2", channelId: "3", excludedServerIds: [],
        message: { id: "100", author: { id: "4" }, content: "hello", type: 0 },
    };
    store.ingest(event, JSON.stringify(event));
    planMessages(store, []);
    const job = store.claim("deliver");
    store.db.prepare("UPDATE jobs SET body=? WHERE id=?").run(JSON.stringify(body), job.id);
    const events: any[] = [];
    const history = { messages: [] as any[], requests: [] as string[], posts: 0, fail: false };
    const sender = createDiscordSender(store, { botToken: "test", webhooks: { "5": "https://discord.com/api/webhooks/9/private-token" } }, [], (async (input: any, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "POST") {
            history.posts++;
            if (failure instanceof Response) return failure;
            throw failure;
        }
        if (url.includes("/webhooks/")) return Response.json({ id: "9", channel_id: "5" });
        if (url.endsWith("/channels/5")) return Response.json({ id: "5", guild_id: "20" });
        history.requests.push(url);
        if (history.fail) throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
        return Response.json(history.messages);
    }) as typeof fetch, (event, fields) => events.push({ event, ...fields }));
    await sender.send({ ...job, body: JSON.stringify(body) });
    const message = { id: "200", channel_id: "5", webhook_id: "9", timestamp: new Date().toISOString(), content: body.content ?? "", embeds: body.embeds ?? [] };
    return { store, sender, history, message, events, job, event };
}

test("network errors retain a safe cause while ambiguous writes stay uncertain without retry", async context => {
    const { store, sender, history, job } = await fixture(context);
    const attempt = store.db.prepare("SELECT * FROM delivery_attempts").get() as any;
    assert.equal(attempt.error, "discord_connection_failed");
    assert.equal(attempt.status, 0);
    assert.equal((store.db.prepare("SELECT error FROM jobs WHERE id=?").get(job.id) as any).error, "send_outcome_unknown");
    assert.equal(store.claim("deliver"), undefined);
    await sender.reconcile();
    assert.equal(history.posts, 1);
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
    assert.doesNotMatch(JSON.stringify(attempt), /private-token|private webhook URL/);
});

test("webhook reconciliation confirms the complete rich payload and preserves loop protection", async context => {
    const body = { content: "", embeds: [{ description: "Rich entry", timestamp: "2026-11-16T15:00:00.000Z", image: { url: "https://example.com/image.png" }, fields: [{ name: "Price", value: "100", inline: false }] }], allowed_mentions: { parse: [] } };
    const { store, sender, history, message, events } = await fixture(context, body);
    history.messages = [{ ...message, embeds: [{ ...body.embeds[0], description: "Different entry" }] }];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain", "Empty content cannot confirm mismatched embeds");
    history.messages = [{ ...message, embeds: [{ ...body.embeds[0], type: "rich", timestamp: "2026-11-16T15:00:00+00:00", image: { url: body.embeds[0].image.url, proxy_url: "https://proxy.example.com/image.png", width: 640 } }] }];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "sent");
    assert.equal((store.db.prepare("SELECT message_id FROM sink_deliveries").get() as any).message_id, message.id);
    assert.ok(history.requests.every(url => /limit=100&before=\d+/.test(url)));
    assert.equal(events[0].event, "delivery_sent");
    assert.equal(events[0].routeName, "Webhook route");
    assert.equal(events[0].reconciled, true);
    assert.equal(history.posts, 1);
});

test("HTTP failures and malformed acknowledgments retain their precise cause without reporting success", async context => {
    for (const [response, reason] of [
        [new Response("private error", { status: 503 }), "discord_http_503"],
        [new Response("private error", { status: 408 }), "discord_http_408"],
        [new Response("private invalid json"), "discord_invalid_response"],
        [Response.json({ id: "200", channel_id: "6" }), "discord_invalid_ack"],
    ] as const) {
        const { store, events } = await fixture(context, undefined, response);
        const attempt = store.db.prepare("SELECT * FROM delivery_attempts").get() as any;
        assert.equal(attempt.error, reason);
        assert.equal(attempt.status, response.status);
        assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
        assert.equal(events.length, 0);
        assert.doesNotMatch(JSON.stringify(attempt), /private/);
    }
});

test("webhook reconciliation rejects wrong identity, target, time, edits and ambiguous matches", async context => {
    const { store, sender, history, message } = await fixture(context);
    for (const changes of [
        { webhook_id: "8" }, { channel_id: "6" }, { timestamp: new Date(Date.now() - 60_000).toISOString() },
        { content: "different" }, { edited_timestamp: new Date().toISOString() }, { timestamp: undefined },
    ]) {
        history.messages = [{ ...message, ...changes }];
        await sender.reconcile();
        assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
    }
    history.messages = [message, { ...message, id: "201" }];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
    history.messages = [message];
    const now = Date.now();
    store.db.prepare("INSERT INTO sink_deliveries VALUES(?,?,?,?,?,'sent',?,?,?)").run("another-job", "another-job", "webhook:9", "5", "", message.id, now, now);
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain", "A confirmed message cannot be assigned twice");
    assert.equal(history.posts, 1);
});

test("restart recovery cannot match an unrelated webhook message sent long after the original attempt", async context => {
    const { store, sender, history, message } = await fixture(context);
    const startedAt = Date.now() - 60 * 60_000;
    store.db.prepare("UPDATE delivery_attempts SET started_at=?,error='interrupted_send'").run(startedAt);
    store.db.prepare("UPDATE sink_deliveries SET created_at=?").run(startedAt);
    history.messages = [message];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
    history.messages = [{ ...message, timestamp: new Date(startedAt + 3000).toISOString() }];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "sent");
    assert.equal(history.posts, 1);
});

test("webhook reconciliation requires history to cover the entire send window", async context => {
    const { store, sender, history, message } = await fixture(context);
    history.messages = [message, ...Array.from({ length: 99 }, (_value, index) => ({ ...message, id: String(300 + index), content: "unrelated" }))];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
    const attempt = store.db.prepare("SELECT started_at FROM delivery_attempts").get() as any;
    history.messages[99].timestamp = new Date(attempt.started_at - 2000).toISOString();
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain", "The lower boundary may contain more messages on the next page");
    history.messages[99].timestamp = new Date(attempt.started_at - 2001).toISOString();
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "sent");
    assert.equal(history.posts, 1);
});

test("webhook reconciliation excludes identical messages posted during preflight", async context => {
    let clock = Date.now();
    context.mock.method(Date, "now", () => clock += 1000);
    const { store, sender, history, message } = await fixture(context);
    const sink = store.db.prepare("SELECT created_at FROM sink_deliveries").get() as any;
    history.messages = [{ ...message, timestamp: new Date(sink.created_at - 3000).toISOString() }];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
    assert.equal((store.db.prepare("SELECT started_at FROM delivery_attempts").get() as any).started_at, sink.created_at);
    history.messages = [{ ...message, timestamp: new Date(sink.created_at + 1000).toISOString() }];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "sent");
    assert.equal(history.posts, 1);
});

test("legacy webhook records use the persisted send intent and retain unprovable retry windows", async context => {
    const { store, sender, history, message } = await fixture(context);
    const sink = store.db.prepare("SELECT created_at FROM sink_deliveries").get() as any;
    store.db.prepare("UPDATE delivery_attempts SET started_at=?").run(sink.created_at - 10_000);
    history.messages = [{ ...message, timestamp: new Date(sink.created_at - 5000).toISOString() }];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
    history.messages = [message];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs").get() as any).state, "sent");
    const legacyRetry = await fixture(context);
    legacyRetry.store.db.prepare("UPDATE sink_deliveries SET created_at=created_at-60000").run();
    legacyRetry.history.messages = [legacyRetry.message];
    await legacyRetry.sender.reconcile();
    assert.equal((legacyRetry.store.db.prepare("SELECT state FROM jobs").get() as any).state, "uncertain");
    assert.equal(legacyRetry.history.posts, 1);
});

test("reconciled older sends do not create false overlapping windows for identical payloads", async context => {
    const { store, sender, history, message, job } = await fixture(context);
    const previous = store.enqueue(job.message_key, "deliver", "route", "5", 1, { content: "hello" }, job.config_hash);
    const earlier = Date.now() - 60 * 60_000;
    store.db.prepare("UPDATE jobs SET state='sent' WHERE id=?").run(previous);
    store.db.prepare("INSERT INTO sink_deliveries VALUES(?,?, 'webhook:9','5','','sent','201',?,?)").run(previous, previous, earlier, Date.now());
    history.messages = [message];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs WHERE id=?").get(job.id) as any).state, "uncertain", "Legacy sends without attempt records must remain conservative");
    store.db.prepare("INSERT INTO delivery_attempts(job_id,started_at,finished_at,outcome) VALUES(?,?,?,'uncertain')").run(previous, earlier, earlier + 5000);
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT state FROM jobs WHERE id=?").get(job.id) as any).state, "sent");
    assert.equal(history.posts, 1);
});

test("overlapping identical webhook sends remain uncertain and network failures are summarized safely", async context => {
    const { store, sender, history, message, event, events } = await fixture(context);
    const second = { ...event, eventId: "test:101", message: { ...event.message, id: "101" } };
    store.ingest(second, JSON.stringify(second));
    planMessages(store, []);
    await sender.send(store.claim("deliver"));
    history.messages = [message];
    await sender.reconcile();
    assert.equal((store.db.prepare("SELECT count(*) AS total FROM jobs WHERE state='uncertain'").get() as any).total, 2);
    history.fail = true;
    await sender.reconcile();
    assert.deepEqual(events, [{ event: "delivery_reconciliation_deferred", failed: 2, reason: "discord_dns_failed" }]);
    assert.equal(history.posts, 2);
});

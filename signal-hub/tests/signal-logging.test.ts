import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { test, TestContext } from "node:test";

import { refreshHealthAlerts } from "../src/alerts.js";
import { validateSnapshot } from "../src/config.js";
import { planMessages } from "../src/queue.js";
import { runExtraction } from "../src/signal.js";
import { openStore } from "../src/storage.js";

function fixture(context: TestContext, providerBaseUrl = "http://127.0.0.1:1/v1", content = "Confidential entry content") {
    const store = openStore(":memory:");
    context.after(() => store.close());
    store.installConfig(validateSnapshot({
        routes: [{ routeId: "route", name: "Signal route", enabled: true, serverId: "2", channelId: "3", targetChannelId: "5" }],
        signal: { enabled: true, providerBaseUrl, model: "test-model", timeoutMs: 1000,
            targetChannelId: "6", routes: [{ routeId: "route", enabled: true, tickerWhitelistEnabled: true, tickerWhitelist: ["AAPL"] }] },
    }));
    const event = {
        schemaVersion: 2 as const, eventId: "test:100", eventType: "MESSAGE_CREATE" as const, capturedAt: new Date().toISOString(),
        accountId: "1", serverId: "2", channelId: "3", excludedServerIds: [],
        message: { id: "100", author: { id: "4" }, content, type: 0 },
    };
    store.ingest(event, JSON.stringify(event));
    planMessages(store, []);
    const events: any[] = [];
    const log = (event: string, fields: any) => events.push({ event, ...fields });
    return { store, event, job: store.claim("extract"), events, log };
}

async function provider(context: TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void) {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    context.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}/v1`;
}

test("LLM completion logs model, route, whitelist outcome, timings and cached reuse without content or credentials", async context => {
    let calls = 0;
    const baseUrl = await provider(context, (_request, response) => {
        calls++;
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ kind: "signal", reason: "Entry", signals: [
            { kind: "equity_entry", ticker: "AAPL", side: "long", entryPrice: 100 },
            { kind: "equity_entry", ticker: "MSFT", side: "long", entryPrice: 200 },
        ] }) } }] }));
    });
    const { store, job, events, log } = fixture(context, baseUrl);
    await runExtraction(store, job, "private-api-key", [], log);
    assert.equal(events[0].event, "signal_extraction_started");
    const result = events[1];
    assert.equal(result.event, "signal_extraction_finished");
    assert.equal(result.routeName, "Signal route");
    assert.equal(result.model, "test-model");
    assert.equal(result.source, "llm");
    assert.equal(result.modelRequested, true);
    assert.equal(result.signalCount, 2);
    assert.equal(result.acceptedSignals, 1);
    assert.equal(result.deliveryJobs, 1);
    assert.ok(result.durationMs >= 0);
    await runExtraction(store, job, undefined, [], log);
    assert.equal(calls, 1);
    assert.equal(events[2].source, "cache");
    assert.equal(events[2].modelRequested, false);
    assert.doesNotMatch(JSON.stringify(events), /private-api-key|Confidential entry content|Entry|AAPL|MSFT/);
});

test("deterministic no-signal results are distinguished from actual LLM requests", async context => {
    const { store, job, events, log } = fixture(context, undefined, "+36% GAINER");
    await runExtraction(store, job, "private-api-key", [], log);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "signal_extraction_finished");
    assert.equal(events[0].source, "rules");
    assert.equal(events[0].modelRequested, false);
    assert.equal(events[0].result, "irrelevant");
    assert.equal(events[0].deliveryJobs, 0);
});

test("an irrelevant model response records a completed request with zero deliveries", async context => {
    const baseUrl = await provider(context, (_request, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ kind: "irrelevant", reason: "No entry", signals: [] }) } }] }));
    });
    const { store, job, events, log } = fixture(context, baseUrl);
    await runExtraction(store, job, "private-api-key", [], log);
    const result = events.at(-1);
    assert.equal(result.event, "signal_extraction_finished");
    assert.equal(result.result, "irrelevant");
    assert.equal(result.source, "llm");
    assert.equal(result.modelRequested, true);
    assert.equal(result.signalCount, 0);
    assert.equal(result.deliveryJobs, 0);
});

test("provider HTTP and schema errors retain safe categories, retry state and timing", async context => {
    for (const status of [401, 429, 503, 200]) {
        const baseUrl = await provider(context, (_request, response) => {
            response.writeHead(status, { "Content-Type": "application/json" });
            response.end(JSON.stringify(status === 200 ? { choices: [{ message: { content: "private invalid response" } }] }
                : { error: { message: "private-api-key Confidential entry content", type: "provider_error" } }));
        });
        const { store, job, events, log } = fixture(context, baseUrl);
        await runExtraction(store, job, "private-api-key", [], log);
        const result = events.at(-1);
        assert.equal(result.event, "signal_extraction_failed");
        assert.equal(result.code, status === 200 ? "model_invalid_response" : `model_http_${status}`);
        assert.equal(result.status, status === 200 ? 0 : status);
        assert.equal(result.state, "pending");
        assert.ok(result.retryAt > Date.now());
        assert.ok(result.durationMs >= 0);
        assert.doesNotMatch(JSON.stringify(events), /private-api-key|Confidential entry content|private invalid response/);
        refreshHealthAlerts(store);
        assert.equal((store.db.prepare("SELECT active FROM alerts WHERE code='signal_extraction'").get() as any).active, 1);
        store.db.prepare("UPDATE jobs SET state='done',error='' WHERE id=?").run(job.id);
        refreshHealthAlerts(store);
        assert.equal((store.db.prepare("SELECT active FROM alerts WHERE code='signal_extraction'").get() as any).active, 0);
    }
});

test("model timeouts and absent credentials remain retryable with actionable logs", async context => {
    const baseUrl = await provider(context, () => {});
    const { store, job, events, log } = fixture(context, baseUrl);
    await runExtraction(store, job, "private-api-key", [], log);
    assert.equal(events.at(-1).code, "model_request_timeout");
    await runExtraction(store, job, undefined, [], log);
    assert.equal(events.at(-1).code, "missing_model_key");
    assert.equal(events.at(-1).modelRequested, false);
});

test("expired and vetoed extractions record skip reasons without calling the model", async context => {
    const { store, job, event, events, log } = fixture(context);
    event.message = { ...event.message, timestamp: new Date(Date.now() - 16 * 60_000).toISOString() } as any;
    store.db.prepare("UPDATE messages SET envelope=?").run(JSON.stringify(event));
    await runExtraction(store, job, "private-api-key", [], log);
    assert.equal(events[0].event, "signal_extraction_skipped");
    assert.equal(events[0].reason, "stale_signal");
    store.setMetadata("paused", "true");
    await runExtraction(store, job, "private-api-key", [], log);
    assert.equal(events[1].reason, "current_safety_or_config_veto");
});

test("attachment-only messages complete extraction without a model call or a delivery warning", async context => {
    const { store, job, event, events, log } = fixture(context);
    event.message = { ...event.message, content: "", attachments: [{ id: "101", filename: "image.png", url: "https://example.com/image.png" }] } as any;
    store.db.prepare("UPDATE messages SET envelope=?").run(JSON.stringify(event));
    await runExtraction(store, job, undefined, [], log);
    const result = store.db.prepare("SELECT state,error FROM jobs WHERE id=?").get(job.id) as any;
    assert.equal(result.state, "done");
    assert.equal(result.error, "no_signal_text");
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "signal_extraction_skipped");
    assert.equal(events[0].reason, "no_signal_text");
    refreshHealthAlerts(store);
    assert.equal((store.db.prepare("SELECT count(*) AS total FROM alerts WHERE active=1").get() as any).total, 0);
    assert.ok(store.db.prepare("SELECT 1 FROM jobs WHERE kind='deliver' AND state='pending'").get());
    assert.equal(JSON.parse((store.db.prepare("SELECT envelope FROM messages").get() as any).envelope).message.attachments.length, 1);
});

test("disabling signal extraction during a model call retains the result but does not queue deliveries", async context => {
    const baseUrl = await provider(context, (_request, response) => {
        const config = store.config()!.snapshot;
        store.installConfig({ ...config, signal: { ...config.signal, enabled: false } });
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ kind: "signal", reason: "Entry", signals: [{ kind: "equity_entry", ticker: "AAPL", side: "long", entryPrice: 100 }] }) } }] }));
    });
    const { store, job, events, log } = fixture(context, baseUrl);
    await runExtraction(store, job, "private-api-key", [], log);
    assert.equal(events.at(-1).reason, "config_changed_during_extraction");
    assert.equal((store.db.prepare("SELECT count(*) AS total FROM jobs WHERE kind='signal'").get() as any).total, 0);
    assert.equal((store.db.prepare("SELECT count(*) AS total FROM extractions").get() as any).total, 1);
});

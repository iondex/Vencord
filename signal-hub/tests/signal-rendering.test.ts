import assert from "node:assert/strict";
import { test } from "node:test";

import type { CaptureEnvelope } from "../contracts/ingest.js";
import { parseExtractionResponse } from "../src/reference/signal-schema.js";
import { renderSignalAlert, signalSender } from "../src/signal-rendering.js";

function capture(message: Record<string, any> = {}): CaptureEnvelope {
    return {
        schemaVersion: 2, eventId: "test:100", eventType: "MESSAGE_CREATE", capturedAt: "2026-11-17T00:00:00.000Z",
        accountId: "1", serverId: "2", channelId: "3", parentChannelId: "30", excludedServerIds: [],
        message: { id: "100", author: { id: "4", username: "Trader" }, ...message },
    };
}

function signals(entries: unknown[] = [{ kind: "equity_entry", ticker: "AAPL", side: "long", entryPrice: 100 }]) {
    return parseExtractionResponse(JSON.stringify({ kind: "signal", reason: "New entry", signals: entries })).signals;
}

test("signal rendering includes the sender, readable option and equity entries, optional position, risk and contract", () => {
    const output = renderSignalAlert(capture(), signals([
        { kind: "option_entry", ticker: "SPY261120C00600000", underlyingTicker: "SPY", contractTicker: "O:SPY261120C00600000", expiration: "2026-11-20", strike: 600, side: "call", optionPrice: 1.25, positionSize: "1/4 position", riskNotes: ["Lotto", "Stop below 1"] },
        { kind: "option_entry", ticker: "QQQ", expiration: "2026-11-20", strike: 500, side: "put", optionPrice: null },
        { kind: "equity_entry", ticker: "NVDA", side: "short", entryPrice: 150 },
        { kind: "equity_entry", ticker: "AAPL", side: "long", entryPrice: null },
    ]), "New entries\nMore details");
    assert.match(output, /\*\*发送者: Trader\*\*/);
    assert.match(output, /- SPY 2026-11-20 600C @ 1\.25/);
    assert.match(output, /合约: O:SPY261120C00600000/);
    assert.match(output, /仓位: 1\/4 position/);
    assert.match(output, /风险: Lotto; Stop below 1/);
    assert.match(output, /- QQQ 2026-11-20 500P @ N\/A/);
    assert.match(output, /- NVDA SHORT @ 150/);
    assert.match(output, /- AAPL LONG @ N\/A/);
    assert.match(output, /原文:\n> New entries\n> More details/);
    assert.doesNotMatch(output, /来源|undefined|null/);
});

test("signal rendering uses New York time with daylight saving and falls back to capture time", () => {
    for (const [timestamp, expected] of [
        ["2026-07-12T14:30:00.000Z", "2026-07-12 10:30:00 ET"],
        ["2026-01-12T14:30:00.000Z", "2026-01-12 09:30:00 ET"],
        ["2026-11-17T08:00:00+08:00", "2026-11-16 19:00:00 ET"],
        [undefined, "2026-11-16 19:00:00 ET"],
    ]) {
        assert.ok(renderSignalAlert(capture({ timestamp }), signals(), "entry").includes(`时间: ${expected}`));
    }
});

test("sender resolution prefers the current message nickname, display name, username and stable fallback", () => {
    for (const [message, expected] of [
        [{ member: { nick: "Server Nickname" }, author: { id: "4", globalName: "Display", username: "username" } }, "Server Nickname"],
        [{ author: { id: "4", globalName: "Display", global_name: "Wire Name", username: "username" } }, "Display"],
        [{ author: { id: "4", globalName: "  ", global_name: "Wire Name", username: "username" } }, "Wire Name"],
        [{ webhook_id: "9", author: { id: "9", username: "Webhook Trader", bot: true } }, "Webhook Trader"],
        [{ author: { id: "4" }, referenced_message: { author: { username: "Reply Author" } } }, "用户 4"],
        [{ author: null }, "未知发送者"],
        [{ author: { id: "<@7>" } }, "未知发送者"],
        [{ member: { nick: "<@7>" }, author: { username: "Actual Sender" } }, "Actual Sender"],
    ] as const) {
        assert.equal(signalSender(capture(message)), expected);
    }
});

test("sender text cannot inject new alert lines, markdown or mentions and source links stay removed", () => {
    const event = capture({ author: { id: "4", globalName: "**Trader** <@7> <#3> @everyone\nDetails" } });
    const output = renderSignalAlert(event, signals(), "Entry <@7> <@&8> <#3> @everyone @here\nhttps://discord.com/channels/2/3/100\n[origin](https://discord.com/channels/2/30/101)");
    assert.equal(output.split("\n")[2], "**发送者: \\*\\*Trader\\*\\* Details**");
    assert.doesNotMatch(output, /<@|<#|@everyone|@here|discord\.com\/channels|origin/);
    const fallback = capture({ author: { globalName: "[origin](https://discord.com/channels/2/3/100)", username: "Username" } });
    assert.equal(signalSender(fallback), "Username");
});

test("sender resolution accepts cached MessageStore nicknames", () => {
    assert.equal(signalSender(capture({ nick: "Cached Nickname", author: { globalName: "Display", username: "username" } })), "Cached Nickname");
    assert.equal(signalSender(capture({ nick: "<@7>", author: { username: "username" } })), "username");
});

test("webhook usernames take precedence over cached member and display metadata", () => {
    for (const identity of [{ webhook_id: "9" }, { webhookId: "9" }]) {
        assert.equal(signalSender(capture({ ...identity, member: { nick: "Cached Member" }, nick: "Cached Nickname", author: { id: "9", globalName: "Display", username: "Webhook Trader" } })), "Webhook Trader");
    }
});

test("long signal content stays within the existing message budget without breaking Unicode", () => {
    const event = capture({ author: { globalName: "😀".repeat(100) } });
    const output = renderSignalAlert(event, signals(), "😀".repeat(3000));
    assert.ok(signalSender(event).length <= 80);
    assert.ok(output.length <= 1900);
    assert.ok(output.endsWith("..."));
    assert.doesNotMatch(output, /[\uD800-\uDFFF]/u);
    assert.match(output, /AAPL LONG @ 100/);
    assert.doesNotMatch(renderSignalAlert(event, signals(), ""), /原文:/);
});

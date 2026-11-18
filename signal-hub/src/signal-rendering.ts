import type { CaptureEnvelope } from "../contracts/ingest.js";
import type { ExtractedEntrySignal } from "./reference/signal-schema.js";
import { clip, sanitizeForwardText } from "./rendering.js";

const newYorkTimeFormatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function inlineText(value: unknown, event: CaptureEnvelope) {
    return typeof value === "string" ? sanitizeForwardText(value, event).replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim() : "";
}

export function signalSender(event: CaptureEnvelope) {
    const { author, member } = event.message;
    const names = event.message.webhook_id || event.message.webhookId ? [author?.username]
        : [member?.nick, event.message.nick, author?.globalName, author?.global_name, author?.username];
    for (const candidate of names) {
        const name = inlineText(candidate, event);
        if (name) return clip(name, 80);
    }
    return /^\d{1,32}$/.test(author?.id) ? `用户 ${author.id}` : "未知发送者";
}

function formatSignalTime(value: string) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return value;
    const parts = Object.fromEntries(newYorkTimeFormatter.formatToParts(date).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ET`;
}

export function renderSignalAlert(event: CaptureEnvelope, signals: ExtractedEntrySignal[], content: string) {
    const sender = signalSender(event).replace(/[\\*_`~|[\]()>]/g, "\\$&");
    const entries: string[] = [];
    for (const signal of signals) {
        if (signal.kind === "equity_entry") entries.push(`- ${signal.ticker} ${signal.side ? signal.side.toUpperCase() : "N/A"} @ ${signal.entryPrice ?? "N/A"}`);
        else {
            const ticker = signal.underlyingTicker || signal.ticker;
            entries.push(`- ${ticker} ${signal.expiration} ${signal.strike}${signal.side === "call" ? "C" : "P"} @ ${signal.optionPrice ?? "N/A"}`);
            const contract = signal.contractTicker || signal.ticker;
            if (contract !== ticker) entries.push(`  合约: ${contract}`);
        }
        const position = inlineText(signal.positionSize, event);
        const risk = (signal.riskNotes ?? []).map(note => inlineText(note, event)).filter(Boolean).join("; ");
        if (position) entries.push(`  仓位: ${clip(position, 160)}`);
        if (risk) entries.push(`  风险: ${clip(risk, 240)}`);
    }
    const quote = sanitizeForwardText(content, event).split("\n").filter(line => line.trim()).map(line => `> ${line}`).join("\n");
    const text = sanitizeForwardText([
        "**入场信号**", "", `**发送者: ${sender}**`,
        `时间: ${formatSignalTime(event.message.timestamp ?? event.capturedAt)}`, "", "标的:", ...entries,
        ...(quote ? ["", "原文:", quote] : []),
    ].join("\n"), event);
    return text.length > 1900 ? `${clip(text, 1897)}...` : text;
}

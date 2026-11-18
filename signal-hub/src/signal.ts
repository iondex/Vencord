import OpenAI from "openai";

import { signalEnabled } from "./config.js";
import type { HubLog } from "./logging.js";
import { executable } from "./queue.js";
import { createOpenAICompatibleClient, ExtractionValidationError, extractMessageSignal } from "./reference/signal-model.js";
import { evaluateText } from "./routing.js";
import { renderSignalAlert, signalSender } from "./signal-rendering.js";
import { Store } from "./storage.js";

function normalizeTicker(value: string) { return value.trim().replace(/^\$/, "").toUpperCase(); }

export async function runExtraction(store: Store, job: any, apiKey: string | undefined, excludedServerIds: string[], log?: HubLog) {
    const startedAt = Date.now();
    const context = executable(store, job, excludedServerIds);
    const fields = {
        jobId: job.id, messageKey: job.message_key, routeId: job.route_id,
        routeName: context?.route.name ?? "",
        attempts: job.attempts,
    };
    function skip(state: string, reason: string) {
        store.db.prepare("UPDATE jobs SET state=?,error=? WHERE id=?").run(state, reason, job.id);
        log?.("signal_extraction_skipped", { ...fields, state, reason, durationMs: Date.now() - startedAt });
    }
    if (!context || !signalEnabled(context.config.snapshot, context.route.routeId)) {
        skip("held", "current_safety_or_config_veto");
        return;
    }
    const { event, config, route } = context;
    const input = evaluateText(event.message, route);
    if (input.reason !== "routed") {
        skip("held", "current_route_policy_veto");
        return;
    }
    if (!input.signalContent) {
        skip("done", "no_signal_text");
        return;
    }
    const signalTime = Date.parse(typeof event.message.timestamp === "string" ? event.message.timestamp : event.capturedAt);
    if (!Number.isFinite(signalTime) || Date.now() - signalTime > 15 * 60_000) {
        skip("review", "stale_signal");
        return;
    }
    let source = "cache";
    let modelRequested = false;
    try {
        const existing = store.db.prepare("SELECT result FROM extractions WHERE message_key=? AND route_id=?").get(job.message_key, route.routeId) as any;
        let result = existing ? JSON.parse(existing.result) : undefined;
        if (!result) {
            source = "llm";
            if (!apiKey) throw new Error("missing_model_key");
            const client = createOpenAICompatibleClient({ apiKey, baseURL: config.snapshot.signal.providerBaseUrl || undefined, timeoutMs: config.snapshot.signal.timeoutMs });
            result = await extractMessageSignal({
                client, provider: "openai-compatible", model: config.snapshot.signal.model,
                maxRetries: 0,
                logger: event => {
                    if (event.source) source = event.source;
                    if (event.event === "signal_extract_started") {
                        modelRequested = true;
                        log?.("signal_extraction_started", { ...fields, model: config.snapshot.signal.model, source, inputChars: input.signalContent.length });
                    }
                },
                message: {
                    messageId: event.message.id, routeName: route.name, signalTime: event.message.timestamp ?? event.capturedAt,
                    analyst: signalSender(event), channelId: event.channelId,
                    content: input.signalContent,
                },
            });
        }
        store.db.prepare("INSERT OR IGNORE INTO extractions VALUES(?,?,?,?)").run(job.message_key, route.routeId, JSON.stringify(result), Date.now());
        let acceptedSignals = 0;
        let deliveryJobs = 0;
        const completed = store.transaction(() => {
            const current = executable(store, job, excludedServerIds);
            if (!current || !signalEnabled(current.currentConfig.snapshot, route.routeId)) {
                skip("held", "config_changed_during_extraction");
                return false;
            }
            const routeConfig = current.config.snapshot.signal.routes.find(item => item.routeId === route.routeId);
            const signals = result.kind === "signal" ? result.signals.filter((signal: any) => !routeConfig?.tickerWhitelistEnabled
                || routeConfig.tickerWhitelist.some(ticker => normalizeTicker(ticker) === normalizeTicker(signal.underlyingTicker ?? signal.ticker))) : [];
            acceptedSignals = signals.length;
            if (signals.length) {
                const content = renderSignalAlert(event, signals, input.text);
                const targets = [current.config.snapshot.signal.targetChannelId];
                const indexTarget = current.config.snapshot.signal.indexTargetChannelId;
                if (indexTarget && !targets.includes(indexTarget) && signals.some((signal: any) => /^(SPY|QQQ|SPX|IWM)$/.test(normalizeTicker(signal.underlyingTicker ?? signal.ticker)))) targets.push(indexTarget);
                for (const target of targets) store.enqueue(job.message_key, "signal", route.routeId, target, 0, { content, allowed_mentions: { parse: [] } }, current.config.hash);
                deliveryJobs = targets.length;
            }
            store.db.prepare("UPDATE jobs SET state='done',error='' WHERE id=?").run(job.id);
            return true;
        });
        if (completed) log?.("signal_extraction_finished", {
            ...fields, model: config.snapshot.signal.model, source, modelRequested, result: result.kind,
            signalCount: result.signals.length, acceptedSignals, deliveryJobs, durationMs: Date.now() - startedAt,
        });
    } catch (error) {
        const code = error instanceof Error && error.message === "missing_model_key" ? "missing_model_key"
            : error instanceof OpenAI.APIConnectionTimeoutError ? "model_request_timeout"
                : error instanceof OpenAI.APIConnectionError ? "model_connection_failed"
                    : error instanceof OpenAI.APIError && error.status ? `model_http_${error.status}`
                        : error instanceof ExtractionValidationError || error instanceof SyntaxError ? "model_invalid_response" : "signal_extraction_failed";
        store.retryDelivery(job.id, code);
        const state = store.db.prepare("SELECT state,due_at FROM jobs WHERE id=?").get(job.id) as any;
        log?.("signal_extraction_failed", {
            ...fields, model: config.snapshot.signal.model, source, modelRequested, code,
            status: error instanceof OpenAI.APIError ? error.status ?? 0 : 0,
            state: state.state, retryAt: state.due_at, durationMs: Date.now() - startedAt,
        });
        store.alert("signal_extraction", "Signal extraction failed; ordinary forwarding continues and extraction work is retained");
    }
}

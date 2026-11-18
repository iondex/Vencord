import { isDeepStrictEqual } from "node:util";

import { digest } from "./config.js";
import type { HubLog } from "./logging.js";
import { discordNetworkFailure } from "./network.js";
import { executable } from "./queue.js";
import { snowflakeBefore } from "./reconciliation.js";
import { targetOverlapsSource } from "./routing.js";
import { Store } from "./storage.js";

export interface DiscordSecrets {
    botToken?: string;
    webhooks?: Record<string, string>;
}

function webhookPayloadMatches(body: any, message: any) {
    if (Object.keys(body).some(key => !["content", "embeds", "allowed_mentions"].includes(key))) return false;
    if (message.edited_timestamp || message.attachments?.length || message.components?.length) return false;
    if ((!body.content && !body.embeds?.length) || (body.content ?? "") !== (message.content ?? "")) return false;
    const embeds = (values: any[] = []) => values.map(embed => {
        const result: Record<string, any> = {};
        for (const key of ["title", "description", "url", "color", "timestamp"]) if (embed[key] !== undefined) {
            result[key] = key === "timestamp" && Number.isFinite(Date.parse(embed[key])) ? new Date(embed[key]).toISOString() : embed[key];
        }
        for (const [key, fields] of Object.entries({ author: ["name", "url", "icon_url"], footer: ["text", "icon_url"], image: ["url"], thumbnail: ["url"] })) {
            if (embed[key]) result[key] = Object.fromEntries(fields.filter(field => embed[key][field] !== undefined).map(field => [field, embed[key][field]]));
        }
        if (embed.fields?.length) result.fields = embed.fields.map((field: any) => ({ name: field.name, value: field.value, inline: field.inline === true }));
        return result;
    });
    return isDeepStrictEqual(embeds(body.embeds), embeds(message.embeds));
}

export function createDiscordSender(store: Store, secrets: DiscordSecrets, excludedServerIds: string[], fetcher: typeof fetch = fetch, log?: HubLog) {
    const identities = new Map<string, { identity: string; channel: any; url: string; headers: Record<string, string>; webhook: boolean; expiresAt: number; }>();
    async function request(url: string, init: RequestInit = {}) {
        return fetcher(url, { ...init, signal: AbortSignal.timeout(15_000), redirect: "error" });
    }
    async function resolve(target: string, profileRequired = false) {
        if (profileRequired && !secrets.webhooks?.[target]) throw new Error("missing_discord_webhook");
        const cached = identities.get(target);
        if (cached && cached.expiresAt > Date.now() && (!profileRequired || cached.webhook)) return cached;
        const botHeaders = { Authorization: `Bot ${secrets.botToken ?? ""}` };
        let identity: string;
        let url: string;
        let headers: Record<string, string>;
        let webhook = false;
        if (secrets.webhooks?.[target]) {
            const endpoint = new URL(secrets.webhooks[target]);
            if (endpoint.origin !== "https://discord.com" || !/^\/api(?:\/v\d+)?\/webhooks\/\d+\/[^/]+$/.test(endpoint.pathname)) throw new Error("invalid_webhook_url");
            const response = await request(endpoint.toString());
            if (!response.ok) throw new Error("webhook_identity_unavailable");
            const data = await response.json();
            if (data.channel_id !== target || !data.id) throw new Error("webhook_channel_mismatch");
            identity = `webhook:${data.id}`;
            endpoint.searchParams.set("wait", "true");
            url = endpoint.toString();
            headers = {};
            webhook = true;
        } else {
            if (!secrets.botToken) throw new Error("missing_discord_bot_token");
            const response = await request("https://discord.com/api/v10/users/@me", { headers: botHeaders });
            if (!response.ok) throw new Error("bot_identity_unavailable");
            const user = await response.json();
            if (!user.id || !user.bot) throw new Error("discord_identity_not_bot");
            identity = `bot:${user.id}`;
            url = `https://discord.com/api/v10/channels/${target}/messages`;
            headers = botHeaders;
        }
        if (!secrets.botToken) throw new Error("bot_token_required_to_verify_channel_safety");
        const channelResponse = await request(`https://discord.com/api/v10/channels/${target}`, { headers: botHeaders });
        if (!channelResponse.ok) throw new Error("target_channel_unresolved");
        const channel = await channelResponse.json();
        if (channel.id !== target || !channel.guild_id) throw new Error("target_channel_invalid");
        const resolved = { identity, channel, url, headers, webhook, expiresAt: Date.now() + 300_000 };
        identities.set(target, resolved);
        return resolved;
    }

    async function send(job: any) {
        const startedAt = Date.now();
        const context = executable(store, job, excludedServerIds);
        if (!context) {
            store.db.prepare("UPDATE jobs SET state='held',error='current_safety_or_config_veto' WHERE id=?").run(job.id);
            return;
        }
        const rateLimitedUntil = Math.max(Number(store.metadata("discord_rate_limit") ?? 0), Number(store.metadata(`discord_rate_limit:${job.target}`) ?? 0));
        if (rateLimitedUntil > Date.now()) {
            store.db.prepare("UPDATE jobs SET state='pending',due_at=? WHERE id=?").run(rateLimitedUntil, job.id);
            return;
        }
        if (job.kind === "signal") {
            const timestamp = Date.parse(context.event.message.timestamp ?? context.event.capturedAt);
            if (!Number.isFinite(timestamp) || Date.now() - timestamp > 15 * 60_000) {
                store.db.prepare("UPDATE jobs SET state='review',error='stale_signal' WHERE id=?").run(job.id);
                return;
            }
        }
        const attemptId = store.db.prepare("INSERT INTO delivery_attempts(job_id,started_at,outcome) VALUES(?,?,'preflight')").run(job.id, Date.now()).lastInsertRowid;
        const finishAttempt = (outcome: string, status = 0, error = "") => {
            store.db.prepare("UPDATE delivery_attempts SET finished_at=?,outcome=?,status=?,error=? WHERE id=?").run(Date.now(), outcome, status, error, attemptId);
        };
        let target: Awaited<ReturnType<typeof resolve>>;
        const profile = context.config.snapshot.profiles.find(candidate => candidate.targetChannelId === job.target);
        const displayName = typeof profile?.displayName === "string" ? profile.displayName.trim().slice(0, 80) : "";
        const avatarUrl = typeof profile?.avatarUrl === "string" ? profile.avatarUrl.trim() : "";
        try {
            target = await resolve(job.target, Boolean(displayName || avatarUrl));
            if (targetOverlapsSource(context.currentConfig.snapshot, target.channel)
                || [job.target, target.channel.parent_id].includes(context.event.channelId)
                || (context.event.parentChannelId && job.target === context.event.parentChannelId)) throw new Error("target_source_overlap");
        } catch (error) {
            const code = error instanceof Error && [
                "invalid_webhook_url", "webhook_identity_unavailable", "webhook_channel_mismatch", "missing_discord_bot_token", "missing_discord_webhook",
                "bot_identity_unavailable", "discord_identity_not_bot", "bot_token_required_to_verify_channel_safety",
                "target_channel_unresolved", "target_channel_invalid", "target_source_overlap",
            ].includes(error.message) ? error.message : discordNetworkFailure(error) ?? "target_safety_not_established";
            finishAttempt("preflight_failed", 0, code);
            store.retryDelivery(job.id, code);
            store.alert("discord_safety", `Discord target identity or route safety could not be confirmed (${code}); affected sends are paused`);
            return;
        }
        const revalidated = executable(store, job, excludedServerIds);
        if (!revalidated || targetOverlapsSource(revalidated.currentConfig.snapshot, target.channel)) {
            finishAttempt("held", 0, "config_changed_during_preflight");
            store.db.prepare("UPDATE jobs SET state='held',error='config_changed_during_preflight' WHERE id=?").run(job.id);
            return;
        }
        const nonce = digest(job.id).slice(0, 24);
        const sendStartedAt = Date.now();
        store.transaction(() => {
            store.db.prepare("INSERT OR IGNORE INTO sender_history VALUES(?,?,?,?,?)").run(target.identity, job.target, target.channel.parent_id ?? "", target.channel.guild_id, sendStartedAt);
            store.db.prepare("INSERT INTO sink_deliveries VALUES(?,?,?,?,?,'intent','',?,?) ON CONFLICT(delivery_key) DO UPDATE SET identity=excluded.identity,state='intent',created_at=excluded.created_at,updated_at=excluded.updated_at")
                .run(job.id, job.id, target.identity, job.target, nonce, sendStartedAt, sendStartedAt);
            store.db.prepare("UPDATE jobs SET state='sending',lease_until=? WHERE id=?").run(sendStartedAt + 60_000, job.id);
            store.db.prepare("UPDATE delivery_attempts SET outcome='sending',started_at=? WHERE id=?").run(sendStartedAt, attemptId);
        });
        let responseStatus = 0;
        let messageId: string;
        try {
            const response = await request(target.url, {
                method: "POST", headers: { ...target.headers, "Content-Type": "application/json" },
                body: JSON.stringify({ ...JSON.parse(job.body), ...(target.webhook
                    ? { ...(displayName ? { username: displayName } : {}), ...(avatarUrl ? { avatar_url: avatarUrl } : {}) }
                    : { nonce, enforce_nonce: true }) }),
            });
            responseStatus = response.status;
            if (response.status >= 400 && response.status < 500 && response.status !== 408) {
                let retryMs = 0;
                let globallyLimited = false;
                if (response.status === 429) {
                    try {
                        const limit = await response.json();
                        retryMs = Math.max(1000, Math.min(3_600_000, Number(limit.retry_after) * 1000 || 1000));
                        globallyLimited = limit.global === true;
                    } catch {}
                }
                store.transaction(() => {
                    if (response.status === 429) store.setMetadata(globallyLimited ? "discord_rate_limit" : `discord_rate_limit:${job.target}`, String(Date.now() + retryMs));
                    finishAttempt("rejected", response.status, `discord_http_${response.status}`);
                    store.retryDelivery(job.id, `discord_http_${response.status}`, retryMs);
                    store.db.prepare("UPDATE sink_deliveries SET state='rejected',updated_at=? WHERE delivery_key=?").run(Date.now(), job.id);
                    if (response.status !== 429) store.alert("discord_rejected", `Discord rejected a delivery with HTTP ${response.status}; archived content and job retained`, "critical");
                });
                await response.body?.cancel().catch(() => {});
                return;
            }
            if (!response.ok) {
                await response.body?.cancel().catch(() => {});
                throw new Error("uncertain_discord_response");
            }
            const message = await response.json();
            if (!/^\d{1,32}$/.test(message.id) || message.channel_id !== job.target) throw new Error("uncertain_discord_ack");
            store.transaction(() => {
                finishAttempt("sent", response.status);
                store.db.prepare("UPDATE sink_deliveries SET state='sent',message_id=?,updated_at=? WHERE delivery_key=?").run(message.id, Date.now(), job.id);
                store.db.prepare("UPDATE jobs SET state='sent',error='' WHERE id=?").run(job.id);
            });
            messageId = message.id;
        } catch (error) {
            const reason = responseStatus >= 400 ? `discord_http_${responseStatus}` : discordNetworkFailure(error)
                ?? (error instanceof SyntaxError ? "discord_invalid_response"
                    : error instanceof Error && error.message === "uncertain_discord_ack" ? "discord_invalid_ack" : "discord_response_lost");
            store.transaction(() => {
                finishAttempt("uncertain", responseStatus, reason);
                store.db.prepare("UPDATE jobs SET state='uncertain',error='send_outcome_unknown' WHERE id=?").run(job.id);
                store.db.prepare("UPDATE sink_deliveries SET state='uncertain',updated_at=? WHERE delivery_key=?").run(Date.now(), job.id);
                store.alert("delivery_uncertain", "A Discord send has an uncertain outcome; reconciliation is required before retry", "critical");
            });
            return;
        }
        log?.("delivery_sent", {
            jobId: job.id, messageKey: job.message_key, routeId: job.route_id, routeName: context.route.name,
            kind: job.kind, target: job.target, messageId, attempts: job.attempts, durationMs: Date.now() - startedAt,
        });
    }

    async function reconcile() {
        if (!secrets.botToken) return;
        const cursor = store.metadata("reconciliation_cursor") ?? "";
        const query = store.db.prepare(`SELECT sink.*,job.body,job.route_id,job.config_hash,
            (SELECT started_at FROM delivery_attempts WHERE job_id=sink.job_id AND outcome='uncertain' ORDER BY id DESC LIMIT 1) AS started_at
            FROM sink_deliveries sink LEFT JOIN jobs job ON job.id=sink.job_id
            WHERE sink.state='uncertain' AND sink.delivery_key>? ORDER BY sink.delivery_key LIMIT 50`);
        let rows = query.all(cursor) as any[];
        if (!rows.length && cursor) rows = query.all("") as any[];
        let failed = 0;
        let reason = "";
        for (const row of rows) {
            try {
                const webhook = row.identity.startsWith("webhook:");
                if (webhook && (!row.body || !row.started_at || row.started_at > row.created_at)) continue;
                if (webhook) row.started_at = Math.max(row.started_at, row.created_at);
                const sendFinishedAt = Math.min(row.updated_at, row.started_at + 60_000);
                const before = webhook ? `&before=${snowflakeBefore(sendFinishedAt + 2001)}` : "";
                const response = await request(`https://discord.com/api/v10/channels/${row.target}/messages?limit=100${before}`, { headers: { Authorization: `Bot ${secrets.botToken}` } });
                if (!response.ok) {
                    failed++;
                    reason = `discord_http_${response.status}`;
                    await response.body?.cancel().catch(() => {});
                    if (response.status === 429) break;
                    continue;
                }
                const messages = await response.json();
                if (!Array.isArray(messages)) throw new Error("invalid_history_response");
                if (webhook && messages.length >= 100 && !messages.some(message => Date.parse(message.timestamp) < row.started_at - 2000)) continue;
                const matches = messages.filter(message => {
                    if (!/^\d{1,32}$/.test(message.id) || message.channel_id !== row.target) return false;
                    if (!webhook) return !message.webhook_id && String(message.nonce ?? "") === row.nonce && `bot:${message.author?.id}` === row.identity;
                    const timestamp = Date.parse(message.timestamp);
                    return `webhook:${message.webhook_id}` === row.identity && timestamp >= row.started_at - 2000 && timestamp <= sendFinishedAt + 2000
                        && webhookPayloadMatches(JSON.parse(row.body), message);
                });
                if (matches.length !== 1) continue;
                const [found] = matches;
                if (store.db.prepare("SELECT 1 FROM sink_deliveries WHERE message_id=? AND delivery_key<>?").get(found.id, row.delivery_key)) continue;
                if (webhook) {
                    const timestamp = Date.parse(found.timestamp);
                    const competing = store.db.prepare(`SELECT job.body FROM sink_deliveries sink JOIN jobs job ON job.id=sink.job_id
                        LEFT JOIN delivery_attempts attempt ON attempt.job_id=job.id AND attempt.outcome IN ('sending','sent','uncertain')
                        WHERE sink.identity=? AND sink.target=? AND sink.delivery_key<>? AND sink.state<>'rejected'
                        AND coalesce(attempt.started_at,sink.created_at)<=?
                        AND (CASE WHEN attempt.id IS NULL THEN sink.updated_at
                            ELSE min(CASE WHEN attempt.finished_at>0 THEN attempt.finished_at ELSE sink.updated_at END,attempt.started_at+60000)
                            END)>=?`).all(row.identity, row.target, row.delivery_key, timestamp + 2000, timestamp - 2000) as any[];
                    if (competing.some(candidate => webhookPayloadMatches(JSON.parse(candidate.body), found))) continue;
                }
                store.transaction(() => {
                    store.db.prepare("UPDATE sink_deliveries SET state='sent',message_id=?,updated_at=? WHERE delivery_key=?").run(found.id, Date.now(), row.delivery_key);
                    store.db.prepare("UPDATE jobs SET state='sent',error='' WHERE id=?").run(row.job_id);
                });
                log?.("delivery_sent", {
                    jobId: row.job_id, target: row.target, messageId: found.id, reconciled: true,
                    routeId: row.route_id ?? "", routeName: store.config(row.config_hash)?.snapshot.routes.find(route => route.routeId === row.route_id)?.name ?? "",
                });
            } catch (error) {
                failed++;
                reason = discordNetworkFailure(error) ?? "discord_reconciliation_response_invalid";
            } finally { store.setMetadata("reconciliation_cursor", row.delivery_key); }
        }
        if (failed) log?.("delivery_reconciliation_deferred", { failed, reason });
    }
    return { send, reconcile };
}

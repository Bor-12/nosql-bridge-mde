import { FilterLogEventsCommand, type CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { parseEvent, type RuntimeEvent } from '../events.js';

const overlapMs = 30_000;
const reconciliationMs = 30_000;
type EventConsumer = (event: RuntimeEvent, stream: string, historical: boolean) => void;

export class EcsLogs {
    private readonly recentEvents = new Map<string, number>();
    private readonly nextReconciliation = new Map<string, number>();

    constructor(private readonly client: CloudWatchLogsClient, private readonly startedAt: number) {}

    async read(group: string, streams: string[], signal: AbortSignal, accept: EventConsumer) {
        if (!streams.length) return;
        const now = Date.now();
        const startTime = Math.max(0, now - overlapMs);
        for (const [id, timestamp] of this.recentEvents) {
            if (timestamp < startTime) this.recentEvents.delete(id);
        }
        await this.scan(group, streams, startTime, now, signal, accept, false);
        if (now >= (this.nextReconciliation.get(group) ?? this.startedAt + reconciliationMs)) {
            // CloudWatch sorts by event time. Late ingestion can fall behind the live window.
            await this.reconcile(group, streams, signal, accept);
            this.nextReconciliation.set(group, now + reconciliationMs);
        }
    }

    async reconcile(group: string, streams: string[], signal: AbortSignal, accept: EventConsumer) {
        const endTime = Date.now() - overlapMs - 1;
        if (endTime >= 0) await this.scan(group, streams, undefined, endTime, signal, accept, true);
    }

    private async scan(group: string, streams: string[], startTime: number | undefined, endTime: number,
        signal: AbortSignal, accept: EventConsumer, historical: boolean) {
        for (let offset = 0; offset < streams.length; offset += 100) {
            const batch = streams.slice(offset, offset + 100);
            const requested = new Set(batch);
            const tokens = new Set<string>();
            let token: string | undefined;
            do {
                const page = await this.client.send(new FilterLogEventsCommand({
                    logGroupName: group, logStreamNames: batch, startTime, endTime, nextToken: token,
                    filterPattern: '"BRIDGE_EVENT"'
                }), { abortSignal: signal });
                for (const entry of page.events ?? []) {
                    if (!entry.logStreamName || !requested.has(entry.logStreamName) || !entry.message) continue;
                    const id = JSON.stringify([group, entry.logStreamName, entry.eventId ?? [entry.timestamp, entry.ingestionTime, entry.message]]);
                    if (this.recentEvents.has(id)) continue;
                    const event = parseEvent(entry.message);
                    if (!event) continue;
                    if (!historical) this.recentEvents.set(id, entry.timestamp ?? endTime);
                    accept(event, entry.logStreamName, historical);
                }
                token = page.nextToken;
                if (token && tokens.has(token)) throw new Error('CloudWatch repeated a log pagination token. Log completeness could not be verified.');
                if (token) tokens.add(token);
            } while (token);
        }
    }
}

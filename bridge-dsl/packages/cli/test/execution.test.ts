import { describe, expect, it } from 'vitest';
import { parseEvent, RunProgress, type RuntimeEvent } from '../src/execution/events.js';

const migrationId = '550e8400-e29b-41d4-a716-446655440000';
const event = (type: RuntimeEvent['type'], fields = {}): RuntimeEvent => ({ eventVersion: 1, type, migrationId, ...fields });


describe('migration evidence', () => {
    it('reports the gaps among confirmed WorkUnits once publication is known', () => {
        const progress = new RunProgress();
        progress.accept(event('STARTED'), 'orchestrator');
        expect(progress.unacknowledgedRanges()).toBeUndefined();
        progress.accept(event('PUBLISHED', { publishedWorkUnits: 8 }), 'orchestrator');
        for (const workUnitId of [5, 1, 2, 1]) {
            progress.accept(event('ACKNOWLEDGED', { workUnitId }), 'worker');
        }
        expect(progress.unacknowledgedRanges()).toEqual([
            { first: 0, last: 0 }, { first: 3, last: 4 }, { first: 6, last: 7 }
        ]);
    });
    it.each(['PROCESSING', 'ACKNOWLEDGED'] as const)('keeps processing when PUBLISHED arrives after %s', type => {
        const progress = new RunProgress();
        progress.accept(event(type, { workUnitId: 0 }), 'worker');
        progress.accept(event('STARTED'), 'orchestrator');
        expect(progress.state).toBe('PROCESSING');
        progress.accept(event('PUBLISHED', { publishedWorkUnits: 2 }), 'orchestrator');
        expect(progress.state).toBe('PROCESSING');
        expect(progress.expected).toBe(2);
    });
    it('keeps completion after late processing and publication but still honours failure', () => {
        const progress = new RunProgress();
        progress.accept(event('STARTED'), 'orchestrator');
        progress.accept(event('PUBLISHED', { publishedWorkUnits: 1 }), 'orchestrator');
        progress.accept(event('ACKNOWLEDGED', { workUnitId: 0 }), 'worker');
        for (const late of [event('PROCESSING', { workUnitId: 0 }), event('PUBLISHED', { publishedWorkUnits: 1 }), event('ACKNOWLEDGED', { workUnitId: 0 })]) {
            progress.accept(late, late.type === 'PUBLISHED' ? 'orchestrator' : 'worker');
            expect(progress.state).toBe('COMPLETED');
            expect(progress.completedUnits).toBe(1);
        }
        progress.accept(event('FAILED'), 'worker');
        progress.accept(event('ACKNOWLEDGED', { workUnitId: 0 }), 'worker');
        expect(progress.state).toBe('FAILED');
    });
    it('requires publication and distinct acknowledgements for the same migration', () => {
        const progress = new RunProgress();
        progress.accept(event('ACKNOWLEDGED', { workUnitId: 0 }), 'worker');
        progress.accept(event('STARTED'), 'orchestrator');
        progress.accept(event('PUBLISHED', { publishedWorkUnits: 2 }), 'orchestrator');
        progress.accept(event('ACKNOWLEDGED', { workUnitId: 0 }), 'worker');
        progress.accept(event('ACKNOWLEDGED', { workUnitId: 1, migrationId: '650e8400-e29b-41d4-a716-446655440000' }), 'worker');
        expect(progress.state).not.toBe('COMPLETED');
        progress.accept(event('ACKNOWLEDGED', { workUnitId: 1 }), 'worker');
        expect(progress.state).toBe('COMPLETED');
        expect(progress.completedUnits).toBe(2);
    });
    it('does not overwrite failure with late successes', () => {
        const progress = new RunProgress();
        progress.accept(event('STARTED'), 'orchestrator');
        progress.accept(event('FAILED'), 'worker');
        progress.accept(event('PUBLISHED', { publishedWorkUnits: 0 }), 'orchestrator');
        expect(progress.state).toBe('FAILED');
    });
    it('accepts an empty completed migration only after publication', () => {
        const progress = new RunProgress();
        progress.accept(event('STARTED'), 'orchestrator');
        expect(progress.state).toBe('STARTED');
        progress.accept(event('PUBLISHED', { publishedWorkUnits: 0 }), 'orchestrator');
        expect(progress.state).toBe('COMPLETED');
    });
    it('validates event versions and identities while ignoring ordinary logs', () => {
        expect(parseEvent('normal log')).toBeUndefined();
        expect(() => parseEvent('BRIDGE_EVENT {"eventVersion":99,"type":"READY"}')).toThrow('Unsupported');
        expect(() => parseEvent('BRIDGE_EVENT {"eventVersion":1,"type":"ACKNOWLEDGED"}')).toThrow('migrationId');
    });
});

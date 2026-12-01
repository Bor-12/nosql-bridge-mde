import type { BridgeExecutionPlan } from 'bridge-language';
import type { RunState } from './events.js';

export interface ExecutionProgress {
    state: RunState;
    migrationId?: string;
    published?: number;
    acknowledged: number;
}

export interface ExecutionResult {
    status: 'completed' | 'failed' | 'timed_out' | 'cancelled';
    id: string;
    migrationId?: string;
    published?: number;
    acknowledged: number;
    unacknowledgedWorkUnitRanges?: { first: number; last: number }[];
    durationMs: number;
    cleanupComplete: boolean;
    message?: string;
}

export interface ExecutionRequest {
    id: string;
    plan: BridgeExecutionPlan;
    logsDir?: string;
    signal: AbortSignal;
    onProgress?: (progress: ExecutionProgress) => void;
}


import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExecutionRequest, ExecutionResult } from '../contracts.js';
import { RunProgress, type RuntimeEvent } from '../events.js';
import { createClients, loadDeployment, parseDeployment, parseEcsConfig, parseEmulatorEndpoint, type EcsDeployment } from './config.js';
import { EcsLogs } from './logs.js';
import { EcsService, launchWasRejected } from './service.js';

interface Receipt {
    version: 1;
    provider: 'ecs';
    id: string;
    deployment: EcsDeployment;
    endpoint?: string;
    scaleAttempted?: boolean;
    workersStopped?: boolean;
    launchAttempted?: boolean;
    launchRejected?: boolean;
    orchestratorStopped?: boolean;
    recoveredOrchestrator?: 'active' | 'stopped';
    taskArn?: string;
    result?: ExecutionResult;
}

const intervalMs = 1500;
const stream = (role: string, arn: string) => `ecs/${role}/${arn.split('/').at(-1)}`;
const receiptFile = (id: string) => path.join(homedir(), '.brg', 'runs', id, 'run.json');

async function save(receipt: Receipt) {
    const file = receiptFile(receipt.id);
    await writeFile(`${file}.tmp`, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    await rename(`${file}.tmp`, file);
}

async function recover(receipt: Receipt, service: EcsService): Promise<boolean> {
    try {
        if (receipt.launchAttempted && !receipt.launchRejected && !receipt.orchestratorStopped) {
            const signal = AbortSignal.timeout(45_000);
            while (!receipt.taskArn) {
                const task = await service.findOrchestrator(receipt.id, signal);
                if (task?.taskArn) {
                    receipt.taskArn = task.taskArn;
                    receipt.orchestratorStopped = task.lastStatus === 'STOPPED';
                    receipt.recoveredOrchestrator = receipt.orchestratorStopped ? 'stopped' : 'active';
                    await save(receipt);
                } else {
                    await delay(intervalMs, undefined, { signal });
                }
            }
            if (!receipt.orchestratorStopped) await service.stopOrchestrator(receipt.taskArn, signal);
            receipt.orchestratorStopped = true;
            await save(receipt);
        }
    } catch {
        // Worker cleanup still runs if ECS did not confirm the Orchestrator stop.
    } finally {
        if (receipt.scaleAttempted && !receipt.workersStopped) {
            try {
                const signal = AbortSignal.timeout(90_000);
                const before = await service.workers(signal).catch(() => []);
                await service.scale(0, signal);
                while (!service.atZero(await service.status(signal)) ||
                    (await service.workers(signal)).length > 0 ||
                    (await service.describe(before, signal)).some(task => task.lastStatus !== 'STOPPED')) {
                    await delay(intervalMs, undefined, { signal });
                }
                receipt.workersStopped = true;
                await save(receipt);
            } catch {
                // Keep the receipt recoverable when zero could not be confirmed.
            }
        }
    }
    return (!receipt.scaleAttempted || receipt.workersStopped === true) &&
        (!receipt.launchAttempted || receipt.launchRejected === true || receipt.orchestratorStopped === true);
}

function orchestratorUnverified(receipt: Receipt): boolean {
    return Boolean(receipt.launchAttempted && !receipt.launchRejected && !receipt.orchestratorStopped);
}

async function execute(request: ExecutionRequest, deployment: EcsDeployment, parallelism: number, endpoint?: string): Promise<ExecutionResult> {
    const { id, signal } = request;
    const started = Date.now();
    const clients = createClients(deployment, endpoint);
    const service = new EcsService(deployment, clients);
    const logs = new EcsLogs(clients.logs, started);
    const progress = new RunProgress();
    const receipt: Receipt = { version: 1, provider: 'ecs', id, deployment, endpoint };
    let phase = 'preparing the execution receipt';
    let status: ExecutionResult['status'] = 'failed';
    let message: string | undefined;
    let cleanupComplete = true;
    let receiptSaved = false;
    try {
        await mkdir(path.dirname(receiptFile(id)), { recursive: true, mode: 0o700 });
        await save(receipt);
        receiptSaved = true;
        const logDirectory = request.logsDir ? path.join(path.resolve(request.logsDir), id) : path.dirname(receiptFile(id));
        await mkdir(logDirectory, { recursive: true, mode: 0o700 });
        const logFile = path.join(logDirectory, 'events.jsonl');
        await writeFile(logFile, '', { mode: 0o600, flag: 'wx' });
        console.log(`STARTED ${id}; logs: ${logDirectory}`);
        let events: string[] = [];
        const controlEvents = new Set<string>();
        const onEvent = (event: RuntimeEvent, role: 'worker' | 'orchestrator', logStream: string, historical: boolean) => {
            const { type } = event;
            const migrationId = type === 'READY' ? undefined : event.migrationId;
            const workUnitId = type === 'PROCESSING' || type === 'ACKNOWLEDGED' ? event.workUnitId : undefined;
            const publishedWorkUnits = type === 'PUBLISHED' ? event.publishedWorkUnits : undefined;
            if (role === 'worker' && migrationId && progress.migrationId && migrationId !== progress.migrationId) return;
            if (type === 'ACKNOWLEDGED' && progress.hasAcknowledged(event)) return;
            if (type === 'PROCESSING' && historical) return; // History is only needed for readiness, outcomes and ACKs.
            if (type !== 'PROCESSING' && type !== 'ACKNOWLEDGED') {
                const key = JSON.stringify([role, logStream, type, migrationId, publishedWorkUnits]);
                if (controlEvents.has(key)) return;
                controlEvents.add(key);
            }
            events.push(JSON.stringify({ role, logStream, type, migrationId, workUnitId, publishedWorkUnits }));
            progress.accept(event, role);
        };
        const flush = async () => {
            if (events.length > 0) await appendFile(logFile, events.join('\n') + '\n');
            events = [];
        };

        phase = 'checking ECS, S3, SQS and DynamoDB';
        await service.preflight(request.plan, signal);
        phase = 'uploading the execution plan to S3';
        const key = `plans/${id}.json`;
        await service.upload(key, Buffer.from(JSON.stringify(request.plan), 'utf8'), signal);
        phase = 'starting Workers';
        receipt.scaleAttempted = true;
        await save(receipt);
        await service.scale(parallelism, signal);
        const ready = new Set<string>();
        const workerEvent = (event: RuntimeEvent, name: string, historical: boolean) => {
            if (event.type === 'READY') ready.add(name);
            onEvent(event, 'worker', name, historical);
        };
        const workerStreams = new Set<string>();
        const workerArns = new Set<string>();
        while (true) {
            const current = await service.status(signal);
            if (current.deployments?.some(item => item.rolloutState === 'FAILED')) throw new Error('ECS reported a failed Worker deployment.');
            const arns = await service.workers(signal);
            const tasks = await service.describe(arns, signal);
            const running = tasks.filter(task => task.lastStatus === 'RUNNING' && task.taskArn);
            running.forEach(task => workerArns.add(task.taskArn!));
            const streams = running.map(task => stream('worker', task.taskArn!));
            streams.forEach(name => workerStreams.add(name));
            await logs.read(deployment.logGroups.worker, streams, signal, workerEvent);
            await flush();
            if (current.desiredCount === parallelism && current.runningCount === parallelism &&
                current.pendingCount === 0 && streams.length === parallelism && streams.every(name => ready.has(name))) break;
            await delay(intervalMs, undefined, { signal });
        }

        phase = 'launching the Orchestrator';
        receipt.launchAttempted = true;
        await save(receipt);
        const launched = await service.launch(id, key, signal).catch(async error => {
            if (launchWasRejected(error)) {
                receipt.launchRejected = true;
                await save(receipt);
            }
            throw error;
        });
        receipt.taskArn = launched.tasks?.[0]?.taskArn;
        if (launched.failures?.length && !launched.tasks?.length) receipt.launchRejected = true;
        await save(receipt);
        if (launched.failures?.length || launched.tasks?.length !== 1 || !receipt.taskArn) throw new Error('ECS did not launch the Orchestrator.');
        const orchestratorStream = stream('orchestrator', receipt.taskArn);
        const orchestratorEvent = (event: RuntimeEvent, name: string, historical: boolean) => onEvent(event, 'orchestrator', name, historical);

        phase = 'supervising the migration';
        const stoppedWorkers = new Set<string>();
        let previous = '';
        while (true) {
            const [orchestrator] = await service.describe([receipt.taskArn], signal);
            const stopped = orchestrator?.lastStatus === 'STOPPED';
            if (stopped) receipt.orchestratorStopped = true;
            const workerService = await service.status(signal);
            const workers = await service.workers(signal);
            workers.forEach(arn => {
                workerArns.add(arn);
                workerStreams.add(stream('worker', arn));
            });
            const workerTasks = await service.describe([...workerArns], signal);
            await logs.read(deployment.logGroups.orchestrator, [orchestratorStream], signal, orchestratorEvent);
            await logs.read(deployment.logGroups.worker, [...workerStreams], signal, workerEvent);
            if (stopped && progress.state === 'COMPLETED') {
                await logs.reconcile(deployment.logGroups.orchestrator, [orchestratorStream], signal, orchestratorEvent);
                await logs.reconcile(deployment.logGroups.worker, [...workerStreams], signal, workerEvent);
            }
            const newStops = workerTasks.filter(task => task.lastStatus === 'STOPPED' &&
                task.taskArn && !stoppedWorkers.has(task.taskArn));
            for (const task of newStops) {
                const taskArn = task.taskArn!;
                stoppedWorkers.add(taskArn);
                const stopCode = task.stopCode ?? 'Unknown';
                const exitCode = task.containers?.find(container => container.name === 'worker')?.exitCode ?? null;
                events.push(JSON.stringify({ role: 'worker', type: 'WORKER_STOPPED', migrationId: progress.migrationId,
                    taskArn, stopCode, exitCode }));
                console.warn(`Worker stopped: ${taskArn} (${stopCode}, exit code ${exitCode ?? 'unknown'}).`);
            }
            await flush();
            if (progress.state === 'FAILED') throw new Error('The runtime reported a definitive WorkUnit or publication failure.');
            if (stopped && orchestrator.containers?.find(container => container.name === 'orchestrator')?.exitCode !== 0) {
                throw new Error('The Orchestrator stopped without a successful exit. Check its CloudWatch log stream.');
            }
            if (workerService.deployments?.some(item => item.rolloutState === 'FAILED')) {
                throw new Error('ECS reported a failed Worker deployment.');
            }
            const counts = { migrationId: progress.migrationId, published: progress.expected, acknowledged: progress.completedUnits };
            const complete = stopped && progress.state === 'COMPLETED';
            if (stoppedWorkers.size > 1) throw new Error('A second Worker stopped during the migration.');
            if (!complete) {
                if (newStops.some(task => !ready.has(stream('worker', task.taskArn!)))) {
                    throw new Error('A Worker stopped before reporting READY.');
                }
                if (!workerTasks.some(task => task.lastStatus === 'RUNNING' && task.taskArn && ready.has(stream('worker', task.taskArn)))) {
                    throw new Error('No operational Workers remain.');
                }
            }
            const current = { ...counts, state: complete ? 'COMPLETED' as const : progress.state === 'COMPLETED' ? 'PROCESSING' as const : progress.state };
            const fingerprint = JSON.stringify(current);
            if (fingerprint !== previous && !complete) request.onProgress?.(current);
            previous = fingerprint;
            if (complete) break;
            await delay(intervalMs, undefined, { signal });
        }
        status = 'completed';
    } catch (failure) {
        status = signal.aborted ? (signal.reason?.name === 'TimeoutError' ? 'timed_out' : 'cancelled') : 'failed';
        // SDK error messages can include request details. Keep only the error kind.
        const detail = failure instanceof Error && failure.name === 'Error' && !(failure as NodeJS.ErrnoException).code
            ? failure.message : failure instanceof Error && /^[\w-]+$/.test(failure.name) ? failure.name : 'Request failed';
        message = status === 'failed' ? `Failed while ${phase}. ${detail}` : `Execution ${status === 'timed_out' ? 'timed out' : 'was cancelled'} while ${phase}.`;
        if (receipt.launchRejected) message += ' ECS rejected the launch without creating an Orchestrator task.';
        else if (receipt.launchAttempted) message += ' The destination may contain partial writes. Check residual SQS work before retrying.';
    } finally {
        try { cleanupComplete = await recover(receipt, service); }
        finally { Object.values(clients).forEach(client => client.destroy()); }
    }

    if (receipt.recoveredOrchestrator) {
        const state = receipt.recoveredOrchestrator === 'stopped' ? 'already stopped' : 'still active';
        message = `${message ? message + ' ' : ''}ECS found the Orchestrator ${state} after the launch response was lost.`;
    }
    if (!cleanupComplete) {
        if (status === 'completed') status = 'failed';
        if (orchestratorUnverified(receipt)) {
            message = `${message ? message + ' ' : ''}ECS could not verify the outcome of the Orchestrator launch or stop.`;
        }
        message = `${message ? message + ' ' : ''}Cleanup could not be verified. Use brg cleanup ${id}.`;
    }
    const result = {
        status, id, migrationId: progress.migrationId, published: progress.expected, acknowledged: progress.completedUnits,
        durationMs: Date.now() - started, cleanupComplete, message,
        ...(status === 'timed_out' && { unacknowledgedWorkUnitRanges: progress.unacknowledgedRanges() })
    };
    if (receiptSaved) {
        receipt.result = result;
        await save(receipt);
    }
    return result;
}

export async function cleanupEcs(id: string) {
    if (!/^brg-[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid execution id.');
    const receipt: Receipt = JSON.parse(await readFile(receiptFile(id), 'utf8'));
    if (!receipt.provider) throw new Error('This is a legacy Docker run. Use the previous CLI version to clean it up.');
    if (receipt.version !== 1 || receipt.provider !== 'ecs' || receipt.id !== id) throw new Error('Invalid ECS execution receipt.');
    const endpoint = parseEmulatorEndpoint(receipt.endpoint);
    receipt.deployment = parseDeployment(receipt.deployment, endpoint);
    if (receipt.taskArn && !receipt.taskArn.startsWith(receipt.deployment.clusterArn.replace(':cluster/', ':task/') + '/')) {
        throw new Error('The recovery receipt contains a task from a different ECS cluster.');
    }
    const clients = createClients(receipt.deployment, endpoint);
    try {
        if (!await recover(receipt, new EcsService(receipt.deployment, clients))) {
            const detail = orchestratorUnverified(receipt) ? ' The Orchestrator outcome is uncertain. Stopped-task records have limited retention.' : '';
            throw new Error(`Could not verify cleanup for ${id}.${detail} Check the ECS service and tasks before starting a new migration.`);
        }
        if (receipt.result) {
            receipt.result.cleanupComplete = true;
            await save(receipt);
        }
        console.log(`Cleaned up ECS execution ${id}.`);
    } finally {
        Object.values(clients).forEach(client => client.destroy());
    }
}

export async function runEcs(request: ExecutionRequest, config: ReturnType<typeof parseEcsConfig>, parallelism: number) {
    const deployment = await loadDeployment(config.deploymentFile, config.emulatorEndpoint);
    return execute(request, deployment, parallelism, config.emulatorEndpoint);
}

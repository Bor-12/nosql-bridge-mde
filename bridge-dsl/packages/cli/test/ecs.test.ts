import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeExecutionPlan } from 'bridge-language';
import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import type { ExecutionResult } from '../src/execution/contracts.js';
import { parseRunConfig } from '../src/execution/config.js';
import * as ecsConfig from '../src/execution/ecs/config.js';
import { parseDeployment, parseEcsConfig, parseEmulatorEndpoint } from '../src/execution/ecs/config.js';
import { EcsLogs } from '../src/execution/ecs/logs.js';
import { cleanupEcs, runEcs } from '../src/execution/ecs/provider.js';
import { RunProgress } from '../src/execution/events.js';

const pauses = vi.hoisted(() => ({ onPoll: undefined as ((signal?: AbortSignal) => void) | undefined }));
vi.mock('node:timers/promises', () => ({
    setTimeout: async (ms: number, _: unknown, options?: { signal: AbortSignal }) => {
        if (ms === 1500) pauses.onPoll?.(options?.signal);
        options?.signal.throwIfAborted();
    }
}));

const endpoint = 'http://127.0.0.1:4566';
const account = '000000000000';
const region = 'us-east-1';
const ecsArn = `arn:aws:ecs:${region}:${account}:`;
const fixture = {
    version: 1, environment: 'floci', region, accountId: account, platformVersion: '1.4.0',
    clusterArn: `${ecsArn}cluster/test`, workerService: 'workers',
    workerTaskDefinition: `${ecsArn}task-definition/test-worker:1`,
    orchestratorTaskDefinition: `${ecsArn}task-definition/test-orchestrator:1`,
    network: { subnets: ['subnet-123'], securityGroups: ['sg-123'], assignPublicIp: 'DISABLED' },
    plansBucket: 'test-plans', queueArn: `arn:aws:sqs:${region}:${account}:work`,
    queueUrl: 'http://floci:4566/000000000000/work',
    tableArn: `arn:aws:dynamodb:${region}:${account}:table/Products`, tableName: 'Products',
    logGroups: { worker: '/ecs/test/worker', orchestrator: '/ecs/test/orchestrator' }
};

describe('ECS provider configuration', () => {
    const yaml = `execution:\n  provider: ecs\nproviders:\n  ecs:\n    deploymentFile: ./deployment.json\n    emulatorEndpoint: ${endpoint}\n`;

    it('accepts optional parallelism and rejects non-positive values', () => {
        expect(parseRunConfig(yaml).parallelism).toBe(1);
        expect(parseRunConfig(yaml.replace('provider: ecs', 'provider: ecs\n  parallelism: 4')).parallelism).toBe(4);
        expect(() => parseRunConfig(yaml.replace('provider: ecs', 'provider: ecs\n  parallelism: 0'))).toThrow('execution.parallelism');
    });

    it('resolves the deployment relative to the YAML and rejects remote emulator endpoints', () => {
        expect(parseEcsConfig({ deploymentFile: './deployment.json' }, path.join('lab', 'bridge.yaml')).deploymentFile)
            .toBe(path.resolve('lab/deployment.json'));
        expect(() => parseEmulatorEndpoint('https://ecs.us-east-1.amazonaws.com')).toThrow('loopback');
        expect(() => parseEmulatorEndpoint('http://user:secret@127.0.0.1:4566')).toThrow('without any path or credentials');
    });

    it('requires an explicit emulator endpoint and rebuilds the SQS URL from its ARN', () => {
        expect(() => parseDeployment(fixture, undefined)).toThrow('explicit loopback');
        expect(parseDeployment(fixture, endpoint).queueUrl).toBe(`${endpoint}/${account}/work`);
        expect(() => parseDeployment({ ...fixture, environment: 'aws' }, endpoint)).toThrow('official endpoints');
        expect(() => parseDeployment({ ...fixture, tableArn: fixture.tableArn.replace('Products', 'Different') }, endpoint)).toThrow('does not match');
    });

    it('uses the same ECS configuration for an AWS manifest without an emulator', () => {
        const realAccount = '123456789012';
        const awsFixture = {
            ...JSON.parse(JSON.stringify(fixture).replaceAll(account, realAccount)),
            environment: 'aws',
            queueUrl: `https://sqs.${region}.amazonaws.com/${realAccount}/work`
        };
        const config = parseRunConfig('providers:\n  ecs:\n    deploymentFile: ./deployment.json\n');
        const settings = parseEcsConfig(config.ecs, 'bridge.yaml');
        expect(settings.emulatorEndpoint).toBeUndefined();
        expect(parseDeployment(awsFixture, settings.emulatorEndpoint)).toMatchObject({
            environment: 'aws', accountId: realAccount, queueUrl: awsFixture.queueUrl
        });
    });
});

it('reads later log pages, excludes unrelated task streams and deduplicates repeated pages', async () => {
    const message = 'BRIDGE_EVENT {"eventVersion":1,"type":"READY"}';
    const logs = new EcsLogs({ send: vi.fn()
        .mockResolvedValueOnce({ events: [], nextToken: 'page-2' })
        .mockResolvedValue({ events: [
            { eventId: '1', logStreamName: 'ecs/worker/current', message },
            { eventId: '2', logStreamName: 'ecs/worker/old', message }
        ] }) } as unknown as CloudWatchLogsClient, 1000);
    const accept = vi.fn();
    const signal = new AbortController().signal;
    for (let poll = 0; poll < 2; poll++) await logs.read('/ecs/worker', ['ecs/worker/current'], signal, accept);
    expect(accept).toHaveBeenCalledExactlyOnceWith({ eventVersion: 1, type: 'READY' }, 'ecs/worker/current', false);
});

it('advances the live window and recovers an older ACK from periodic history', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(50_000);
    const stream = 'ecs/worker/current';
    const ack = { eventVersion: 1, type: 'ACKNOWLEDGED', migrationId: '550e8400-e29b-41d4-a716-446655440000', workUnitId: 1 };
    const send = vi.fn().mockResolvedValueOnce({ events: [] }).mockResolvedValueOnce({ events: [] })
        .mockResolvedValueOnce({ events: [{ logStreamName: stream, eventId: 'late', timestamp: 30_000, message: `BRIDGE_EVENT ${JSON.stringify(ack)}` }] });
    const logs = new EcsLogs({ send } as unknown as CloudWatchLogsClient, 50_000);
    const accept = vi.fn();
    try {
        const signal = new AbortController().signal;
        await logs.read('/ecs/worker', [stream], signal, accept);
        time.mockReturnValue(81_000);
        await logs.read('/ecs/worker', [stream], signal, accept);
        expect(send.mock.calls.map(([command]) => [command.input.startTime, command.input.endTime])).toEqual([
            [20_000, 50_000], [51_000, 81_000], [undefined, 50_999]
        ]);
        expect(accept).toHaveBeenCalledExactlyOnceWith(ack, stream, true);
    } finally { time.mockRestore(); }
});

it.each([['a', 'a'], ['a', 'b', 'a']])('rejects repeated or cyclic pagination tokens (%j)', async (...tokens) => {
    const send = vi.fn();
    for (const nextToken of tokens) send.mockResolvedValueOnce({ events: [], nextToken });
    const logs = new EcsLogs({ send } as unknown as CloudWatchLogsClient, Date.now());
    await expect(logs.read('/ecs/worker', ['ecs/worker/current'], new AbortController().signal, vi.fn()))
        .rejects.toThrow('repeated a log pagination token');
    expect(send).toHaveBeenCalledTimes(tokens.length);
});

it('preserves event roles when CloudWatch delivers PUBLISHED and ACK before STARTED', () => {
    const progress = new RunProgress();
    const common = { eventVersion: 1 as const, migrationId: '550e8400-e29b-41d4-a716-446655440000' };
    progress.accept({ ...common, type: 'PUBLISHED', publishedWorkUnits: 1 }, 'orchestrator');
    for (let delivery = 0; delivery < 2; delivery++) {
        progress.accept({ ...common, type: 'ACKNOWLEDGED', workUnitId: 0 }, 'worker');
    }
    progress.accept({ ...common, type: 'STARTED' }, 'orchestrator');
    expect(progress.state).toBe('COMPLETED');
    expect(progress.completedUnits).toBe(1);
});

const id = 'brg-550e8400-e29b-41d4-a716-446655440001';
const migrationId = '550e8400-e29b-41d4-a716-446655440000';
const taskArn = (name: string) => `${ecsArn}task/test/${name}`;
const plan: BridgeExecutionPlan = {
    planVersion: 1, bridgeName: 'TestBridge',
    source: { technology: 'mongodb', config: { database: 'shop', collection: 'products' } },
    target: { technology: 'dynamodb', config: { table: 'Products', partitionKey: 'id' } },
    unmappedPolicy: 'drop', nullPolicy: 'preserve', mappings: []
};

class FakeDeployment {
    count = 0;
    scaled: number[] = [];
    calls: { name: string; input: Record<string, any> }[] = [];
    launched = false;
    orchestrator: 'RUNNING' | 'STOPPED' | undefined;
    exitCode = 0;
    failUpload = false;
    failScaleUp = false;
    failScaleDown = false;
    failStop = false;
    workerFailed = false;
    workerReady = true;
    pendingWorkers = false;
    oldAckAt?: number;
    publicationPolls = 0;
    acknowledged = true;
    waitForAckPoll = false;
    wrongKey = false;
    launchFailure?: 'reject' | 'api-reject' | 'lost-running' | 'lost-stopped' | 'unknown';
    readyWorkers = new Set<string>();
    stoppedTasks: string[] = [];
    crashedWorkers = new Set<string>();
    replacementStarted = false;
    recoverOnReplacement = false;

    private event(logStreamName: string, type: string, suffix: string, fields: object = {}) {
        return {
            logStreamName, eventId: `${logStreamName}:${suffix}`, timestamp: Date.now() - 5,
            message: 'BRIDGE_EVENT ' + JSON.stringify({ eventVersion: 1, type, ...(type !== 'READY' && { migrationId }), ...fields })
        };
    }

    private task(arn: string) {
        if (arn === taskArn('orch') || arn === taskArn('unrelated')) {
            return {
                taskArn: arn, startedBy: arn === taskArn('orch') ? id.slice(4) : 'somebody-else',
                taskDefinitionArn: fixture.orchestratorTaskDefinition,
                lastStatus: this.orchestrator, containers: [{ name: 'orchestrator', exitCode: this.exitCode }]
            };
        }
        const crashed = this.crashedWorkers.has(arn);
        return { taskArn: arn, lastStatus: this.count && !crashed ? 'RUNNING' : 'STOPPED',
            stopCode: crashed ? 'UserInitiated' : undefined, containers: [{ name: 'worker', exitCode: crashed ? 143 : 0 }] };
    }

    readonly send = vi.fn(async (command: { input: Record<string, any> }, options?: { abortSignal?: AbortSignal }) => {
        options?.abortSignal?.throwIfAborted();
        const name = command.constructor.name;
        const { input } = command;
        this.calls.push({ name, input });
        switch (name) {
            case 'DescribeTableCommand':
                return { Table: { TableStatus: 'ACTIVE', TableArn: fixture.tableArn,
                    KeySchema: [{ KeyType: 'HASH', AttributeName: this.wrongKey ? 'different' : 'id' }] } };
            case 'DescribeTaskDefinitionCommand':
                return { taskDefinition: { status: 'ACTIVE', taskDefinitionArn: fixture.orchestratorTaskDefinition } };
            case 'HeadBucketCommand': return {};
            case 'GetQueueAttributesCommand':
                return { Attributes: { QueueArn: fixture.queueArn, ApproximateNumberOfMessages: '0',
                    ApproximateNumberOfMessagesNotVisible: '0', ApproximateNumberOfMessagesDelayed: '0' } };
            case 'DescribeServicesCommand':
                return { services: [{ status: 'ACTIVE', taskDefinition: fixture.workerTaskDefinition,
                    desiredCount: this.count, runningCount: this.count, pendingCount: 0 }] };
            case 'ListTasksCommand':
                if (input.serviceName) {
                    const active = Array.from({ length: this.count }, (_, n) => taskArn(`worker-${n}`))
                        .filter(arn => !this.crashedWorkers.has(arn));
                    if (this.count && this.replacementStarted) active.push(taskArn('worker-replacement'));
                    return { taskArns: active };
                }
                if (input.startedBy) return { taskArns: this.orchestrator === 'RUNNING' ? [taskArn('orch')] : [] };
                if (input.desiredStatus === 'STOPPED') {
                    return { taskArns: this.orchestrator === 'STOPPED' ? [taskArn('unrelated'), taskArn('orch')] : [] };
                }
                return { taskArns: [] };
            case 'DescribeTasksCommand': {
                const tasks = input.tasks.map((arn: string) => this.task(arn));
                if (this.pendingWorkers && input.tasks[0]?.includes('/worker-')) {
                    this.pendingWorkers = false;
                    return { tasks: tasks.map((task: ReturnType<FakeDeployment['task']>) => ({ ...task, lastStatus: 'PENDING' })) };
                }
                return { tasks };
            }
            case 'PutObjectCommand':
                if (this.failUpload) throw new Error('S3 access denied');
                return {};
            case 'UpdateServiceCommand':
                this.scaled.push(input.desiredCount);
                if (input.desiredCount === 0 && this.failScaleDown) throw new Error('ECS could not scale down');
                this.count = input.desiredCount;
                if (input.desiredCount && this.failScaleUp) throw new Error('Lost UpdateService response');
                return {};
            case 'RunTaskCommand':
                expect(this.readyWorkers.size).toBe(this.count);
                this.launched = true;
                if (this.launchFailure === 'reject') return { tasks: [], failures: [{ reason: 'CAPACITY' }] };
                if (this.launchFailure === 'api-reject') throw Object.assign(new Error('Rejected'), {
                    name: 'InvalidParameterException', $metadata: { attempts: 1, httpStatusCode: 400 }
                });
                if (this.launchFailure) {
                    this.orchestrator = this.launchFailure === 'lost-running' ? 'RUNNING'
                        : this.launchFailure === 'lost-stopped' ? 'STOPPED' : undefined;
                    throw new Error('Lost RunTask response');
                }
                this.orchestrator = this.waitForAckPoll ? 'RUNNING' : 'STOPPED';
                return { tasks: [{ taskArn: taskArn('orch') }] };
            case 'StopTaskCommand':
                this.stoppedTasks.push(input.task);
                if (this.failStop) throw new Error('StopTask denied');
                this.orchestrator = 'STOPPED';
                return {};
            case 'FilterLogEventsCommand': {
                const streams: string[] = input.logStreamNames;
                if (input.startTime === undefined) {
                    if (this.oldAckAt === undefined || input.endTime < this.oldAckAt || input.logGroupName !== fixture.logGroups.worker) return { events: [] };
                    return { events: [{ ...this.event(streams[0], 'ACKNOWLEDGED', 'late', { workUnitId: 0 }), timestamp: this.oldAckAt }] };
                }
                if (input.logGroupName === fixture.logGroups.orchestrator) {
                    this.publicationPolls++;
                    const stream = streams[0];
                    return { events: [this.event(stream, 'PUBLISHED', 'published', { publishedWorkUnits: 2 }),
                        this.event(stream, 'STARTED', 'started')] };
                }
                const events = [];
                if (this.workerReady) for (const stream of streams) {
                    this.readyWorkers.add(stream);
                    events.push(this.event(stream, 'READY', 'ready'));
                }
                if (this.launched && this.workerFailed) {
                    events.push(this.event(streams[0], 'FAILED', 'work-unit-failure'));
                } else if (this.launched && this.recoverOnReplacement) {
                    events.push(this.event(streams[0], 'PROCESSING', 'original-attempt', { workUnitId: 0 }),
                        this.event(streams[1], 'ACKNOWLEDGED', 'survivor-ack', { workUnitId: 1 }));
                    if (this.replacementStarted) {
                        const replacement = streams.find(name => name.endsWith('/worker-replacement'))!;
                        events.push(this.event(replacement, 'PROCESSING', 'redelivery', { workUnitId: 0 }),
                            this.event(replacement, 'ACKNOWLEDGED', 'recovered-ack', { workUnitId: 0 }));
                        this.orchestrator = 'STOPPED';
                    }
                } else if (this.launched && this.acknowledged && (!this.waitForAckPoll || this.publicationPolls >= 2)) {
                    const stream = streams[0];
                    events.push(this.event(stream, 'ACKNOWLEDGED', 'ack-1', { workUnitId: 1 }),
                        this.event(stream, 'ACKNOWLEDGED', 'duplicate-ack-1', { workUnitId: 1 }));
                    if (this.oldAckAt === undefined) events.push(this.event(stream, 'ACKNOWLEDGED', 'ack-0', { workUnitId: 0 }));
                    this.orchestrator = 'STOPPED';
                }
                return { events };
            }
            default: throw new Error(`Unexpected AWS command ${name}`);
        }
    });
}

describe('ECS migration lifecycle through the provider', () => {
    let home: string;
    let lab: FakeDeployment;
    let abort: AbortController;
    let recovery: AbortController;
    const readReceipt = async () => JSON.parse(await readFile(path.join(home, '.brg', 'runs', id, 'run.json'), 'utf8'));
    const run = async (parallelism?: number, logsDir?: string): Promise<ExecutionResult> => {
        const workerOption = parallelism === undefined ? '' : `  parallelism: ${parallelism}\n`;
        const config = parseRunConfig(`execution:\n  provider: ecs\n${workerOption}providers:\n  ecs:\n    deploymentFile: ./deployment.json\n    emulatorEndpoint: ${endpoint}\n`);
        return runEcs({ id, plan, logsDir, signal: abort.signal }, parseEcsConfig(config.ecs, path.join(home, 'bridge.yaml')), config.parallelism);
    };
    const calls = (name: string) => lab.calls.filter(call => call.name === name).map(call => call.input);

    beforeEach(async () => {
        home = await mkdtemp(path.join(tmpdir(), 'brg-ecs-test-'));
        vi.stubEnv('HOME', home);
        vi.stubEnv('USERPROFILE', home);
        await writeFile(path.join(home, 'deployment.json'), JSON.stringify(fixture));
        lab = new FakeDeployment();
        abort = new AbortController();
        recovery = new AbortController();
        const client = { send: lab.send, destroy: vi.fn() };
        vi.spyOn(ecsConfig, 'createClients').mockReturnValue({
            ecs: client, s3: client, sqs: client, dynamo: client, logs: client
        } as unknown as ecsConfig.EcsClients);
        vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 45_000 ? recovery.signal : new AbortController().signal);
        pauses.onPoll = signal => {
            if (signal === recovery.signal) recovery.abort(new DOMException('Cleanup timed out', 'TimeoutError'));
            else if (signal === abort.signal) abort.abort(new DOMException('Migration timed out', 'TimeoutError'));
        };
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        pauses.onPoll = undefined;
        await rm(home, { recursive: true, force: true });
    });

    it.each([1, 2, 4])('migrates with %i ready Workers and verifies every unique ACK before scaling to zero', async workers => {
        lab.waitForAckPoll = true;
        lab.pendingWorkers = true;
        pauses.onPoll = undefined;
        expect(await run(workers)).toMatchObject({ status: 'completed', acknowledged: 2, published: 2, cleanupComplete: true });
        expect(calls('DescribeTableCommand')).toEqual([{ TableName: 'Products' }]);
        expect(calls('PutObjectCommand')).toEqual([expect.objectContaining({ Bucket: fixture.plansBucket, Key: `plans/${id}.json` })]);
        expect(JSON.parse(calls('PutObjectCommand')[0].Body.toString())).toEqual(plan);
        expect(calls('RunTaskCommand')).toEqual([expect.objectContaining({
            clientToken: id, startedBy: id.slice(4), networkConfiguration: { awsvpcConfiguration: fixture.network },
            overrides: { containerOverrides: [{ name: 'orchestrator', environment: [{ name: 'BRIDGE_PLAN_KEY', value: `plans/${id}.json` }] }] }
        })]);
        expect(lab.scaled).toEqual([workers, 0]);
        expect(lab.publicationPolls).toBeGreaterThanOrEqual(2);
        expect((await readReceipt()).orchestratorStopped).toBe(true);
        const log = await readFile(path.join(home, '.brg', 'runs', id, 'events.jsonl'), 'utf8');
        expect(log.match(/"type":"ACKNOWLEDGED"/g)).toHaveLength(2);
        expect(log).not.toContain('"type":"WORKER_STOPPED"');
    });

    it('keeps the survivor active and completes when an ECS replacement acknowledges the same WorkUnit', async () => {
        lab.recoverOnReplacement = true;
        lab.waitForAckPoll = true;
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        pauses.onPoll = () => {
            if (lab.publicationPolls === 1) lab.crashedWorkers.add(taskArn('worker-0'));
            if (lab.publicationPolls === 2) lab.replacementStarted = true;
        };
        expect(await run(2)).toMatchObject({ status: 'completed', acknowledged: 2, published: 2, cleanupComplete: true });
        expect(lab.scaled).toEqual([2, 0]);
        expect(calls('RunTaskCommand')).toHaveLength(1);
        expect(warning).toHaveBeenCalledOnce();
        const log = await readFile(path.join(home, '.brg', 'runs', id, 'events.jsonl'), 'utf8');
        const events = log.trim().split('\n').map(line => JSON.parse(line));
        expect(events.filter(event => event.type === 'WORKER_STOPPED')).toMatchObject([
            { taskArn: taskArn('worker-0'), stopCode: 'UserInitiated', exitCode: 143 }
        ]);
        expect(events.filter(event => event.workUnitId === 0 && event.type === 'PROCESSING')
            .map(event => event.logStream)).toEqual(['ecs/worker/worker-0', 'ecs/worker/worker-replacement']);
        expect(events.filter(event => event.workUnitId === 0 && event.type === 'ACKNOWLEDGED'))
            .toMatchObject([{ logStream: 'ecs/worker/worker-replacement' }]);
    });

    it.each([
        [1, 'No operational Workers remain'],
        [2, 'A second Worker stopped']
    ])('fails when %i successive Worker stops exceed the available recovery capacity', async (workers, message) => {
        lab.acknowledged = false;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        pauses.onPoll = () => lab.crashedWorkers.add(taskArn(`worker-${lab.publicationPolls - 1}`));
        expect(await run(workers)).toMatchObject({ status: 'failed', message: expect.stringContaining(message), cleanupComplete: true });
        expect(lab.scaled).toEqual([workers, 0]);
    });

    it('times out if an isolated Worker stop never yields a recovered ACK', async () => {
        lab.acknowledged = false;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        pauses.onPoll = signal => {
            if (lab.publicationPolls === 1) lab.crashedWorkers.add(taskArn('worker-0'));
            if (lab.publicationPolls === 3 && signal === abort.signal) {
                abort.abort(new DOMException('Migration timed out', 'TimeoutError'));
            }
        };
        expect(await run(2)).toMatchObject({ status: 'timed_out', acknowledged: 0, published: 2, cleanupComplete: true });
        expect(lab.scaled).toEqual([2, 0]);
    });

    it('reads the stopped Worker’s FAILED event before treating the stop as recoverable', async () => {
        lab.acknowledged = false;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        pauses.onPoll = () => {
            lab.crashedWorkers.add(taskArn('worker-0'));
            lab.workerFailed = true;
        };
        expect(await run(2)).toMatchObject({ status: 'failed',
            message: expect.stringContaining('definitive WorkUnit'), cleanupComplete: true });
        const log = await readFile(path.join(home, '.brg', 'runs', id, 'events.jsonl'), 'utf8');
        expect(log.indexOf('"type":"FAILED"')).toBeGreaterThanOrEqual(0);
        expect(log.indexOf('"type":"WORKER_STOPPED"')).toBeGreaterThan(log.indexOf('"type":"FAILED"'));
    });

    it('waits for a late ACK outside the live window before declaring success', async () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(50_000);
        lab.oldAckAt = 50_000;
        pauses.onPoll = signal => { if (signal === abort.signal) now.mockReturnValue(81_000); };
        expect(await run()).toMatchObject({ status: 'completed', published: 2, acknowledged: 2 });
        expect(calls('FilterLogEventsCommand')).toContainEqual(expect.objectContaining({
            endTime: 50_999, startTime: undefined, logGroupName: fixture.logGroups.worker
        }));
        const log = await readFile(path.join(home, '.brg', 'runs', id, 'events.jsonl'), 'utf8');
        expect(log.match(/"type":"ACKNOWLEDGED"/g)).toHaveLength(2);
    });

    it('rejects a mismatched destination key before upload', async () => {
        lab.wrongKey = true;
        expect(await run()).toMatchObject({ status: 'failed', message: expect.stringContaining('keys do not match') });
        expect(calls('PutObjectCommand')).toHaveLength(0);
        expect(lab.scaled).toEqual([]);
    });

    it('leaves the service untouched if S3 upload fails', async () => {
        lab.failUpload = true;
        expect(await run()).toMatchObject({ status: 'failed', cleanupComplete: true, message: expect.stringContaining('uploading') });
        expect(lab.scaled).toEqual([]);
        expect(calls('RunTaskCommand')).toHaveLength(0);
    });

    it('returns to zero after a scale-up failure that may have changed the service', async () => {
        lab.failScaleUp = true;
        expect(await run(2)).toMatchObject({ status: 'failed', cleanupComplete: true });
        expect(lab.scaled).toEqual([2, 0]);
        expect(calls('RunTaskCommand')).toHaveLength(0);
    });

    it('times out when RUNNING Workers never emit READY', async () => {
        lab.workerReady = false;
        expect(await run()).toMatchObject({ status: 'timed_out', cleanupComplete: true, message: expect.stringContaining('starting Workers') });
        expect(lab.scaled).toEqual([1, 0]);
        expect(calls('RunTaskCommand')).toHaveLength(0);
    });

    it.each(['reject', 'api-reject'] as const)('identifies RunTask rejection (%s) without reporting a started task', async rejection => {
        lab.launchFailure = rejection;
        expect(await run()).toMatchObject({ status: 'failed', cleanupComplete: true, message: expect.stringContaining('without creating') });
        expect(await readReceipt()).toMatchObject({ launchRejected: true });
        expect(calls('ListTasksCommand').some(input => input.startedBy || input.desiredStatus)).toBe(false);
        expect(lab.scaled).toEqual([1, 0]);
    });

    it.each(['lost-running', 'lost-stopped'] as const)('recovers the task ARN after a lost response (%s)', async scenario => {
        lab.launchFailure = scenario;
        const wasRunning = scenario === 'lost-running';
        expect(await run()).toMatchObject({ status: 'failed', cleanupComplete: true,
            message: expect.stringContaining(wasRunning ? 'still active' : 'already stopped') });
        expect(await readReceipt()).toMatchObject({
            taskArn: taskArn('orch'), orchestratorStopped: true, recoveredOrchestrator: wasRunning ? 'active' : 'stopped'
        });
        expect(calls('RunTaskCommand')).toHaveLength(1);
        expect(lab.stoppedTasks).toEqual(scenario === 'lost-running' ? [taskArn('orch')] : []);
        if (scenario === 'lost-stopped') {
            expect(calls('ListTasksCommand')).toContainEqual(expect.objectContaining({
                family: 'test-orchestrator', desiredStatus: 'STOPPED'
            }));
            expect(calls('ListTasksCommand').some(input => input.startedBy && input.desiredStatus)).toBe(false);
        }
    });

    it('reports uncertainty, then cleanup finds and stops a previously unseen task', async () => {
        lab.launchFailure = 'unknown';
        expect(await run()).toMatchObject({ status: 'failed', cleanupComplete: false, message: expect.stringContaining('could not verify the outcome') });
        recovery = new AbortController();
        await expect(cleanupEcs(id)).rejects.toThrow('outcome is uncertain');
        recovery = new AbortController();
        lab.orchestrator = 'RUNNING';
        await cleanupEcs(id);
        expect(await readReceipt()).toMatchObject({ taskArn: taskArn('orch'), orchestratorStopped: true, result: { cleanupComplete: true } });
        expect(calls('RunTaskCommand')).toHaveLength(1);
        expect(lab.stoppedTasks).toEqual([taskArn('orch')]);
    });

    it('persists the recovered ARN even when StopTask fails, so cleanup can retry it', async () => {
        lab.launchFailure = 'lost-running';
        lab.failStop = true;
        expect(await run()).toMatchObject({ status: 'failed', cleanupComplete: false });
        expect(await readReceipt()).toMatchObject({ taskArn: taskArn('orch'), orchestratorStopped: false, workersStopped: true });
        lab.failStop = false;
        await cleanupEcs(id);
        expect((await readReceipt()).result.cleanupComplete).toBe(true);
        expect(lab.stoppedTasks).toEqual([taskArn('orch'), taskArn('orch')]);
        expect(lab.scaled).toEqual([1, 0]);
        expect(calls('RunTaskCommand')).toHaveLength(1);
    });

    it('fails on a nonzero Orchestrator exit', async () => {
        lab.exitCode = 2;
        expect(await run()).toMatchObject({ status: 'failed', cleanupComplete: true, message: expect.stringContaining('without a successful exit') });
        expect(lab.scaled).toEqual([1, 0]);
    });

    it('preserves a Worker failure event at the requested log path and cleans up without purging data', async () => {
        lab.workerFailed = true;
        lab.waitForAckPoll = true;
        const logsDir = path.join(home, 'migration logs');

        expect(await run(2, logsDir)).toMatchObject({ status: 'failed', published: 2, acknowledged: 0, cleanupComplete: true });
        expect(await readReceipt()).toMatchObject({ result: { status: 'failed', cleanupComplete: true } });
        expect(await readFile(path.join(logsDir, id, 'events.jsonl'), 'utf8')).toContain('"type":"FAILED"');
        expect(lab.stoppedTasks).toEqual([taskArn('orch')]);
        expect(lab.scaled).toEqual([2, 0]);
        expect(lab.calls.map(call => call.name)).not.toContain('PurgeQueueCommand');
        expect(lab.calls.some(call => call.name.startsWith('Delete'))).toBe(false);
    });

    it('times out when publication succeeds but ACKs never arrive', async () => {
        lab.acknowledged = false;
        const timeout = { status: 'timed_out', published: 2, acknowledged: 0, cleanupComplete: true,
            unacknowledgedWorkUnitRanges: [{ first: 0, last: 1 }] };
        expect(await run(2)).toMatchObject(timeout);
        expect(await readReceipt()).toMatchObject({ result: timeout });
        expect(lab.scaled).toEqual([2, 0]);
    });

    it('cancels the migration and stops an active Orchestrator', async () => {
        lab.acknowledged = false;
        lab.waitForAckPoll = true;
        pauses.onPoll = signal => { if (signal === abort.signal) abort.abort(); };
        expect(await run()).toMatchObject({ status: 'cancelled', cleanupComplete: true });
        expect(lab.stoppedTasks).toEqual([taskArn('orch')]);
        expect(lab.scaled).toEqual([1, 0]);
    });

    it('reports failure when scale-down fails and retries it through cleanup', async () => {
        lab.failScaleDown = true;
        expect(await run(4)).toMatchObject({ status: 'failed', published: 2, acknowledged: 2, cleanupComplete: false });
        lab.failScaleDown = false;
        await cleanupEcs(id);
        expect(lab.scaled).toEqual([4, 0, 0]);
        expect(lab.count).toBe(0);
        expect((await readReceipt()).result.cleanupComplete).toBe(true);
    });
});

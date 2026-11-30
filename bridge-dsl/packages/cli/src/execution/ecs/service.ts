import {
    DescribeServicesCommand, DescribeTaskDefinitionCommand, DescribeTasksCommand, ListTasksCommand, RunTaskCommand,
    StopTaskCommand, UpdateServiceCommand, type ListTasksCommandInput, type Task
} from '@aws-sdk/client-ecs';
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import { HeadBucketCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import type { BridgeExecutionPlan } from 'bridge-language';
import { setTimeout as delay } from 'node:timers/promises';
import type { EcsClients, EcsDeployment } from './config.js';

const queueCounts = ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed'] as const;

export class EcsService {
    private readonly serviceArgs: { cluster: string; service: string };

    constructor(private readonly deployment: EcsDeployment, private readonly clients: EcsClients) {
        this.serviceArgs = { cluster: deployment.clusterArn, service: deployment.workerService };
    }

    async preflight(plan: BridgeExecutionPlan, signal: AbortSignal) {
        const d = this.deployment;
        if (plan.source.technology !== 'mongodb' || plan.target.technology !== 'dynamodb' || plan.target.config.table !== d.tableName) {
            throw new Error('The ECS deployment requires a MongoDB source and the DynamoDB target table from its manifest.');
        }
        const [table, definition, , service, active] = await Promise.all([
            this.clients.dynamo.send(new DescribeTableCommand({ TableName: d.tableName }), { abortSignal: signal }),
            this.clients.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: d.orchestratorTaskDefinition }), { abortSignal: signal }),
            this.clients.s3.send(new HeadBucketCommand({ Bucket: d.plansBucket }), { abortSignal: signal }),
            this.status(signal),
            this.listTasks({}, signal)
        ]);
        if (table.Table?.TableStatus !== 'ACTIVE' || table.Table.TableArn !== d.tableArn) {
            throw new Error('The deployment DynamoDB table is missing, inactive or has a different ARN.');
        }
        const schema = table.Table.KeySchema ?? [];
        const key = (type: string) => schema.find(entry => entry.KeyType === type)?.AttributeName;
        if (!key('HASH') || key('HASH') !== plan.target.config.partitionKey || key('RANGE') !== plan.target.config.sortKey) {
            throw new Error('The plan partition and sort keys do not match the deployment DynamoDB table.');
        }
        if (definition.taskDefinition?.status !== 'ACTIVE' || definition.taskDefinition.taskDefinitionArn !== d.orchestratorTaskDefinition) {
            throw new Error('The Orchestrator task definition is inactive or does not match the deployment.');
        }
        if (service.taskDefinition !== d.workerTaskDefinition) throw new Error('The Worker task definition changed. Refresh the deployment manifest.');
        const family = d.orchestratorTaskDefinition.split('/').at(-1)!.split(':')[0];
        if (!this.atZero(service) || (await this.describe(active, signal)).some(task =>
            task.taskDefinitionArn?.split('/').at(-1)?.split(':')[0] === family)) {
            throw new Error('The deployment still has active Workers or an Orchestrator. Recover the previous execution before starting another.');
        }
        await this.checkQueue(signal);
        await delay(1000, undefined, { signal });
        await this.checkQueue(signal);
    }

    private async checkQueue(signal: AbortSignal) {
        const response = await this.clients.sqs.send(new GetQueueAttributesCommand({
            QueueUrl: this.deployment.queueUrl, AttributeNames: ['QueueArn', ...queueCounts]
        }), { abortSignal: signal });
        if (response.Attributes?.QueueArn !== this.deployment.queueArn ||
            queueCounts.some(name => response.Attributes?.[name] !== '0')) {
            throw new Error('Cannot verify an empty deployment queue. Inspect residual, delayed or in-flight work before retrying.');
        }
    }

    async upload(key: string, plan: Buffer, signal: AbortSignal) {
        await this.clients.s3.send(new PutObjectCommand({
            Bucket: this.deployment.plansBucket, Key: key, Body: plan, ContentType: 'application/json'
        }), { abortSignal: signal });
    }

    async status(signal: AbortSignal) {
        const response = await this.clients.ecs.send(new DescribeServicesCommand({
            cluster: this.serviceArgs.cluster, services: [this.serviceArgs.service]
        }), { abortSignal: signal });
        const service = response.services?.[0];
        if (response.failures?.length || !service || service.status !== 'ACTIVE') throw new Error('The deployment Worker service is unavailable.');
        return service;
    }

    atZero(service: { desiredCount?: number; runningCount?: number; pendingCount?: number }) {
        return service.desiredCount === 0 && service.runningCount === 0 && service.pendingCount === 0;
    }

    async scale(desiredCount: number, signal: AbortSignal) {
        await this.clients.ecs.send(new UpdateServiceCommand({ ...this.serviceArgs, desiredCount }), { abortSignal: signal });
    }

    async listTasks(filter: Pick<ListTasksCommandInput, 'serviceName' | 'startedBy' | 'family' | 'desiredStatus'>, signal: AbortSignal) {
        const tasks: string[] = [];
        const tokens = new Set<string>();
        let nextToken: string | undefined;
        do {
            const page = await this.clients.ecs.send(new ListTasksCommand({
                cluster: this.serviceArgs.cluster, ...filter, nextToken
            }), { abortSignal: signal });
            tasks.push(...(page.taskArns ?? []));
            nextToken = page.nextToken;
            if (nextToken && tokens.has(nextToken)) throw new Error('ECS repeated a task pagination token.');
            if (nextToken) tokens.add(nextToken);
        } while (nextToken);
        return tasks;
    }

    async describe(arns: string[], signal: AbortSignal) {
        const tasks: Task[] = [];
        for (let offset = 0; offset < arns.length; offset += 100) {
            const response = await this.clients.ecs.send(new DescribeTasksCommand({
                cluster: this.serviceArgs.cluster, tasks: arns.slice(offset, offset + 100)
            }), { abortSignal: signal });
            tasks.push(...(response.tasks ?? []));
        }
        return tasks;
    }

    workers(signal: AbortSignal) {
        return this.listTasks({ serviceName: this.serviceArgs.service }, signal);
    }

    async findOrchestrator(id: string, signal: AbortSignal): Promise<Task | undefined> {
        const startedBy = id.slice(4);
        const owns = (task: Task) => task.taskArn && task.startedBy === startedBy &&
            task.taskDefinitionArn === this.deployment.orchestratorTaskDefinition;
        const active = (await this.describe(await this.listTasks({ startedBy }, signal), signal)).find(owns);
        if (active) return active;

        // ListTasks does not allow combining startedBy with desiredStatus.
        const family = this.deployment.orchestratorTaskDefinition.split('/').at(-1)!.split(':')[0];
        const stopped = await this.listTasks({ family, desiredStatus: 'STOPPED' }, signal);
        return (await this.describe(stopped, signal)).find(owns);
    }

    launch(id: string, key: string, signal: AbortSignal) {
        return this.clients.ecs.send(new RunTaskCommand({
            cluster: this.serviceArgs.cluster, taskDefinition: this.deployment.orchestratorTaskDefinition,
            count: 1, launchType: 'FARGATE', platformVersion: this.deployment.platformVersion,
            clientToken: id, startedBy: id.slice(4), networkConfiguration: { awsvpcConfiguration: this.deployment.network },
            overrides: { containerOverrides: [{ name: 'orchestrator', environment: [{ name: 'BRIDGE_PLAN_KEY', value: key }] }] }
        }), { abortSignal: signal });
    }

    async stopOrchestrator(arn: string, signal: AbortSignal) {
        let task = (await this.describe([arn], signal))[0];
        while (!task) {
            // A newly accepted task may not be visible to DescribeTasks yet.
            await delay(1500, undefined, { signal });
            task = (await this.describe([arn], signal))[0];
        }
        if (task.lastStatus === 'STOPPED') return;
        await this.clients.ecs.send(new StopTaskCommand({
            cluster: this.serviceArgs.cluster, task: arn, reason: 'NoSQL Bridge migration cleanup'
        }), { abortSignal: signal });
        while ((await this.describe([arn], signal))[0]?.lastStatus !== 'STOPPED') {
            await delay(1500, undefined, { signal });
        }
    }
}

export function launchWasRejected(error: unknown): boolean {
    // A rejection after an SDK retry cannot rule out acceptance of an earlier request.
    if (!(error instanceof Error)) return false;
    const metadata = (error as Error & { $metadata?: { attempts?: number; httpStatusCode?: number } }).$metadata;
    return metadata?.attempts === 1 && [400, 403, 404].includes(metadata.httpStatusCode ?? 0) &&
        ['AccessDeniedException', 'ClientException', 'ClusterNotFoundException', 'InvalidParameterException',
            'PlatformTaskDefinitionIncompatibilityException', 'PlatformUnknownException', 'UnsupportedFeatureException'].includes(error.name);
}

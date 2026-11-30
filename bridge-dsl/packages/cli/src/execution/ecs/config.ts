import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ECSClient, type AwsVpcConfiguration } from '@aws-sdk/client-ecs';
import { S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import { keys, object, text } from '../config.js';

export interface EcsDeployment {
    version: 1;
    environment: 'aws' | 'floci';
    region: string;
    accountId: string;
    clusterArn: string;
    workerService: string;
    workerTaskDefinition: string;
    orchestratorTaskDefinition: string;
    platformVersion: string;
    network: AwsVpcConfiguration;
    plansBucket: string;
    queueArn: string;
    queueUrl: string;
    tableName: string;
    tableArn: string;
    logGroups: { orchestrator: string; worker: string };
}

export function parseEcsConfig(settings: Record<string, unknown>, configFile: string) {
    keys(settings, ['deploymentFile', 'emulatorEndpoint'], 'providers.ecs');
    const deploymentFile = path.resolve(path.dirname(configFile), text(settings.deploymentFile, 'providers.ecs.deploymentFile'));
    return { deploymentFile, emulatorEndpoint: parseEmulatorEndpoint(settings.emulatorEndpoint) };
}

export function parseEmulatorEndpoint(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    let url: URL;
    try { url = new URL(text(value, 'providers.ecs.emulatorEndpoint')); }
    catch { throw new Error('providers.ecs.emulatorEndpoint must be an HTTP URL on a loopback IP.'); }
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
        throw new Error('providers.ecs.emulatorEndpoint must be an HTTP URL on a loopback IP, without any path or credentials.');
    }
    return url.origin;
}

export function parseDeployment(value: unknown, endpoint: string | undefined): EcsDeployment {
    const deployment = object(value, 'deployment');
    keys(deployment, ['version', 'environment', 'region', 'accountId', 'clusterArn', 'workerService', 'workerTaskDefinition',
        'orchestratorTaskDefinition', 'platformVersion', 'network', 'plansBucket', 'queueArn', 'queueUrl', 'tableName', 'tableArn', 'logGroups'], 'deployment');
    const field = (key: string, pattern: RegExp) => {
        const value = text(deployment[key], `deployment.${key}`);
        if (!pattern.test(value)) throw new Error(`Invalid deployment.${key}.`);
        return value;
    };
    const environment = deployment.environment;
    const accountId = field('accountId', /^\d{12}$/);
    if (deployment.version !== 1) throw new Error('Unsupported ECS deployment manifest version.');
    if (environment !== 'aws' && environment !== 'floci') throw new Error('Invalid ECS deployment environment.');
    if ((environment === 'floci') !== Boolean(endpoint) || (accountId === '000000000000') !== (environment === 'floci')) {
        throw new Error('Floci deployments require the fixture account and an explicit loopback endpoint. AWS deployments require a real account and official endpoints.');
    }
    const region = field('region', /^[a-z]{2}(?:-[a-z]+)+-\d+$/);
    const network = object(deployment.network, 'deployment.network');
    keys(network, ['subnets', 'securityGroups', 'assignPublicIp'], 'deployment.network');
    const idList = (key: string, pattern: RegExp): string[] => {
        const values = network[key];
        if (!Array.isArray(values) || values.length === 0 || values.some(value => typeof value !== 'string' || !pattern.test(value))) {
            throw new Error(`Invalid deployment.network.${key}.`);
        }
        return values;
    };
    const assignPublicIp = network.assignPublicIp;
    if (assignPublicIp !== 'ENABLED' && assignPublicIp !== 'DISABLED') throw new Error('Invalid deployment.network.assignPublicIp.');
    const groups = object(deployment.logGroups, 'deployment.logGroups');
    keys(groups, ['orchestrator', 'worker'], 'deployment.logGroups');
    const logGroup = (role: string) => {
        const name = text(groups[role], `deployment.logGroups.${role}`);
        if (!/^\/[\w/.#-]+$/.test(name)) throw new Error(`Invalid deployment.logGroups.${role}.`);
        return name;
    };
    const tableName = field('tableName', /^[\w.-]{3,255}$/);
    const tableArn = text(deployment.tableArn, 'deployment.tableArn');
    if (tableArn !== `arn:aws:dynamodb:${region}:${accountId}:table/${tableName}`) throw new Error('Deployment table ARN does not match the region, account or table name.');
    const ecsArn = `arn:aws:ecs:${region}:${accountId}:`;
    const queueArn = field('queueArn', new RegExp(`^arn:aws:sqs:${region}:${accountId}:[\\w-]{1,80}$`));
    const queueName = queueArn.split(':').at(-1);
    const queueUrl = text(deployment.queueUrl, 'deployment.queueUrl');
    if (environment === 'aws' && queueUrl !== `https://sqs.${region}.amazonaws.com/${accountId}/${queueName}`) {
        throw new Error('Deployment queue URL does not match its official regional endpoint and ARN.');
    }
    return {
        version: 1, environment, region, accountId, tableName, tableArn, queueArn,
        clusterArn: field('clusterArn', new RegExp(`^${ecsArn}cluster/[\\w-]+$`)),
        workerService: field('workerService', /^[\w-]+$/),
        workerTaskDefinition: field('workerTaskDefinition', new RegExp(`^${ecsArn}task-definition/[\\w-]+:[1-9][0-9]*$`)),
        orchestratorTaskDefinition: field('orchestratorTaskDefinition', new RegExp(`^${ecsArn}task-definition/[\\w-]+:[1-9][0-9]*$`)),
        platformVersion: field('platformVersion', /^\d+\.\d+\.\d+$/),
        network: { subnets: idList('subnets', /^subnet-[a-z0-9]+$/), securityGroups: idList('securityGroups', /^sg-[a-z0-9]+$/), assignPublicIp },
        plansBucket: field('plansBucket', /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
        queueUrl: endpoint ? `${endpoint}/${accountId}/${queueName}` : queueUrl,
        logGroups: { worker: logGroup('worker'), orchestrator: logGroup('orchestrator') }
    };
}

export async function loadDeployment(file: string, endpoint: string | undefined): Promise<EcsDeployment> {
    let parsed: unknown;
    try { parsed = JSON.parse(await readFile(file, 'utf8')); }
    catch { throw new Error(`Cannot read ECS deployment manifest ${file}. Apply Terraform for this environment first.`); }
    return parseDeployment(parsed, endpoint);
}

export function createClients(deployment: EcsDeployment, endpoint?: string) {
    const config = {
        region: deployment.region, maxAttempts: 4, retryMode: 'standard', ignoreConfiguredEndpointUrls: true,
        ...(endpoint ? { endpoint, credentials: { accessKeyId: deployment.accountId, secretAccessKey: 'floci-test-only' } } : {})
    };
    return {
        ecs: new ECSClient(config),
        s3: new S3Client({ ...config, forcePathStyle: Boolean(endpoint), followRegionRedirects: false }),
        sqs: new SQSClient({ ...config, useQueueUrlAsEndpoint: false }),
        dynamo: new DynamoDBClient(config),
        logs: new CloudWatchLogsClient(config)
    };
}

export type EcsClients = ReturnType<typeof createClients>;

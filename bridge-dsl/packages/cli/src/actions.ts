import type { BridgeExecutionPlan, BridgeModel } from 'bridge-language';
import { createBridgeServices, createExecutionPlan } from 'bridge-language';
import chalk from 'chalk';
import { randomUUID } from 'node:crypto';
import { NodeFileSystem } from 'langium/node';
import * as path from 'node:path';
import { extractAstNode, extractDocument } from './util.js';
import { writeExecutionPlan } from './execution-plan-writer.js';
import { loadRunConfig } from './execution/config.js';
import { parseEcsConfig } from './execution/ecs/config.js';
import { runEcs } from './execution/ecs/provider.js';

async function loadModel(source: string): Promise<BridgeModel> {
    const services = createBridgeServices(NodeFileSystem).Bridge;
    return extractAstNode<BridgeModel>(source, services);
}

function savePlan(plan: BridgeExecutionPlan, source: string, output?: string): string {
    const destination = output ?? path.join(
        path.dirname(source),
        `${path.basename(source, path.extname(source))}.plan.json`
    );
    const planPath = writeExecutionPlan(plan, destination);
    console.log(chalk.green(`Compiled execution plan: ${planPath}`));
    return planPath;
}

export const compileAction = async (source: string, options: { output?: string } = {}): Promise<void> => {
    const model = await loadModel(source);
    savePlan(createExecutionPlan(model), source, options.output);
};

export async function runAction(
    source: string, options: { output?: string; config?: string; logsDir?: string }
): Promise<void> {
    const configFile = options.config ?? 'bridge.yaml';
    const { ecs, parallelism, timeoutSeconds } = await loadRunConfig(configFile);
    const deployment = parseEcsConfig(ecs, configFile);
    const model = await loadModel(source);
    const plan = createExecutionPlan(model);
    savePlan(plan, source, options.output);
    console.log('COMPILED');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
        const result = await runEcs({
            id: `brg-${randomUUID()}`, plan, logsDir: options.logsDir,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutSeconds * 1000)]),
            onProgress: progress => console.log(`${progress.state} ${progress.migrationId ?? ''} (${progress.acknowledged}/${progress.published ?? '?'} WorkUnits)`)
        }, deployment, parallelism);
        const duration = (result.durationMs / 1000).toFixed(2);
        if (result.status !== 'completed') throw new Error(`${result.status.toUpperCase()} ${result.id} after ${duration}s. ${result.message ?? 'Execution failed.'}`);
        console.log(`COMPLETED ${result.migrationId ?? result.id} (${result.acknowledged}/${result.published} WorkUnits acknowledged) in ${duration}s`);
    } finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
    }
}

export const validateAction = async (source: string): Promise<void> => {
    const services = createBridgeServices(NodeFileSystem).Bridge;
    await extractDocument(source, services);
    console.log(chalk.green(`Model is valid: ${source}`));
};

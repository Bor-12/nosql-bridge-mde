import { readFile } from 'node:fs/promises';
import { parseDocument } from 'yaml';
type ObjectValue = Record<string, unknown>;
export function object(value: unknown, name: string): ObjectValue {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be a mapping.`);
    return value as ObjectValue;
}
export function keys(value: ObjectValue, allowed: string[], name: string): void {
    for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Unknown configuration: ${name}.${key}`);
}
export function text(value: unknown, name: string): string {
    if (typeof value !== 'string' || !value.trim() || /[\r\n\0]/.test(value)) throw new Error(`${name} must be a nonblank single-line string.`);
    return value;
}
export function integer(value: unknown, name: string, min: number, max: number): number {
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
    return value as number;
}

export function parseRunConfig(source: string, env: NodeJS.ProcessEnv = process.env) {
    const document = parseDocument(source, { uniqueKeys: true });
    if (document.errors.length) throw new Error('Invalid YAML configuration (check syntax and duplicate keys).');
    const resolve = (value: unknown): unknown => {
        if (typeof value === 'string') return value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, name: string) => {
            if (!env[name]?.trim()) throw new Error(`Missing environment variable: ${name}`);
            return env[name]!;
        });
        return value;
    };
    const root = object(document.toJS({ maxAliasCount: 20 }), 'configuration');
    const execution = object(root.execution ?? {}, 'execution');
    const { provider = 'ecs', parallelism, timeoutSeconds } = execution;
    const name = text(resolve(provider), 'execution.provider');
    if (name !== 'ecs') throw new Error(`Unsupported execution provider "${name}". Use "ecs" with a Floci or AWS deployment manifest.`);
    keys(root, ['execution', 'providers'], 'configuration');
    keys(execution, ['provider', 'parallelism', 'timeoutSeconds'], 'execution');
    const providers = object(root.providers ?? {}, 'providers');
    keys(providers, ['ecs'], 'providers');
    const ecs = object(providers.ecs ?? {}, 'providers.ecs');
    return {
        parallelism: integer(resolve(parallelism === undefined ? 1 : parallelism), 'execution.parallelism', 1, 64),
        timeoutSeconds: integer(resolve(timeoutSeconds ?? 600), 'execution.timeoutSeconds', 1, 86400),
        ecs: Object.fromEntries(Object.entries(ecs).map(([key, value]) => [key, resolve(value)]))
    };
}

export async function loadRunConfig(file: string) {
    let source: string;
    try { source = await readFile(file, 'utf8'); } catch { throw new Error(`Cannot read configuration file: ${file}`); }
    return parseRunConfig(source);
}

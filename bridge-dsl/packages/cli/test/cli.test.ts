import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const fixtures = fileURLToPath(new URL('../../../test-inputs/', import.meta.url));
let directory: string;

beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'brg-validate-'));
});

afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
});

function run(...args: string[]) {
    return invokeCli(args);
}

function invokeCli(args: string[], env: NodeJS.ProcessEnv = {}, nodeArgs: string[] = []) {
    const result = spawnSync(process.execPath, [...nodeArgs, cli, ...args], {
        cwd: directory,
        encoding: 'utf8',
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...env },
        timeout: 10000
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    return result;
}

function copyFixture(name: string) {
    copyFileSync(path.join(fixtures, name), path.join(directory, name));
}

function copyMongoTargetModel(): void {
    const model = readFileSync(path.join(fixtures, 'minimal.brg'), 'utf8')
        .replace('target DynamoDB', 'target MongoDB')
        .replace('table "Products"', 'database "shop"')
        .replace('partitionKey "id"', 'collection "products_copy"');
    writeFileSync(path.join(directory, 'mongo-target.brg'), model);
}

describe('brg validate', () => {
    it('accepts a valid model without modifying it or creating output files', () => {
        copyFixture('minimal.brg');
        const source = readFileSync(path.join(directory, 'minimal.brg'), 'utf8');

        const result = run('validate', 'minimal.brg');

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Model is valid: minimal.brg');
        expect(result.stderr).toBe('');
        expect(readdirSync(directory)).toEqual(['minimal.brg']);
        expect(readFileSync(path.join(directory, 'minimal.brg'), 'utf8')).toBe(source);
    });

    it('reports the registered semantic diagnostics and fails without creating output', () => {
        copyFixture('default-errors.brg');

        const result = run('validate', 'default-errors.brg');

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('There are validation errors:');
        expect(result.stderr).toMatch(/line \d+: .*toDecimal/);
        expect(result.stderr).toContain('UnknownTransformation');
        expect(result.stderr.match(/^line \d+:/gm)).toHaveLength(5);
        expect(readdirSync(directory)).toEqual(['default-errors.brg']);
    });

    it('reports syntax diagnostics and fails without creating output', () => {
        const source = readFileSync(path.join(fixtures, 'minimal.brg'), 'utf8');
        writeFileSync(path.join(directory, 'syntax-error.brg'), source.trimEnd().slice(0, -1));

        const result = run('validate', 'syntax-error.brg');

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toMatch(/line \d+: .*Expecting/);
        expect(readdirSync(directory)).toEqual(['syntax-error.brg']);
    });

    it('rejects a nonexistent file', () => {
        const result = run('validate', 'missing.brg');

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('File missing.brg does not exist.');
        expect(readdirSync(directory)).toEqual([]);
    });

    it('rejects an unsupported extension', () => {
        copyFileSync(path.join(fixtures, 'minimal.brg'), path.join(directory, 'model.txt'));

        const result = run('validate', 'model.txt');

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('Please choose a file with one of these extensions: .brg.');
        expect(readdirSync(directory)).toEqual(['model.txt']);
    });
});

describe('brg compile', () => {
    it('compiles a valid MongoDB source and target model', () => {
        copyMongoTargetModel();
        const result = run('compile', 'mongo-target.brg');
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        const plan = JSON.parse(readFileSync(path.join(directory, 'mongo-target.plan.json'), 'utf8'));
        expect(plan.source.technology).toBe('mongodb');
        expect(plan.target.technology).toBe('mongodb');
    });
    it.each(['minimal.brg', path.join('models', 'minimal.brg')])('writes the default plan beside %s', source => {
        const sourcePath = path.join(directory, source);
        mkdirSync(path.dirname(sourcePath), { recursive: true });
        copyFileSync(path.join(fixtures, 'minimal.brg'), sourcePath);
        const output = path.join(path.dirname(source), 'minimal.plan.json');

        const result = run('compile', source);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`Compiled execution plan: ${output}`);
        expect(result.stderr).toBe('');
        expect(JSON.parse(readFileSync(path.join(directory, output), 'utf8'))).toMatchObject({
            planVersion: 1,
            bridgeName: 'ProductBridge'
        });
        expect(readdirSync(path.dirname(sourcePath)).sort()).toEqual(['minimal.brg', 'minimal.plan.json']);
        expect(readFileSync(sourcePath, 'utf8')).toBe(readFileSync(path.join(fixtures, 'minimal.brg'), 'utf8'));
    });

    it.each(['-o', '--output'])('uses exactly the output path provided with %s', option => {
        copyFixture('minimal.brg');

        const result = run('compile', 'minimal.brg', option, 'plan.json');

        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(JSON.parse(readFileSync(path.join(directory, 'plan.json'), 'utf8'))).toMatchObject({
            planVersion: 1,
            bridgeName: 'ProductBridge'
        });
        expect(readdirSync(directory).sort()).toEqual(['minimal.brg', 'plan.json']);
    });

    it.each([
        { options: [] },
        { options: ['-o', path.join('plans', 'invalid.json')] }
    ])('rejects semantic errors before creating any output ($options)', ({ options }) => {
        copyFixture('default-errors.brg');

        const result = run('compile', 'default-errors.brg', ...options);

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('There are validation errors:');
        expect(result.stderr).toContain("Unknown transformation 'UnknownTransformation'.");
        expect(result.stderr.match(/^line \d+:/gm)).toHaveLength(5);
        expect(readdirSync(directory)).toEqual(['default-errors.brg']);
    });

    it('rejects syntax errors without leaving a partial plan', () => {
        const source = readFileSync(path.join(fixtures, 'minimal.brg'), 'utf8');
        writeFileSync(path.join(directory, 'syntax-error.brg'), source.trimEnd().slice(0, -1));

        const result = run('compile', 'syntax-error.brg');

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toMatch(/line \d+: .*Expecting/);
        expect(readdirSync(directory)).toEqual(['syntax-error.brg']);
    });
});

describe('CLI public commands', () => {
    it.each([
        ['validate', '9007199254740993', 'Integer default'],
        ['compile', '9007199254740993', 'Integer default'],
        ['validate', '12345678901234567890.123456789', 'Decimal default'],
        ['compile', '12345678901234567890.123456789', 'Decimal default']
    ])('%s rejects unsafe numeric defaults (%s) without changing the plan', (command, literal, diagnostic) => {
        const model = readFileSync(path.join(fixtures, 'minimal.brg'), 'utf8')
            .replace('price -> price', `price -> price default ${literal}`);
        writeFileSync(path.join(directory, 'numeric.brg'), model);
        if (command === 'compile') writeFileSync(path.join(directory, 'numeric.plan.json'), 'previous plan');

        const result = run(command, 'numeric.brg');

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain(diagnostic);
        expect(readdirSync(directory).sort()).toEqual(command === 'compile'
            ? ['numeric.brg', 'numeric.plan.json'] : ['numeric.brg']);
        if (command === 'compile') expect(readFileSync(path.join(directory, 'numeric.plan.json'), 'utf8')).toBe('previous plan');
    });

    it.each([
        ['validate', 'uri'], ['compile', 'uri'],
        ['validate', 'futureOperationalSetting'], ['compile', 'futureOperationalSetting']
    ])('%s rejects undeclared connector property %s without generating a plan', (command, property) => {
        const model = readFileSync(path.join(fixtures, 'minimal.brg'), 'utf8')
            .replace('database "shop"', `database "shop" ${property} "example-value"`);
        writeFileSync(path.join(directory, 'invalid.brg'), model);
        const result = run(command, 'invalid.brg');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`Unknown property '${property}' for MongoDB source.`);
        expect(result.stdout).toBe('');
        expect(readdirSync(directory)).toEqual(['invalid.brg']);
    });
    it('requires --config for run before loading the model or starting Java', () => {
        const result = run('run', 'missing.brg');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("required option '--config <file>'");
        expect(readdirSync(directory)).toEqual([]);
    });
    it('documents distributed execution without a Java runtime override', () => {
        const result = run('run', '--help');
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('ECS in Floci or AWS');
        expect(result.stdout).toContain('--logs-dir <directory>');
        expect(result.stdout).not.toContain('--runtime');
    });

    it('rejects the removed Docker provider before compiling the model', () => {
        copyFixture('minimal.brg');
        writeFileSync(path.join(directory, 'legacy.yaml'), 'execution:\n  provider: docker\n');
        const result = run('run', 'minimal.brg', '--config', 'legacy.yaml');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Use "ecs" with a Floci or AWS deployment manifest.');
        expect(readdirSync(directory).sort()).toEqual(['legacy.yaml', 'minimal.brg']);
    });

    it('exits nonzero when the ECS manifest cannot be read', () => {
        copyFixture('minimal.brg');
        writeFileSync(path.join(directory, 'bridge.yaml'), 'providers:\n  ecs:\n    deploymentFile: ./missing.json\n');

        const result = run('run', 'minimal.brg', '--config', 'bridge.yaml');

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Cannot read ECS deployment manifest');
        expect(result.stdout).not.toContain('COMPLETED');
    });

    it('continues documenting output selection for compile', () => {
        const result = run('compile', '--help');

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('-o, --output <file>');
        expect(result.stdout).not.toContain('--keep-plan');
    });

    it('rejects --keep-plan without creating a plan', () => {
        copyFixture('minimal.brg');

        const result = run('run', 'minimal.brg', '--config', 'bridge.yml', '--keep-plan');

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("unknown option '--keep-plan'");
        expect(readdirSync(directory)).toEqual(['minimal.brg']);
    });

    it('exposes validate, compile and run without the legacy generate command', () => {
        const result = run('--help');

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('validate <file>');
        expect(result.stdout).toContain('compile [options] <file>');
        expect(result.stdout).toContain('run [options] <file>');
        expect(result.stdout).not.toContain('generate');
        expect(result.stderr).toBe('');
    });

    it('rejects the removed generate command', () => {
        const result = run('generate', 'minimal.brg', 'plan.json');

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("unknown command 'generate'");
        expect(readdirSync(directory)).toEqual([]);
    });
});

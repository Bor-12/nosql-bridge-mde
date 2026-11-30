import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const result = await build({
    entryPoints: ['src/main.ts'], outfile: 'dist/cli.js', bundle: true,
    platform: 'node', format: 'esm', target: 'node22', minify: true,
    metafile: true, legalComments: 'inline',
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" }
});

// Retain the licenses of the packages actually included in the bundle.
const roots = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
    if (!input.includes('node_modules/')) continue;
    let dir = path.dirname(path.resolve(input));
    while (dir !== path.dirname(dir)) {
        try {
            const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
            if (pkg.name) { roots.add(dir); break; }
        } catch {}
        dir = path.dirname(dir);
    }
}
// Some AWS SDK packages omit the monorepo's Apache license from their tarballs.
const awsLicense = path.join(path.dirname(fileURLToPath(import.meta.resolve('@aws-sdk/client-ecs'))), '..', 'LICENSE');
const licenses = new Map();
for (const root of [...roots].sort()) {
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    const label = `${pkg.name}@${pkg.version} (${pkg.license ?? 'see upstream'})`;
    let license;
    for (const file of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'License.txt', 'license']) {
        try { license = await readFile(path.join(root, file), 'utf8'); break; } catch {}
    }
    if (!license && pkg.name.startsWith('@aws-sdk/') && pkg.license === 'Apache-2.0' &&
        pkg.repository?.url === 'https://github.com/aws/aws-sdk-js-v3.git') {
        license = await readFile(awsLicense, 'utf8');
    }
    if (!license) throw new Error(`Missing license notice for ${pkg.name}`);
    const body = license.replaceAll('\r\n', '\n').trimEnd();
    if (!licenses.has(body)) licenses.set(body, []);
    licenses.get(body).push(label);
}
const notices = [...licenses].map(([license, names]) => `\n${names.map(name => `=== ${name} ===`).join('\n')}\n${license}\n`).join('');
await writeFile('THIRD_PARTY_NOTICES.txt', notices);

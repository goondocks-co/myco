// Build a single target via TARGET env var — used by CI matrix, Makefile
// source builds, and the plain `npm run build` local flow. Defaults to the host
// platform when TARGET is unset so local builds don't need every target
// staged. No shell interpolation.

import { tsImport } from 'tsx/esm/api';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stampDevelopmentVersion } from './install-marker-schema.mjs';
import { patchWindowsExecutable } from './windows-manifest.mjs';
import { signExecutable } from './sign-executable.mjs';
import { RELEASE_TARGETS, binaryFileName, hostReleaseTarget, releaseTarget } from './release-targets.mjs';

const { spawnSync } = await tsImport('@goondocks/myco-shared/child-process', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
});

function buildSingleTarget() {
  const target = process.env.TARGET ?? hostReleaseTarget()?.name;
  if (!target) {
    process.stderr.write(`[build:binary] no TARGET and host platform ${process.platform}-${process.arch} is unsupported\n`);
    process.exit(2);
  }

  const declared = releaseTarget(target);
  if (!declared) {
    process.stderr.write(`[build:binary] unknown TARGET="${target}" (valid: ${RELEASE_TARGETS.map((one) => one.name).join(', ')})\n`);
    process.exit(2);
  }

  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dashboard = spawnSync(process.execPath, ['--import', 'tsx', path.join(pkgRoot, 'scripts', 'gen-ui-assets.ts')], {
    cwd: pkgRoot, stdio: 'inherit', env: process.env,
  });
  if (dashboard.error || dashboard.status !== 0) {
    throw new Error('[build:binary] Dashboard preparation failed. Run `npm run build:ui` from the repository root.', { cause: dashboard.error });
  }
  if (!fs.existsSync(path.join(pkgRoot, 'src', 'server-ui-assets.generated.ts'))) {
    throw new Error('[build:binary] Dashboard bundle is absent. Run `npm run build:ui` from the repository root.');
  }
  const entry = path.join(pkgRoot, 'src', 'entries', `cli.${target}.ts`);
  if (!fs.existsSync(entry)) {
    process.stderr.write(`[build:binary] missing entry: ${entry}\n`);
    process.exit(1);
  }

  const pkgPath = path.join(pkgRoot, 'package.json');
  const pkgRaw = fs.readFileSync(pkgPath, 'utf-8');
  const pkgJson = JSON.parse(pkgRaw);

  // The compiled entry embeds the temporary package version; the manifest keeps its original bytes.
  const DEV_VERSION_PLACEHOLDER = '0.0.0-dev';
  let stampedPkg = false;
  if (pkgJson.version === DEV_VERSION_PLACEHOLDER) {
    const described = spawnSync(
      'git',
      ['describe', '--tags', '--always', '--match', 'myco/v*'],
      { cwd: pkgRoot, encoding: 'utf-8' },
    );
    const description = described.status === 0 ? (described.stdout ?? '').trim() : '';
    fs.writeFileSync(pkgPath, `${JSON.stringify({ ...pkgJson, version: stampDevelopmentVersion(description) }, null, 2)}\n`);
    stampedPkg = true;
  }
  const mycoVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version;

  // Compile into the target workspace used by release and source builds.
  const platformPkgDir = path.resolve(pkgRoot, '..', `myco-${target}`);
  const outputDir = path.join(platformPkgDir, 'bin');
  fs.mkdirSync(outputDir, { recursive: true });
  const binaryName = binaryFileName(declared);
  const outfile = path.join(outputDir, binaryName);

  // Bun's `-baseline` x64 variant omits modern SIMD (AVX2). Required to run
  // under Windows-on-ARM x64 emulation (pre-24H2 lacks AVX2) and on older x64
  // CPUs. Opt in with BASELINE=1; native x64 hardware uses the default build.
  const bunTarget = process.env.BASELINE === '1' ? `bun-${target}-baseline` : `bun-${target}`;

  process.stdout.write(`[build:binary] ${target} (${bunTarget}) -> ${outfile} (version ${mycoVersion})\n`);
  let status = 1;
  let compileDir;
  try {
    compileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-compile-'));
    const result = spawnSync(
      'bun',
      // `--splitting` makes every dynamic import a chunk the binary reads only when it is reached: a hook loads its own
      // chunk (`entries/dispatch.ts`) and never parses the rest of the CLI.
      ['build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', '--splitting', '--minify', `--target=${bunTarget}`, entry, '--outfile', outfile],
      { stdio: 'inherit', cwd: compileDir, env: process.env },
    );
    status = result.status ?? 1;
    if (status === 0 && declared.platform === 'win32') patchWindowsExecutable(outfile);
    if (status === 0) signExecutable({ target, outfile });
  } finally {
    // Restore the exact original package.json bytes so the working tree (and any
    // release-stamped version) is never left mutated by a dev build.
    if (stampedPkg) fs.writeFileSync(pkgPath, pkgRaw);
    if (compileDir !== undefined) fs.rmSync(compileDir, { recursive: true, force: true });
  }
  process.exit(status);

}

buildSingleTarget();

#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const webDir = path.join(repoRoot, 'web');
const distDir = path.join(webDir, 'dist');
const rawfileWebDir = path.join(
  repoRoot,
  'harmony',
  'entry',
  'src',
  'main',
  'resources',
  'rawfile',
  'web',
);

function parseArgs(argv) {
  const args = new Set(argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log(
      [
        'Usage: node scripts/sync-web-to-harmony.mjs [--skip-build]',
        '',
        'Options:',
        '  --skip-build   Skip running `npm run build` in web/ and sync existing web/dist directly',
        '  -h, --help     Show this help message',
      ].join('\n'),
    );
    process.exit(0);
  }
  return {
    skipBuild: args.has('--skip-build'),
  };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function runWebBuild() {
  console.log('[sync-web-to-harmony] Building web/ static bundle (`npm run build`)...');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npmCmd, ['run', 'build'], {
    cwd: webDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) {
    throw new Error(`Failed to spawn ${npmCmd}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`web/ build exited with status ${result.status}`);
  }
}

function validateDistBundle(sourceDir) {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(
      `Source build directory not found: ${sourceDir}. Run without --skip-build or build web/ first.`,
    );
  }

  const indexPath = path.join(sourceDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Missing index.html in ${sourceDir}`);
  }

  const indexHtml = fs.readFileSync(indexPath, 'utf8');
  const hasRelativeAssets = /(?:src|href)=["']\.\/assets\//i.test(indexHtml);
  const hasAbsoluteAssets = /(?:src|href)=["']\/assets\//i.test(indexHtml);

  if (hasAbsoluteAssets) {
    throw new Error(
      'Invalid index.html: detected absolute `/assets/` URLs. Ensure web/vite.config.ts keeps `base: "./"` for rawfile:// loading.',
    );
  }
  if (!hasRelativeAssets) {
    throw new Error(
      'Invalid index.html: expected relative `./assets/` references for HarmonyOS rawfile bundle.',
    );
  }

  const assetsDir = path.join(sourceDir, 'assets');
  if (!fs.existsSync(assetsDir) || !fs.statSync(assetsDir).isDirectory()) {
    throw new Error(`Missing assets directory: ${assetsDir}`);
  }
  const assetEntries = fs.readdirSync(assetsDir);
  if (assetEntries.length === 0) {
    throw new Error(`Assets directory is empty: ${assetsDir}`);
  }
}

function collectFilesRecursive(dir, baseDir = dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursive(fullPath, baseDir));
    } else if (entry.isFile()) {
      const stat = fs.statSync(fullPath);
      files.push({
        relativePath: path.relative(baseDir, fullPath).split(path.sep).join('/'),
        size: stat.size,
      });
    }
  }
  return files;
}

function syncDistToRawfile(sourceDir, targetDir) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  fs.cpSync(sourceDir, targetDir, { recursive: true, force: true });
}

function main() {
  const { skipBuild } = parseArgs(process.argv);

  if (!skipBuild) {
    runWebBuild();
  } else {
    console.log('[sync-web-to-harmony] --skip-build enabled, reusing existing web/dist');
  }

  validateDistBundle(distDir);
  syncDistToRawfile(distDir, rawfileWebDir);
  validateDistBundle(rawfileWebDir);

  const syncedFiles = collectFilesRecursive(rawfileWebDir);
  const totalBytes = syncedFiles.reduce((acc, file) => acc + file.size, 0);
  const assetFiles = syncedFiles.filter((file) => file.relativePath.startsWith('assets/'));
  const largest = [...syncedFiles].sort((a, b) => b.size - a.size).slice(0, 5);

  console.log('[sync-web-to-harmony] Sync completed and verified successfully:');
  console.log(`  Source:      ${path.relative(repoRoot, distDir)}`);
  console.log(`  Destination: ${path.relative(repoRoot, rawfileWebDir)}`);
  console.log(`  Files:       ${syncedFiles.length} total (${assetFiles.length} under ./assets/)`);
  console.log(`  Total size:  ${formatBytes(totalBytes)} (${totalBytes} bytes)`);
  console.log('  Checks:      index.html OK, relative ./assets/ references OK');
  if (largest.length > 0) {
    console.log('  Largest files:');
    for (const file of largest) {
      console.log(`    - ${file.relativePath} (${formatBytes(file.size)})`);
    }
  }
}

try {
  main();
} catch (err) {
  console.error(`[sync-web-to-harmony] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

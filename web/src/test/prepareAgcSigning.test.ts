import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(process.cwd(), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'prepare-agc-signing.ps1');

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findRealKeytool(): string | null {
  const sdkParent = process.env.DEVECO_SDK_HOME ? path.dirname(process.env.DEVECO_SDK_HOME) : '';
  const candidates = [
    process.env.DEVECO_STUDIO_HOME
      ? path.join(process.env.DEVECO_STUDIO_HOME, 'jbr', 'bin', 'keytool.exe')
      : '',
    sdkParent ? path.join(sdkParent, 'jbr', 'bin', 'keytool.exe') : '',
    'C:\\Program Files\\Huawei\\DevEco Studio\\jbr\\bin\\keytool.exe',
    'D:\\Program Files\\Huawei\\DevEco Studio\\jbr\\bin\\keytool.exe',
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'keytool.exe') : '',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function quotePsSingle(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function runPsScript(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; scriptCommand?: string } = {},
): { status: number; stdout: string; stderr: string; combined: string } {
  const utf8Preamble = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ';
  let command: string;
  if (options.scriptCommand) {
    command = `${utf8Preamble}${options.scriptCommand}`;
  } else {
    const renderedArgs = args
      .map((arg) => (arg.startsWith('-') ? arg : quotePsSingle(arg)))
      .join(' ');
    command = `${utf8Preamble}& ${quotePsSingle(SCRIPT_PATH)} ${renderedArgs}; exit $LASTEXITCODE`;
  }

  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
    {
      encoding: 'utf8',
      env: options.env ?? process.env,
      windowsHide: true,
      timeout: 30_000,
    },
  );
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  return {
    status: res.status ?? -1,
    stdout,
    stderr,
    combined: `${stdout}\n${stderr}`,
  };
}

describe('scripts/prepare-agc-signing.ps1 M4-R3 security & rotation hardening (N05/N08/N09/N10/N12)', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('static contract: uses -LiteralPath, -cne, exact [Empty], SPKI comparison, staging rotation, and Git tracking/ignore refusal', () => {
    const src = fs.readFileSync(SCRIPT_PATH, 'utf8');
    const nonCommentSrc = src
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    // N05: no wildcard-expanding -Path on Remove-Item/Test-Path/Get-ChildItem/Get-Content
    expect(nonCommentSrc).not.toMatch(/\bRemove-Item\s+-Path\b/);
    expect(nonCommentSrc).not.toMatch(/\bTest-Path\s+-Path\b/);
    expect(nonCommentSrc).not.toMatch(/\bGet-ChildItem\s+-Path\b/);
    expect(nonCommentSrc).toContain('-LiteralPath');
    expect(nonCommentSrc).toContain('[System.IO.File]::Replace(');
    // N08: no -like wildcard bug on [Empty] in active code
    expect(nonCommentSrc).not.toMatch(/-like\s+['"][^'"]*\[Empty\][^'"]*['"]/i);
    expect(nonCommentSrc).toContain('.Equals("[Empty]"');
    // N09: DER SPKI comparison for .cer vs .p12/.csr
    expect(nonCommentSrc).toContain('Get-SpkiSha256FromX509Der');
    expect(nonCommentSrc).toContain('Get-SpkiSha256FromCsrDer');
    // N10: case-sensitive password comparison
    expect(nonCommentSrc).toContain('-cne');
    expect(nonCommentSrc).not.toMatch(/\$p1\s+-ne\s+\$p2/);
    // N12: tracks both ls-files and check-ignore, and never claims confirmed when git missing
    expect(nonCommentSrc).toContain('ls-files --error-unmatch');
    expect(nonCommentSrc).toContain('check-ignore -q');
  });

  const isWin = process.platform === 'win32';
  const realKeytool = isWin ? findRealKeytool() : null;

  it.skipIf(!isWin || !realKeytool)(
    'N05 + N09: generates into bracketed paths without touching sibling files, preserves old keys on failed -Force rotation, backs up on success, and detects matching vs mismatched .cer public keys',
    () => {
      const root = makeTempDir('ao-agc-n05-');
      const bracketDir = path.join(root, 'sign[test]');
      fs.mkdirSync(bracketDir, { recursive: true });

      // Sibling files that would have been deleted by wildcard expansion of `key[ab].p12`!
      const siblingA = path.join(bracketDir, 'keya.p12');
      const siblingB = path.join(bracketDir, 'keyb.p12');
      const siblingCsr = path.join(bracketDir, 'keya.csr');
      fs.writeFileSync(siblingA, 'SIBLING_A_MUST_SURVIVE');
      fs.writeFileSync(siblingB, 'SIBLING_B_MUST_SURVIVE');
      fs.writeFileSync(siblingCsr, 'SIBLING_CSR_MUST_SURVIVE');

      const fakeEmptyHdc = path.join(root, 'fake-hdc.cmd');
      fs.writeFileSync(
        fakeEmptyHdc,
        '@echo off\r\nif "%1"=="-v" (echo Ver: 3.1.0 & exit /b 0)\r\nif "%1"=="list" (echo [Empty] & exit /b 0)\r\nexit /b 0\r\n',
      );

      const envPass = { ...process.env, AO_SIGN_STOREPASS: 'PassWord123!' };

      // 1. Initial key generation with bracketed SignDir and bracketed FilePrefix
      const gen1 = runPsScript(
        [
          '-SignDir',
          bracketDir,
          '-FilePrefix',
          'key[ab]',
          '-KeytoolPath',
          realKeytool!,
          '-HdcPath',
          fakeEmptyHdc,
        ],
        { env: envPass },
      );
      expect(gen1.status, gen1.combined).toBe(0);

      const p12File = path.join(bracketDir, 'key[ab].p12');
      const csrFile = path.join(bracketDir, 'key[ab].csr');
      expect(fs.existsSync(p12File)).toBe(true);
      expect(fs.existsSync(csrFile)).toBe(true);
      expect(fs.readFileSync(siblingA, 'utf8')).toBe('SIBLING_A_MUST_SURVIVE');
      expect(fs.readFileSync(siblingB, 'utf8')).toBe('SIBLING_B_MUST_SURVIVE');
      expect(fs.readFileSync(siblingCsr, 'utf8')).toBe('SIBLING_CSR_MUST_SURVIVE');

      const p12HashV1 = sha256File(p12File);
      const csrHashV1 = sha256File(csrFile);

      // Export a real .cer matching keypair V1 for N09 testing
      const cerV1File = path.join(bracketDir, 'debug-v1.cer');
      execFileSync(
        realKeytool!,
        [
          '-exportcert',
          '-rfc',
          '-alias',
          'ao_harmony_debug',
          '-keystore',
          p12File,
          '-storetype',
          'PKCS12',
          '-file',
          cerV1File,
          '-storepass:env',
          'AO_SIGN_STOREPASS',
        ],
        { env: envPass, windowsHide: true },
      );

      // DryRun with matching .cer MUST confirm public key match
      const dryMatch = runPsScript(
        [
          '-DryRun',
          '-SignDir',
          bracketDir,
          '-FilePrefix',
          'key[ab]',
          '-KeytoolPath',
          realKeytool!,
          '-HdcPath',
          fakeEmptyHdc,
        ],
        { env: envPass },
      );
      expect(dryMatch.status, dryMatch.combined).toBe(0);
      expect(dryMatch.combined).toContain('公钥已核验匹配');

      // DryRun with -Force MUST flag existing .cer as pending rotation (not valid for new rotated key)
      const dryForce = runPsScript(
        [
          '-DryRun',
          '-Force',
          '-SignDir',
          bracketDir,
          '-FilePrefix',
          'key[ab]',
          '-KeytoolPath',
          realKeytool!,
          '-HdcPath',
          fakeEmptyHdc,
        ],
        { env: envPass },
      );
      expect(dryForce.status, dryForce.combined).toBe(0);
      expect(dryForce.combined).toContain('PendingRotation');

      // 2. N05: -Force rotation where keytool FAILS during -certreq -> MUST preserve old .p12 and .csr byte-for-byte!
      const failingKeytool = path.join(root, 'fail-certreq-keytool.cmd');
      fs.writeFileSync(
        failingKeytool,
        `@echo off\r\n` +
          `echo %* | findstr /C:"-certreq" >nul\r\n` +
          `if %errorlevel%==0 (\r\n` +
          `  echo Simulated certreq failure 1>&2\r\n` +
          `  exit /b 42\r\n` +
          `)\r\n` +
          `"${realKeytool!}" %*\r\n`,
      );
      const failedRot = runPsScript(
        [
          '-Force',
          '-SignDir',
          bracketDir,
          '-FilePrefix',
          'key[ab]',
          '-KeytoolPath',
          failingKeytool,
          '-HdcPath',
          fakeEmptyHdc,
        ],
        { env: envPass },
      );
      expect(failedRot.status).not.toBe(0);
      expect(failedRot.combined).toContain('旧密钥材料已完整保留');
      expect(sha256File(p12File)).toBe(p12HashV1);
      expect(sha256File(csrFile)).toBe(csrHashV1);
      expect(fs.readFileSync(siblingA, 'utf8')).toBe('SIBLING_A_MUST_SURVIVE');
      expect(fs.readFileSync(siblingB, 'utf8')).toBe('SIBLING_B_MUST_SURVIVE');
      // Staging directory must have been cleaned up
      const leftoverStaging = fs
        .readdirSync(bracketDir)
        .filter((name) => name.startsWith('.tmp-agc-staging-'));
      expect(leftoverStaging).toEqual([]);

      // 3. N05 + N09: successful -Force rotation replaces .p12/.csr, backs up V1, preserves siblings, and flags old V1 .cer as MISMATCHED!
      const rotSuccess = runPsScript(
        [
          '-Force',
          '-SignDir',
          bracketDir,
          '-FilePrefix',
          'key[ab]',
          '-KeytoolPath',
          realKeytool!,
          '-HdcPath',
          fakeEmptyHdc,
        ],
        { env: envPass },
      );
      expect(rotSuccess.status, rotSuccess.combined).toBe(0);
      expect(sha256File(p12File)).not.toBe(p12HashV1);
      expect(sha256File(csrFile)).not.toBe(csrHashV1);
      // Sibling files STILL untouched
      expect(fs.readFileSync(siblingA, 'utf8')).toBe('SIBLING_A_MUST_SURVIVE');
      expect(fs.readFileSync(siblingB, 'utf8')).toBe('SIBLING_B_MUST_SURVIVE');
      // Backups exist and match V1 bytes
      const bakP12s = fs
        .readdirSync(bracketDir)
        .filter((n) => n.startsWith('key[ab].bak-') && n.endsWith('.p12'));
      const bakCsrs = fs
        .readdirSync(bracketDir)
        .filter((n) => n.startsWith('key[ab].bak-') && n.endsWith('.csr'));
      expect(bakP12s).toHaveLength(1);
      expect(bakCsrs).toHaveLength(1);
      expect(sha256File(path.join(bracketDir, bakP12s[0]))).toBe(p12HashV1);
      expect(sha256File(path.join(bracketDir, bakCsrs[0]))).toBe(csrHashV1);

      // N09: old V1 .cer MUST be flagged as mismatched, NOT matched!
      expect(rotSuccess.combined).toContain('未匹配当前密钥');
      expect(rotSuccess.combined).not.toContain('公钥已核验匹配');
    },
    30_000,
  );

  it.skipIf(!isWin)(
    'N08: exact [Empty] filtering keeps device IDs containing E/m/p/t/y, and missing -DeviceTarget stops without enumerating other devices',
    () => {
      const root = makeTempDir('ao-agc-n08-');
      const udidLog = path.join(root, 'hdc-calls.log');
      const fakeHdc = path.join(root, 'fake-hdc.cmd');
      const fakeUdidA = 'A'.repeat(64);
      const fakeUdidB = 'B'.repeat(64);

      fs.writeFileSync(
        fakeHdc,
        `@echo off\r\n` +
          `echo CALL: %*>>"${udidLog}"\r\n` +
          `if "%1"=="-v" (echo Ver: 3.1.0 & exit /b 0)\r\n` +
          `if "%1"=="list" (\r\n` +
          `  echo [Empty]\r\n` +
          `  echo DEV2026EMPTY99\r\n` +
          `  echo OTHER_DEV_02\r\n` +
          `  exit /b 0\r\n` +
          `)\r\n` +
          `if "%2"=="DEV2026EMPTY99" (\r\n` +
          `  if "%4"=="bm" (echo ${fakeUdidA} & exit /b 0)\r\n` +
          `  if "%4"=="param" (echo Mate70-Test & exit /b 0)\r\n` +
          `)\r\n` +
          `if "%2"=="OTHER_DEV_02" (\r\n` +
          `  if "%4"=="bm" (echo ${fakeUdidB} & exit /b 0)\r\n` +
          `  if "%4"=="param" (echo Pura80-Test & exit /b 0)\r\n` +
          `)\r\n` +
          `exit /b 0\r\n`,
      );

      // 1. Device ID containing letters E/m/p/t/y (`DEV2026EMPTY99`) MUST NOT be filtered out!
      const resFound = runPsScript([
        '-DryRun',
        '-SignDir',
        root,
        '-HdcPath',
        fakeHdc,
        '-DeviceTarget',
        'DEV2026EMPTY99',
      ]);
      expect(resFound.status, resFound.combined).toBe(0);
      expect(resFound.combined).toContain('DEV2026EMPTY99');
      expect(resFound.combined).toContain(fakeUdidA);
      expect(resFound.combined).not.toContain(fakeUdidB);

      // 2. Explicit -DeviceTarget NOT in list -> MUST stop immediately and NEVER query or print other devices' UDIDs!
      fs.writeFileSync(udidLog, '');
      const resMissing = runPsScript([
        '-DryRun',
        '-SignDir',
        root,
        '-HdcPath',
        fakeHdc,
        '-DeviceTarget',
        'NON_EXISTENT_TARGET',
      ]);
      expect(resMissing.status, resMissing.combined).toBe(0);
      expect(resMissing.combined).toContain('未枚举其他设备 UDID');
      expect(resMissing.combined).not.toContain(fakeUdidA);
      expect(resMissing.combined).not.toContain(fakeUdidB);
      const callsAfterMissing = fs.readFileSync(udidLog, 'utf8');
      expect(callsAfterMissing).not.toContain('bm get --udid');
    },
    20_000,
  );

  it.skipIf(!isWin || !realKeytool)(
    'N10: case-sensitive password confirmation (-cne) rejects Abcd1234 vs abcd1234',
    () => {
      const root = makeTempDir('ao-agc-n10-');
      const fakeEmptyHdc = path.join(root, 'fake-hdc.cmd');
      fs.writeFileSync(
        fakeEmptyHdc,
        '@echo off\r\nif "%1"=="-v" (echo Ver: 3.1.0 & exit /b 0)\r\nif "%1"=="list" (echo [Empty] & exit /b 0)\r\nexit /b 0\r\n',
      );
      const cmd =
        `$p1 = ConvertTo-SecureString 'Abcd1234!' -AsPlainText -Force; ` +
        `$p2 = ConvertTo-SecureString 'abcd1234!' -AsPlainText -Force; ` +
        `& '${SCRIPT_PATH.replace(/'/g, "''")}' -SignDir '${root.replace(/'/g, "''")}' ` +
        `-KeytoolPath '${realKeytool!.replace(/'/g, "''")}' ` +
        `-HdcPath '${fakeEmptyHdc.replace(/'/g, "''")}' ` +
        `-StorePassword $p1 -ConfirmStorePassword $p2`;

      const res = runPsScript([], { scriptCommand: cmd });
      expect(res.status).not.toBe(0);
      expect(res.combined).toContain('区分大小写');
      expect(fs.existsSync(path.join(root, 'ao-harmony-agc-debug.p12'))).toBe(false);
    },
    20_000,
  );

  it.skipIf(!isWin || !realKeytool)(
    'N12: reports real Unverified status when git is unavailable, and hard-refuses writing/overwriting tracked or unignored keys inside a Git repo',
    () => {
      const root = makeTempDir('ao-agc-n12-');
      const fakeEmptyHdc = path.join(root, 'fake-hdc.cmd');
      fs.writeFileSync(
        fakeEmptyHdc,
        '@echo off\r\nif "%1"=="-v" (echo Ver: 3.1.0 & exit /b 0)\r\nif "%1"=="list" (echo [Empty] & exit /b 0)\r\nexit /b 0\r\n',
      );

      // 1. Git unavailable (PATH without git): DryRun inside repo MUST report [未验证], NEVER 已确认!
      const noGitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${process.env.SystemRoot || 'C:\\Windows'}\\System32;${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0`,
        Path: `${process.env.SystemRoot || 'C:\\Windows'}\\System32;${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0`,
      };
      const noGitDry = runPsScript(
        ['-DryRun', '-KeytoolPath', realKeytool!, '-HdcPath', fakeEmptyHdc],
        { env: noGitEnv },
      );
      expect(noGitDry.status, noGitDry.combined).toBe(0);
      expect(noGitDry.combined).toContain('[未验证]');
      expect(noGitDry.combined).not.toContain('Git 忽略检查: 已确认');

      // 2. Standalone temporary Git repository tests for Unignored & Tracked hard refusal
      const tempRepo = path.join(root, 'repo');
      fs.mkdirSync(tempRepo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: tempRepo, windowsHide: true });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: tempRepo,
        windowsHide: true,
      });
      execFileSync('git', ['config', 'user.name', 'Test'], {
        cwd: tempRepo,
        windowsHide: true,
      });

      const envPass = { ...process.env, AO_SIGN_STOREPASS: 'PassWord123!' };

      // 2a. Unignored path inside Git repo -> HARD REFUSED!
      const unignoredDir = path.join(tempRepo, 'unignored');
      const resUnignored = runPsScript(
        [
          '-SignDir',
          unignoredDir,
          '-FilePrefix',
          'secret',
          '-KeytoolPath',
          realKeytool!,
          '-HdcPath',
          fakeEmptyHdc,
        ],
        { env: envPass },
      );
      expect(resUnignored.status).not.toBe(0);
      expect(resUnignored.combined).toContain('安全守卫硬拒绝');
      expect(fs.existsSync(path.join(unignoredDir, 'secret.p12'))).toBe(false);

      // 2b. Tracked .p12 file inside Git repo (even if .gitignore later adds *.p12!) -> HARD REFUSED even with -Force!
      const trackedDir = path.join(tempRepo, 'tracked');
      fs.mkdirSync(trackedDir, { recursive: true });
      const trackedP12 = path.join(trackedDir, 'committed.p12');
      fs.writeFileSync(trackedP12, 'TRACKED_FILE_MUST_NOT_BE_OVERWRITTEN');
      execFileSync('git', ['add', 'tracked/committed.p12'], { cwd: tempRepo, windowsHide: true });
      execFileSync('git', ['commit', '-q', '-m', 'track p12'], {
        cwd: tempRepo,
        windowsHide: true,
      });
      fs.writeFileSync(path.join(tempRepo, '.gitignore'), '*.p12\n*.csr\n');

      const resTracked = runPsScript(
        [
          '-Force',
          '-SignDir',
          trackedDir,
          '-FilePrefix',
          'committed',
          '-KeytoolPath',
          realKeytool!,
          '-HdcPath',
          fakeEmptyHdc,
        ],
        { env: envPass },
      );
      expect(resTracked.status).not.toBe(0);
      expect(resTracked.combined).toContain('Tracked');
      expect(resTracked.combined).toContain('安全守卫硬拒绝');
      expect(fs.readFileSync(trackedP12, 'utf8')).toBe('TRACKED_FILE_MUST_NOT_BE_OVERWRITTEN');
    },
    30_000,
  );
});

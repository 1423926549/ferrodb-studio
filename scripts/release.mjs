#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

function printUsage() {
  console.log(`
${C.bold}FerroDB Studio 一键发版工具${C.reset}

用法:
  node scripts/release.mjs [patch|minor|major|<version>] [选项]
  npm.cmd run release -- [patch|minor|major|<version>] [选项]

选项:
  -y, --yes          跳过交互确认（使用默认/传入参数直接执行）
  --dry-run          演练模式：仅预览版本号更新与 Git 命令，不修改文件或推送
  --skip-checks      跳过发布前前端构建 (npm.cmd run build) 与 Rust 单测 (cargo test --lib)
  --no-push          仅本地提交与打 Tag，不推送至远端 origin
  -h, --help         显示帮助信息

示例:
  node scripts/release.mjs
  node scripts/release.mjs patch
  node scripts/release.mjs 0.2.0 --yes
  node scripts/release.mjs minor --dry-run --yes --skip-checks
`);
}

function parseArgs(argv) {
  const opts = {
    bumpOrVersion: null,
    yes: false,
    dryRun: false,
    skipChecks: false,
    noPush: false,
    help: false,
  };

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-y' || arg === '--yes') {
      opts.yes = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--skip-checks') {
      opts.skipChecks = true;
    } else if (arg === '--no-push') {
      opts.noPush = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项: ${arg}（使用 --help 查看用法）`);
    } else if (!opts.bumpOrVersion) {
      opts.bumpOrVersion = arg;
    } else {
      throw new Error(`多余的参数: ${arg}`);
    }
  }
  return opts;
}

function runCapture(cmd, args, { allowFail = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    if (allowFail) return { ok: false, status: -1, stdout: '', stderr: res.error.message };
    throw new Error(`执行 ${cmd} 失败: ${res.error.message}`);
  }
  const ok = res.status === 0;
  if (!ok && !allowFail) {
    const errText = (res.stderr || res.stdout || '').trim();
    throw new Error(`命令失败: ${cmd} ${args.join(' ')}\n${errText}`);
  }
  return {
    ok,
    status: res.status ?? -1,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  };
}

function runInherit(cmd, args, { shell = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    shell,
  });
  if (res.error) {
    throw new Error(`执行 ${cmd} 失败: ${res.error.message}`);
  }
  return res.status === 0;
}

function bumpSemver(current, mode) {
  const core = current.split('-')[0];
  const parts = core.split('.').map((n) => Number(n));
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`无法解析当前版本号: ${current}`);
  }
  const [maj, min, pat] = parts;
  if (mode === 'patch') return `${maj}.${min}.${pat + 1}`;
  if (mode === 'minor') return `${maj}.${min + 1}.0`;
  if (mode === 'major') return `${maj + 1}.0.0`;
  throw new Error(`未知递增类型: ${mode}`);
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function formatJsonWithEol(obj, originalText) {
  const eol = detectEol(originalText);
  const trailingNewline = originalText.endsWith('\n');
  let out = JSON.stringify(obj, null, 2);
  if (trailingNewline) out += '\n';
  if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  return out;
}

function readJsonFile(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath);
  const raw = fs.readFileSync(fullPath, 'utf8');
  return { fullPath, raw, data: JSON.parse(raw) };
}

function deriveRepoHttpsUrl() {
  const remote = runCapture('git', ['remote', 'get-url', 'origin'], { allowFail: true });
  if (!remote.ok || !remote.stdout) {
    return 'https://github.com/1423926549/ferrodb-studio';
  }
  const url = remote.stdout.trim();
  const sshMatch = url.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
  if (sshMatch) {
    return `https://${sshMatch[1]}/${sshMatch[2]}`;
  }
  return url.replace(/\.git$/, '');
}

function buildReleaseNotesDraft(version, commits) {
  const lines = [`### FerroDB Studio v${version} 更新日志`, ''];
  if (commits.length === 0) {
    lines.push('- 常规维护与稳定性优化。');
  } else {
    for (const line of commits) {
      const spaceIdx = line.indexOf(' ');
      const msg = spaceIdx > 0 ? line.slice(spaceIdx + 1).trim() : line.trim();
      if (!msg) continue;
      lines.push(`- ${msg}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function prepareVersionUpdates(nextVersion) {
  const updates = [];

  // 1. package.json
  {
    const rel = 'package.json';
    const { fullPath, raw, data } = readJsonFile(rel);
    const oldVer = data.version;
    data.version = nextVersion;
    updates.push({
      rel,
      fullPath,
      oldVer,
      newVer: nextVersion,
      nextContent: formatJsonWithEol(data, raw),
    });
  }

  // 2. package-lock.json
  {
    const rel = 'package-lock.json';
    const fullPath = path.join(ROOT_DIR, rel);
    if (fs.existsSync(fullPath)) {
      const raw = fs.readFileSync(fullPath, 'utf8');
      const data = JSON.parse(raw);
      const oldVer = data.version;
      data.version = nextVersion;
      if (data.packages && data.packages['']) {
        data.packages[''].version = nextVersion;
      }
      updates.push({
        rel,
        fullPath,
        oldVer,
        newVer: nextVersion,
        nextContent: formatJsonWithEol(data, raw),
      });
    }
  }

  // 3. src-tauri/tauri.conf.json
  {
    const rel = 'src-tauri/tauri.conf.json';
    const { fullPath, raw, data } = readJsonFile(rel);
    const oldVer = data.version;
    data.version = nextVersion;
    updates.push({
      rel,
      fullPath,
      oldVer,
      newVer: nextVersion,
      nextContent: formatJsonWithEol(data, raw),
    });
  }

  // 4. src-tauri/Cargo.toml
  {
    const rel = 'src-tauri/Cargo.toml';
    const fullPath = path.join(ROOT_DIR, rel);
    const raw = fs.readFileSync(fullPath, 'utf8');
    const re = /^(\[package\][\s\S]*?^version\s*=\s*")([^"]+)(")/m;
    const match = raw.match(re);
    if (!match) {
      throw new Error(`无法在 ${rel} 的 [package] 区块中定位 version 字段`);
    }
    const oldVer = match[2];
    const nextContent = raw.replace(re, `$1${nextVersion}$3`);
    updates.push({
      rel,
      fullPath,
      oldVer,
      newVer: nextVersion,
      nextContent,
    });
  }

  // 5. src-tauri/Cargo.lock
  {
    const rel = 'src-tauri/Cargo.lock';
    const fullPath = path.join(ROOT_DIR, rel);
    if (fs.existsSync(fullPath)) {
      const raw = fs.readFileSync(fullPath, 'utf8');
      const re = /(\[\[package\]\]\r?\nname\s*=\s*"ferrodb"\r?\nversion\s*=\s*")([^"]+)(")/;
      const match = raw.match(re);
      if (!match) {
        throw new Error(`无法在 ${rel} 中定位 ferrodb 包的 version 字段`);
      }
      const oldVer = match[2];
      const nextContent = raw.replace(re, `$1${nextVersion}$3`);
      updates.push({
        rel,
        fullPath,
        oldVer,
        newVer: nextVersion,
        nextContent,
      });
    }
  }

  return updates;
}

function openUrlInBrowser(url) {
  if (process.platform === 'win32') {
    spawnSync('cmd', ['/c', 'start', '', url], { stdio: 'ignore' });
  } else if (process.platform === 'darwin') {
    spawnSync('open', [url], { stdio: 'ignore' });
  } else {
    spawnSync('xdg-open', [url], { stdio: 'ignore' });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const ask = async (promptText) => {
    const answer = await rl.question(promptText);
    return answer.trim();
  };

  try {
    console.log(`\n${C.cyan}${C.bold}=== FerroDB Studio 一键发版助手 ===${C.reset}`);
    if (opts.dryRun) {
      console.log(`${C.yellow}[演练模式 --dry-run] 不会写入任何文件，也不会执行 commit/tag/push。${C.reset}`);
    }

    // 1. Inspect current repo state
    const pkg = readJsonFile('package.json').data;
    const currentVersion = pkg.version;
    const branchRes = runCapture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = branchRes.stdout;
    const statusRes = runCapture('git', ['status', '-s']);
    const dirtyLines = statusRes.stdout ? statusRes.stdout.split(/\r?\n/) : [];

    const lastTagRes = runCapture('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], {
      allowFail: true,
    });
    const lastTag = lastTagRes.ok ? lastTagRes.stdout : null;
    const logRange = lastTag ? `${lastTag}..HEAD` : 'HEAD';
    const commitsRes = runCapture('git', ['log', logRange, '--oneline', '-n', '20'], {
      allowFail: true,
    });
    const commits = commitsRes.ok && commitsRes.stdout ? commitsRes.stdout.split(/\r?\n/) : [];

    console.log(`\n当前版本: ${C.bold}${currentVersion}${C.reset}`);
    console.log(`当前分支: ${C.bold}${branch}${C.reset}${lastTag ? `  (上次 Tag: ${lastTag})` : ''}`);

    if (branch !== 'main' && !opts.yes) {
      console.log(`${C.yellow}警告: 当前不在 main 分支 (${branch})。${C.reset}`);
      const ans = await ask('确定要在非 main 分支发版吗？(y/N): ');
      if (!/^y(?:es)?$/i.test(ans)) {
        console.log('已取消发版。');
        return;
      }
    }

    if (dirtyLines.length > 0) {
      console.log(`\n${C.yellow}检测到 ${dirtyLines.length} 个未提交变更（发版提交将包含这些改动）:${C.reset}`);
      for (const line of dirtyLines.slice(0, 12)) {
        console.log(`  ${line}`);
      }
      if (dirtyLines.length > 12) {
        console.log(`  ... 其余 ${dirtyLines.length - 12} 项`);
      }
    }

    if (commits.length > 0) {
      console.log(`\n${C.dim}自 ${lastTag ?? '初始提交'} 以来的提交:${C.reset}`);
      for (const c of commits.slice(0, 10)) {
        console.log(`  ${C.dim}${c}${C.reset}`);
      }
      if (commits.length > 10) {
        console.log(`  ${C.dim}... 共 ${commits.length} 条${C.reset}`);
      }
    }

    // 2. Choose target version
    let nextVersion;
    if (opts.bumpOrVersion) {
      if (['patch', 'minor', 'major'].includes(opts.bumpOrVersion)) {
        nextVersion = bumpSemver(currentVersion, opts.bumpOrVersion);
      } else {
        nextVersion = opts.bumpOrVersion.replace(/^v/i, '');
      }
    } else if (opts.yes) {
      nextVersion = bumpSemver(currentVersion, 'patch');
    } else {
      const pVer = bumpSemver(currentVersion, 'patch');
      const mVer = bumpSemver(currentVersion, 'minor');
      const majVer = bumpSemver(currentVersion, 'major');
      console.log('\n请选择目标版本号:');
      console.log(`  [1] Patch 补丁版  -> ${C.green}${pVer}${C.reset} (默认)`);
      console.log(`  [2] Minor 次版本  -> ${C.green}${mVer}${C.reset}`);
      console.log(`  [3] Major 主版本  -> ${C.green}${majVer}${C.reset}`);
      console.log('  [4] 自定义版本号');
      const choice = await ask('请输入选项 [1-4] 或直接输入版本号 (回车选 1): ');
      if (choice === '' || choice === '1') {
        nextVersion = pVer;
      } else if (choice === '2') {
        nextVersion = mVer;
      } else if (choice === '3') {
        nextVersion = majVer;
      } else if (choice === '4') {
        const custom = await ask('请输入版本号 (如 0.2.0): ');
        nextVersion = custom.replace(/^v/i, '');
      } else {
        nextVersion = choice.replace(/^v/i, '');
      }
    }

    if (!SEMVER_RE.test(nextVersion)) {
      throw new Error(`无效的 SemVer 版本号: "${nextVersion}"`);
    }

    const tagName = `v${nextVersion}`;

    // Check tag conflicts locally & remotely
    const localTag = runCapture('git', ['tag', '-l', tagName]);
    if (localTag.stdout === tagName) {
      throw new Error(`本地已存在标签 ${tagName}，请更换版本号或先处理已有标签`);
    }
    const remoteTag = runCapture(
      'git',
      ['ls-remote', '--tags', 'origin', `refs/tags/${tagName}`],
      { allowFail: true },
    );
    if (!remoteTag.ok) {
      console.log(`${C.yellow}提示: 无法连接远端检查 Tag（${remoteTag.stderr || '网络不可用'}），将继续检查本地。${C.reset}`);
    } else if (remoteTag.stdout) {
      throw new Error(`远程仓库 origin 已存在标签 ${tagName}，无法重复发布`);
    }

    console.log(`\n目标版本: ${C.bold}${currentVersion}${C.reset} -> ${C.green}${C.bold}${nextVersion}${C.reset} (Tag: ${tagName})`);

    // 3. Handle RELEASE_NOTES.md
    const notesPath = path.join(ROOT_DIR, 'RELEASE_NOTES.md');
    const existingNotes = fs.existsSync(notesPath)
      ? fs.readFileSync(notesPath, 'utf8').trim()
      : '';

    if (!opts.yes && !opts.dryRun) {
      console.log(`\n${C.dim}--- 当前 RELEASE_NOTES.md 预览 ---${C.reset}`);
      console.log(existingNotes || '(空)');
      console.log(`${C.dim}----------------------------------${C.reset}`);
      console.log('RELEASE_NOTES.md 处理方式:');
      console.log('  [1] 直接使用当前 RELEASE_NOTES.md (默认)');
      console.log('  [2] 打开记事本编辑当前 RELEASE_NOTES.md');
      console.log('  [3] 基于近期提交自动生成草稿并打开记事本确认');
      const noteChoice = await ask('请选择 [1-3] (回车选 1): ');
      if (noteChoice === '2') {
        const editor = process.platform === 'win32' ? 'notepad' : process.env.EDITOR || 'vi';
        runInherit(editor, ['RELEASE_NOTES.md']);
      } else if (noteChoice === '3') {
        const draft = buildReleaseNotesDraft(nextVersion, commits);
        fs.writeFileSync(notesPath, draft, 'utf8');
        const editor = process.platform === 'win32' ? 'notepad' : process.env.EDITOR || 'vi';
        runInherit(editor, ['RELEASE_NOTES.md']);
      }
    }

    // 4. Pre-release build & unit test checks (run before modifying version files)
    if (!opts.skipChecks) {
      console.log(`\n${C.cyan}[1/4] 执行前端编译检查 (npm.cmd run build)...${C.reset}`);
      if (!opts.dryRun) {
        const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        const feOk = runInherit(npmBin, ['run', 'build'], {
          shell: process.platform === 'win32',
        });
        if (!feOk) {
          throw new Error('前端构建失败，已中止发版（版本号未被修改）');
        }
      } else {
        console.log('  (dry-run) 将执行: npm.cmd run build');
      }

      console.log(`\n${C.cyan}[2/4] 执行 Rust 单元测试 (cargo test --lib)...${C.reset}`);
      if (!opts.dryRun) {
        const beOk = runInherit('cargo', [
          'test',
          '--manifest-path',
          'src-tauri/Cargo.toml',
          '--lib',
        ]);
        if (!beOk) {
          throw new Error('Rust 单元测试失败，已中止发版（版本号未被修改）');
        }
      } else {
        console.log('  (dry-run) 将执行: cargo test --manifest-path src-tauri/Cargo.toml --lib');
      }
    } else {
      console.log(`\n${C.yellow}已按 --skip-checks 跳过构建与单测检查。${C.reset}`);
    }

    // 5. Prepare version updates
    const versionUpdates = prepareVersionUpdates(nextVersion);
    console.log(`\n${C.cyan}[3/4] 同步以下文件中的版本号:${C.reset}`);
    for (const u of versionUpdates) {
      console.log(`  - ${u.rel}: ${u.oldVer} -> ${C.green}${u.newVer}${C.reset}`);
    }

    if (!opts.yes) {
      const pushDesc = opts.noPush ? '仅本地提交与打 Tag（不推送）' : `提交、打 Tag (${tagName}) 并推送至 origin/${branch} 触发自动构建发布`;
      const confirmAns = await ask(`\n确认执行「${pushDesc}」？(y/N): `);
      if (!/^y(?:es)?$/i.test(confirmAns)) {
        console.log('已取消发版，未修改任何文件。');
        return;
      }
    }

    if (opts.dryRun) {
      console.log(`\n${C.cyan}[4/4] (dry-run) 将执行的 Git 命令:${C.reset}`);
      console.log('  git add -A');
      console.log(`  git commit -m "chore: release ${tagName}"`);
      console.log(`  git tag -a ${tagName} -m "Release ${tagName}"`);
      if (!opts.noPush) {
        console.log(`  git push origin ${branch}`);
        console.log(`  git push origin ${tagName}`);
      }
      console.log(`\n${C.green}演练完成，未产生任何文件改动或远端操作。${C.reset}`);
      return;
    }

    // Write version files
    for (const u of versionUpdates) {
      fs.writeFileSync(u.fullPath, u.nextContent, 'utf8');
    }

    // 6. Git add, commit, tag, push
    console.log(`\n${C.cyan}[4/4] 提交变更、创建标签并推送...${C.reset}`);
    if (!runInherit('git', ['add', '-A'])) {
      throw new Error('git add 失败');
    }

    const stagedCheck = runCapture('git', ['diff', '--cached', '--quiet'], { allowFail: true });
    if (stagedCheck.status !== 0) {
      if (!runInherit('git', ['commit', '-m', `chore: release ${tagName}`])) {
        throw new Error('git commit 失败');
      }
    } else {
      console.log(`${C.yellow}提示: 无文件改动需要提交，将直接创建标签。${C.reset}`);
    }

    if (!runInherit('git', ['tag', '-a', tagName, '-m', `Release ${tagName}`])) {
      throw new Error(`创建标签 ${tagName} 失败`);
    }

    const repoUrl = deriveRepoHttpsUrl();
    const actionsUrl = `${repoUrl}/actions/workflows/release.yml`;
    const releasesUrl = `${repoUrl}/releases`;

    if (opts.noPush) {
      console.log(`\n${C.green}${C.bold}已完成本地发版提交与打 Tag (${tagName})！${C.reset}`);
      console.log(`如需手动推送触发发布，请执行:\n  git push origin ${branch} && git push origin ${tagName}\n`);
      return;
    }

    const rollbackHint = [
      `如需回滚本地提交与标签，可运行:`,
      `  git tag -d ${tagName}`,
      `  git reset --soft HEAD~1`,
    ].join('\n');

    if (!runInherit('git', ['push', 'origin', branch])) {
      console.error(`\n${C.red}推送分支 ${branch} 失败。${C.reset}\n${rollbackHint}`);
      process.exitCode = 1;
      return;
    }

    if (!runInherit('git', ['push', 'origin', tagName])) {
      console.error(`\n${C.red}推送标签 ${tagName} 失败。${C.reset}\n  git tag -d ${tagName}`);
      process.exitCode = 1;
      return;
    }

    console.log(`\n${C.green}${C.bold}✔ 已成功推送 ${tagName} 至远端并触发 GitHub Actions 自动构建发布！${C.reset}`);
    console.log(`  Actions 构建进度: ${C.cyan}${actionsUrl}${C.reset}`);
    console.log(`  Releases 发布页面: ${C.cyan}${releasesUrl}${C.reset}`);

    // Query gh CLI if available
    const ghCheck = runCapture('gh', ['--version'], { allowFail: true });
    if (ghCheck.ok) {
      await new Promise((r) => setTimeout(r, 3000));
      const runInfo = runCapture(
        'gh',
        ['run', 'list', '--workflow=release.yml', '--limit', '1'],
        { allowFail: true },
      );
      if (runInfo.ok && runInfo.stdout) {
        console.log(`\n最新工作流状态:\n  ${runInfo.stdout}`);
      }
    }

    if (!opts.yes) {
      const openAns = await ask('\n是否在浏览器中打开 GitHub Actions 查看构建进度？(Y/n): ');
      if (openAns === '' || /^y(?:es)?$/i.test(openAns)) {
        openUrlInBrowser(actionsUrl);
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(`\n${C.red}发版中止: ${err instanceof Error ? err.message : String(err)}${C.reset}`);
  process.exitCode = 1;
});

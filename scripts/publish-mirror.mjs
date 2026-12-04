#!/usr/bin/env node
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

function parseArgs(argv) {
  const opts = {
    dir: '',
    host: process.env.DEPLOY_HOST || '',
    port: process.env.DEPLOY_PORT || '22',
    user: process.env.DEPLOY_USER || 'root',
    deployDir: process.env.DEPLOY_DIR || '/usr/local/projects/ferrodb-releases',
    mirrorBaseUrl: process.env.MIRROR_BASE_URL || 'http://8.136.147.17/ferrodb',
    keyPath: process.env.DEPLOY_SSH_KEY_PATH || '',
    keepVersions: Number(process.env.KEEP_VERSIONS || '5'),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') {
      opts.dir = argv[++i] || '';
    } else if (arg === '--host') {
      opts.host = argv[++i] || '';
    } else if (arg === '--port') {
      opts.port = argv[++i] || '22';
    } else if (arg === '--user') {
      opts.user = argv[++i] || 'root';
    } else if (arg === '--deploy-dir') {
      opts.deployDir = argv[++i] || opts.deployDir;
    } else if (arg === '--mirror-url') {
      opts.mirrorBaseUrl = argv[++i] || opts.mirrorBaseUrl;
    } else if (arg === '--key') {
      opts.keyPath = argv[++i] || '';
    } else if (arg === '--keep') {
      opts.keepVersions = Number(argv[++i] || '5');
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!opts.dir) throw new Error('Missing required --dir <stageDir>');
  if (!opts.host) throw new Error('Missing DEPLOY_HOST / --host');
  if (!opts.mirrorBaseUrl) throw new Error('Missing MIRROR_BASE_URL / --mirror-url');
  return opts;
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderInlineMarkdownHtml(text) {
  let escaped = escapeHtml(text);
  escaped = escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  escaped = escaped.replace(/`([^`]+)`/g, '<code>$1</code>');
  return escaped;
}

function renderReleaseNotesHtml(notes) {
  const lines = String(notes || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      closeList();
      continue;
    }
    const heading = line.match(/^#{1,3}\s+(.+)$/);
    if (heading) {
      closeList();
      out.push(`<h3>${renderInlineMarkdownHtml(heading[1])}</h3>`);
      continue;
    }
    const bullet = line.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      out.push(`<li>${renderInlineMarkdownHtml(bullet[1])}</li>`);
      continue;
    }
    closeList();
    out.push(`<p>${renderInlineMarkdownHtml(line)}</p>`);
  }
  closeList();
  return out.join('\n');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function runCmd(cmd, args) {
  const res = spawnSync(cmd, args, { stdio: 'inherit' });
  if (res.error) throw new Error(`Failed running ${cmd}: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${cmd} exited with code ${res.status}`);
}

function buildDownloadPageHtml({
  version,
  pubDate,
  notes,
  installers,
  githubTagUrl,
}) {
  const dateDisplay = pubDate ? pubDate.replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : '';
  const cardsHtml = installers
    .map(
      (item, idx) => `
      <a class="dl-card ${idx === 0 ? 'primary' : ''}" href="${escapeHtml(item.url)}">
        <div class="dl-main">
          <div class="dl-title">
            <span>${escapeHtml(item.label)}</span>
            ${idx === 0 ? '<span class="badge">推荐</span>' : ''}
          </div>
          <div class="dl-meta">${escapeHtml(item.filename)} · ${escapeHtml(item.sizeText)}</div>
          <div class="dl-sha" title="SHA-256 校验值">SHA-256: ${escapeHtml(item.sha256)}</div>
        </div>
        <span class="dl-action">立即下载</span>
      </a>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>FerroDB Studio v${escapeHtml(version)} — 官方国内高速下载</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f4f7fb;
      --card: #ffffff;
      --text: #0f172a;
      --muted: #64748b;
      --border: #e2e8f0;
      --accent: #0284c7;
      --accent-soft: rgba(2, 132, 199, 0.1);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1120;
        --card: #111827;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --border: #1e293b;
        --accent: #38bdf8;
        --accent-soft: rgba(56, 189, 248, 0.14);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
      padding: 32px 16px 56px;
    }
    .wrap {
      max-width: 780px;
      margin: 0 auto;
    }
    .hero {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 28px;
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
    }
    .brand {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 10px;
    }
    h1 {
      margin: 0;
      font-size: 24px;
      font-weight: 800;
      letter-spacing: -0.02em;
    }
    .ver-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 999px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 13px;
      font-weight: 700;
      background: var(--accent-soft);
      color: var(--accent);
    }
    .sub {
      color: var(--muted);
      font-size: 14px;
      margin: 0 0 22px;
    }
    .downloads {
      display: grid;
      gap: 12px;
    }
    .dl-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 16px 18px;
      border-radius: 14px;
      border: 1px solid var(--border);
      text-decoration: none;
      color: inherit;
      background: transparent;
      transition: border-color 0.15s ease, transform 0.15s ease;
    }
    .dl-card:hover {
      border-color: var(--accent);
      transform: translateY(-1px);
    }
    .dl-card.primary {
      border-color: var(--accent);
      background: var(--accent-soft);
    }
    .dl-main { min-width: 0; flex: 1; }
    .dl-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 700;
      font-size: 15px;
    }
    .badge {
      font-size: 11px;
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--accent);
      color: #fff;
      font-weight: 600;
    }
    .dl-meta {
      font-size: 12px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      margin-top: 3px;
    }
    .dl-sha {
      font-size: 11px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      margin-top: 2px;
      word-break: break-all;
    }
    .dl-action {
      flex-shrink: 0;
      padding: 8px 14px;
      border-radius: 10px;
      font-size: 13px;
      font-weight: 600;
      background: var(--accent);
      color: #fff;
    }
    .notes {
      margin-top: 24px;
      padding-top: 20px;
      border-top: 1px solid var(--border);
      font-size: 14px;
    }
    .notes h3 {
      margin: 0 0 10px;
      font-size: 15px;
    }
    .notes ul {
      margin: 8px 0 12px;
      padding-left: 20px;
    }
    .notes li { margin: 6px 0; color: var(--muted); }
    .notes strong { color: var(--text); }
    .notes code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      padding: 1px 5px;
      border-radius: 5px;
      background: var(--accent-soft);
      color: var(--accent);
    }
    .footer {
      margin-top: 18px;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      font-size: 12px;
      color: var(--muted);
    }
    .footer a { color: var(--accent); text-decoration: none; }
    .footer a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <div class="brand">
        <h1>FerroDB Studio</h1>
        <span class="ver-pill">v${escapeHtml(version)}</span>
      </div>
      <p class="sub">
        轻量级多引擎数据库客户端（MySQL / PostgreSQL / SQLite / SQL Server / Oracle / Redis / MongoDB） · 国内直连高速下载${dateDisplay ? ` · 发布于 ${escapeHtml(dateDisplay)}` : ''}
      </p>

      <div class="downloads">
        ${cardsHtml}
      </div>

      <div class="notes">
        ${renderReleaseNotesHtml(notes)}
      </div>

      <div class="footer">
        <span>应用内已支持自动检查更新（优先走当前国内镜像，GitHub 作为备用源）</span>
        <span>
          <a href="./latest.json">latest.json</a> ·
          <a href="${escapeHtml(githubTagUrl)}" target="_blank" rel="noreferrer">GitHub Release 页面</a>
        </span>
      </div>
    </div>
  </div>
</body>
</html>
`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const stageDir = path.resolve(opts.dir);
  const latestPath = path.join(stageDir, 'latest.json');
  if (!fs.existsSync(latestPath)) {
    throw new Error(`latest.json not found in ${stageDir}`);
  }

  const manifest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const version = String(manifest.version || '').replace(/^v/, '');
  if (!version) throw new Error('Invalid version in latest.json');

  const baseUrl = opts.mirrorBaseUrl.replace(/\/+$/, '');
  const versionUrlPrefix = `${baseUrl}/releases/v${version}`;

  const allFiles = fs
    .readdirSync(stageDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name !== 'latest.json' && d.name !== 'index.html')
    .map((d) => d.name);

  if (manifest.platforms && typeof manifest.platforms === 'object') {
    for (const [platKey, platVal] of Object.entries(manifest.platforms)) {
      if (!platVal || typeof platVal !== 'object' || !platVal.url) continue;
      let fileName = '';
      try {
        fileName = path.posix.basename(new URL(platVal.url).pathname);
      } catch {
        fileName = path.posix.basename(String(platVal.url));
      }
      if (!fileName || !allFiles.includes(fileName)) {
        const fallback = allFiles.find((f) =>
          platKey.includes('nsis') ? f.endsWith('.exe') : f.endsWith('.msi'),
        );
        if (fallback) fileName = fallback;
      }
      if (fileName) {
        platVal.url = `${versionUrlPrefix}/${encodeURIComponent(fileName).replace(/%2E/g, '.')}`;
      }
    }
  }

  const exeFile = allFiles.find((f) => f.endsWith('.exe'));
  const msiFile = allFiles.find((f) => f.endsWith('.msi'));
  const installers = [];
  if (exeFile) {
    const full = path.join(stageDir, exeFile);
    const stat = fs.statSync(full);
    installers.push({
      label: 'Windows 安装包 (.exe / NSIS)',
      filename: exeFile,
      url: `./releases/v${version}/${encodeURIComponent(exeFile).replace(/%2E/g, '.')}`,
      sizeText: formatBytes(stat.size),
      sha256: sha256File(full),
    });
  }
  if (msiFile) {
    const full = path.join(stageDir, msiFile);
    const stat = fs.statSync(full);
    installers.push({
      label: 'Windows 安装包 (.msi)',
      filename: msiFile,
      url: `./releases/v${version}/${encodeURIComponent(msiFile).replace(/%2E/g, '.')}`,
      sizeText: formatBytes(stat.size),
      sha256: sha256File(full),
    });
  }

  const outDir = path.join(stageDir, 'mirror_out');
  fs.mkdirSync(outDir, { recursive: true });

  const outManifestPath = path.join(outDir, 'latest.json');
  fs.writeFileSync(outManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const outHtmlPath = path.join(outDir, 'index.html');
  fs.writeFileSync(
    outHtmlPath,
    buildDownloadPageHtml({
      version,
      pubDate: manifest.pub_date || '',
      notes: manifest.notes || '',
      installers,
      githubTagUrl: `https://github.com/1423926549/ferrodb-studio/releases/tag/v${version}`,
    }),
    'utf8',
  );

  const remoteTarget = `${opts.user}@${opts.host}`;
  const sshBaseArgs = [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-p',
    String(opts.port),
  ];
  const scpBaseArgs = [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-P',
    String(opts.port),
  ];
  if (opts.keyPath) {
    sshBaseArgs.push('-i', opts.keyPath);
    scpBaseArgs.push('-i', opts.keyPath);
  }

  const remoteVersionDir = `${opts.deployDir}/releases/v${version}`;
  console.log(`==> Preparing remote directory ${remoteVersionDir} on ${opts.host}`);
  runCmd('ssh', [...sshBaseArgs, remoteTarget, `mkdir -p "${remoteVersionDir}"`]);

  const assetPaths = allFiles.map((f) => path.join(stageDir, f));
  if (assetPaths.length > 0) {
    console.log(`==> Uploading ${assetPaths.length} release assets...`);
    runCmd('scp', [...scpBaseArgs, ...assetPaths, `${remoteTarget}:${remoteVersionDir}/`]);
  }

  console.log('==> Uploading latest.json & index.html atomically...');
  runCmd('scp', [
    ...scpBaseArgs,
    outManifestPath,
    `${remoteTarget}:${opts.deployDir}/latest.json.tmp`,
  ]);
  runCmd('scp', [
    ...scpBaseArgs,
    outHtmlPath,
    `${remoteTarget}:${opts.deployDir}/index.html.tmp`,
  ]);

  const keep = Number.isFinite(opts.keepVersions) && opts.keepVersions > 0 ? opts.keepVersions : 5;
  const finalizeCmd = [
    `chmod 644 "${remoteVersionDir}"/*`,
    `mv -f "${opts.deployDir}/latest.json.tmp" "${opts.deployDir}/latest.json"`,
    `mv -f "${opts.deployDir}/index.html.tmp" "${opts.deployDir}/index.html"`,
    `chmod 644 "${opts.deployDir}/latest.json" "${opts.deployDir}/index.html"`,
    `cd "${opts.deployDir}/releases" && ls -1dt v* 2>/dev/null | tail -n +${keep + 1} | xargs -r rm -rf`,
  ].join(' && ');
  runCmd('ssh', [...sshBaseArgs, remoteTarget, finalizeCmd]);

  console.log(`==> Mirror published successfully: ${baseUrl}/ (v${version})`);
}

main();

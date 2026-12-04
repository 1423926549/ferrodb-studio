import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import {
  Bug,
  Check,
  Copy,
  ExternalLink,
  HelpCircle,
  Lightbulb,
  MessageSquarePlus,
  X,
} from 'lucide-react';
import { api } from '../api/tauri';
import type { DbDriver } from '../types/ferro';
import { copyTextToClipboard } from '../utils/clipboard';

const GITHUB_ISSUES_NEW_URL = 'https://github.com/1423926549/ferrodb-studio/issues/new';
const GITHUB_ISSUES_LIST_URL = 'https://github.com/1423926549/ferrodb-studio/issues';
const MAX_ISSUE_URL_LEN = 6000;

type FeedbackCategory = 'bug' | 'feature' | 'question';

interface FeedbackModalProps {
  open: boolean;
  activeDriver?: DbDriver | null;
  onClose: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const CATEGORY_OPTIONS: {
  id: FeedbackCategory;
  label: string;
  githubLabel: string;
  titlePrefix: string;
  sectionHeading: string;
  titlePlaceholder: string;
  descPlaceholder: string;
  icon: React.ComponentType<{ size?: number }>;
}[] = [
  {
    id: 'bug',
    label: '问题反馈 (Bug)',
    githubLabel: 'bug',
    titlePrefix: '[Bug] ',
    sectionHeading: '### 问题描述',
    titlePlaceholder: '简要概括遇到的问题，例如：导出超过 10 万行 CSV 时提示内存错误',
    descPlaceholder: '请描述具体异常现象、预期结果以及报错信息（如有）...',
    icon: Bug,
  },
  {
    id: 'feature',
    label: '功能建议',
    githubLabel: 'enhancement',
    titlePrefix: '[建议] ',
    sectionHeading: '### 功能需求',
    titlePlaceholder: '简要概括希望新增或改进的功能，例如：支持批量导出选中的多张表',
    descPlaceholder: '请描述期望的功能场景、交互方式或解决的痛点...',
    icon: Lightbulb,
  },
  {
    id: 'question',
    label: '使用咨询',
    githubLabel: 'question',
    titlePrefix: '[反馈] ',
    sectionHeading: '### 反馈内容',
    titlePlaceholder: '简要描述使用中遇到的问题或想了解的功能',
    descPlaceholder: '请填写你的问题、使用环境或配置疑问（请勿包含敏感凭据）...',
    icon: HelpCircle,
  },
];

function detectPlatformLabel(): string {
  if (typeof navigator === 'undefined') return 'Unknown';
  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  if (/Win/i.test(platform) || /Windows/i.test(ua)) return 'Windows';
  if (/Mac/i.test(platform) || /Macintosh/i.test(ua)) return 'macOS';
  if (/Linux/i.test(platform) || /Linux/i.test(ua)) return 'Linux';
  return platform || 'Desktop';
}

async function openUrlInSystemBrowser(url: string): Promise<void> {
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    await api.openExternalUrl(url);
    return;
  }
  const win = window.open(url, '_blank', 'noopener,noreferrer');
  if (!win) {
    throw new Error('浏览器拦截了新窗口，请手动复制链接打开');
  }
}

export const FeedbackModal: React.FC<FeedbackModalProps> = ({
  open,
  activeDriver,
  onClose,
  onNotify,
}) => {
  const [category, setCategory] = useState<FeedbackCategory>('bug');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [steps, setSteps] = useState('');
  const [includeEnv, setIncludeEnv] = useState(true);
  const [appVersion, setAppVersion] = useState('0.1.13');
  const [opening, setOpening] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const platformLabel = useMemo(() => detectPlatformLabel(), []);
  const categoryMeta = useMemo(
    () => CATEGORY_OPTIONS.find((item) => item.id === category) ?? CATEGORY_OPTIONS[0],
    [category],
  );

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setFailedUrl(null);
    setCopiedContent(false);
    setCopiedUrl(false);

    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      getVersion()
        .then((ver) => setAppVersion(ver))
        .catch(() => {});
    }

    const raf = window.requestAnimationFrame(() => {
      titleInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const buildIssueTitle = useCallback(() => {
    const trimmed = title.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('[') || trimmed.startsWith('【')) {
      return trimmed;
    }
    return `${categoryMeta.titlePrefix}${trimmed}`;
  }, [categoryMeta.titlePrefix, title]);

  const buildIssueMarkdown = useCallback(() => {
    const blocks: string[] = [
      categoryMeta.sectionHeading,
      description.trim(),
    ];

    if (category === 'bug' && steps.trim()) {
      blocks.push(`### 复现步骤\n${steps.trim()}`);
    }

    if (includeEnv) {
      const envLines = [
        `- 应用版本：v${appVersion}`,
        `- 操作系统：${platformLabel}`,
        ...(activeDriver ? [`- 当前驱动：${activeDriver.toUpperCase()}`] : []),
      ];
      blocks.push(`### 环境信息\n${envLines.join('\n')}`);
    }

    return blocks.join('\n\n');
  }, [
    activeDriver,
    appVersion,
    category,
    categoryMeta.sectionHeading,
    description,
    includeEnv,
    platformLabel,
    steps,
  ]);

  const buildIssueUrl = useCallback(
    async (issueTitle: string, body: string, label: string) => {
      const makeUrl = (bodyText: string) => {
        const u = new URL(GITHUB_ISSUES_NEW_URL);
        u.searchParams.set('title', issueTitle);
        u.searchParams.set('body', bodyText);
        u.searchParams.set('labels', label);
        return u.toString();
      };

      const fullUrl = makeUrl(body);
      if (fullUrl.length <= MAX_ISSUE_URL_LEN) {
        return { url: fullUrl, truncated: false };
      }

      await copyTextToClipboard(`# ${issueTitle}\n\n${body}`);
      const truncatedBody = `${body.slice(0, 1200)}\n\n（内容较长，完整内容已复制到剪贴板，请直接 Ctrl+V 粘贴）`;
      return { url: makeUrl(truncatedBody), truncated: true };
    },
    [],
  );

  const canSubmit = Boolean(title.trim() && description.trim() && !opening);

  const handleCopyContent = useCallback(async () => {
    const issueTitle = buildIssueTitle() || `${categoryMeta.titlePrefix}未填写标题`;
    const body = buildIssueMarkdown() || `${categoryMeta.sectionHeading}\n（未填写描述）`;
    const copied = await copyTextToClipboard(`# ${issueTitle}\n\n${body}`);
    if (copied) {
      setCopiedContent(true);
      window.setTimeout(() => setCopiedContent(false), 2000);
      onNotify('反馈内容已复制为 Markdown 格式');
    } else {
      onNotify('复制失败，请手动选中复制', true);
    }
  }, [buildIssueMarkdown, buildIssueTitle, categoryMeta, onNotify]);

  const handleOpenIssuesList = useCallback(async () => {
    try {
      await openUrlInSystemBrowser(GITHUB_ISSUES_LIST_URL);
    } catch (err) {
      onNotify(`打开已有反馈页面失败: ${String(err)}`, true);
    }
  }, [onNotify]);

  const handleSubmit = useCallback(async () => {
    if (!title.trim() || !description.trim() || opening) return;
    setOpening(true);
    setErrorMsg(null);
    setFailedUrl(null);

    const issueTitle = buildIssueTitle();
    const body = buildIssueMarkdown();
    let builtUrl = GITHUB_ISSUES_NEW_URL;

    try {
      const { url, truncated } = await buildIssueUrl(
        issueTitle,
        body,
        categoryMeta.githubLabel,
      );
      builtUrl = url;
      await openUrlInSystemBrowser(url);
      onNotify(
        truncated
          ? '内容较长，已复制完整内容到剪贴板并打开 GitHub Issue 页面'
          : '已在浏览器中打开 GitHub Issue 页面，确认后提交即可',
      );
      setTitle('');
      setDescription('');
      setSteps('');
      setErrorMsg(null);
      setFailedUrl(null);
      onClose();
    } catch (err) {
      setErrorMsg(String(err));
      setFailedUrl(builtUrl);
    } finally {
      setOpening(false);
    }
  }, [
    buildIssueMarkdown,
    buildIssueTitle,
    buildIssueUrl,
    categoryMeta.githubLabel,
    description,
    onClose,
    onNotify,
    opening,
    title,
  ]);

  const handleCopyFailedUrl = useCallback(async () => {
    const target = failedUrl ?? GITHUB_ISSUES_NEW_URL;
    const copied = await copyTextToClipboard(target);
    if (copied) {
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 2000);
      onNotify('已复制反馈提交链接到剪贴板');
    } else {
      onNotify('复制链接失败', true);
    }
  }, [failedUrl, onNotify]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !opening) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing) {
        if (title.trim() && description.trim() && !opening) {
          e.preventDefault();
          e.stopPropagation();
          void handleSubmit();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [description, handleSubmit, onClose, open, opening, title]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(5, 8, 16, 0.62)', backdropFilter: 'blur(6px)' }}
    >
      <div
        className="island-card w-full max-w-xl overflow-hidden"
        style={{ background: 'var(--surface-elevated)' }}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <div className="flex items-center gap-2 font-bold text-sm">
            <MessageSquarePlus size={17} style={{ color: 'var(--accent)' }} />
            <span>意见反馈</span>
          </div>
          <button
            type="button"
            disabled={opening}
            onClick={onClose}
            className="btn-ferro disabled:opacity-40"
            aria-label="关闭意见反馈"
          >
            <X size={14} />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          <div className="space-y-1.5">
            <div className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
              反馈类型
            </div>
            <div className="grid grid-cols-3 gap-2">
              {CATEGORY_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const active = category === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setCategory(opt.id)}
                    className="btn-ferro justify-center py-2 text-xs font-semibold"
                    style={
                      active
                        ? {
                            borderColor: 'var(--accent)',
                            color: 'var(--accent)',
                            background: 'var(--accent-soft)',
                          }
                        : undefined
                    }
                  >
                    <Icon size={14} />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <label className="block space-y-1.5">
            <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
              标题 <span style={{ color: 'var(--danger)' }}>*</span>
            </span>
            <input
              ref={titleInputRef}
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={categoryMeta.titlePlaceholder}
              className="input-ferro w-full"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
              详细描述 <span style={{ color: 'var(--danger)' }}>*</span>
            </span>
            <textarea
              rows={5}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={categoryMeta.descPlaceholder}
              className="input-ferro w-full resize-y leading-relaxed"
            />
          </label>

          {category === 'bug' && (
            <label className="block space-y-1.5">
              <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                复现步骤（可选）
              </span>
              <textarea
                rows={3}
                value={steps}
                onChange={(e) => setSteps(e.target.value)}
                placeholder={'1. 打开某连接并选中数据表\n2. 点击...\n3. 出现...'}
                className="input-ferro w-full resize-y leading-relaxed"
              />
            </label>
          )}

          <div
            className="p-3 rounded-xl border space-y-2"
            style={{ background: 'var(--surface-bg)', borderColor: 'var(--border-color)' }}
          >
            <label className="flex items-center gap-2 cursor-pointer select-none font-semibold">
              <input
                type="checkbox"
                checked={includeEnv}
                onChange={(e) => setIncludeEnv(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>附带基础运行环境信息</span>
            </label>
            {includeEnv && (
              <div className="flex flex-wrap items-center gap-2 pl-5 font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                <span className="px-1.5 py-0.5 rounded" style={{ background: 'var(--surface-hover)' }}>
                  版本 v{appVersion}
                </span>
                <span className="px-1.5 py-0.5 rounded" style={{ background: 'var(--surface-hover)' }}>
                  系统 {platformLabel}
                </span>
                {activeDriver && (
                  <span className="px-1.5 py-0.5 rounded" style={{ background: 'var(--surface-hover)' }}>
                    驱动 {activeDriver.toUpperCase()}
                  </span>
                )}
              </div>
            )}
            <div className="pl-5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
              仅附带版本号、系统及当前数据库驱动类型，不包含连接地址、账号或密码。
            </div>
          </div>

          {errorMsg && (
            <div
              className="space-y-2 px-3.5 py-3 rounded-xl border"
              style={{
                background: 'var(--danger-soft)',
                borderColor: 'var(--danger)',
                color: 'var(--danger)',
              }}
            >
              <div className="font-semibold">无法打开系统浏览器</div>
              <div className="font-mono text-[11px] break-all opacity-90">{errorMsg}</div>
              <div className="flex items-center gap-2 pt-0.5">
                <button
                  type="button"
                  onClick={() => void handleCopyFailedUrl()}
                  className="btn-ferro text-xs"
                >
                  {copiedUrl ? (
                    <Check size={13} style={{ color: 'var(--success)' }} />
                  ) : (
                    <Copy size={13} />
                  )}
                  <span>{copiedUrl ? '已复制链接' : '复制提交链接'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyContent()}
                  className="btn-ferro text-xs"
                >
                  <Copy size={13} />
                  <span>复制 Markdown 内容</span>
                </button>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyContent()}
                className="btn-ferro"
                title="复制完整 Markdown 反馈内容"
              >
                {copiedContent ? (
                  <Check size={13} style={{ color: 'var(--success)' }} />
                ) : (
                  <Copy size={13} />
                )}
                <span>{copiedContent ? '已复制内容' : '复制内容'}</span>
              </button>

              <button
                type="button"
                onClick={() => void handleOpenIssuesList()}
                className="btn-ferro"
                title={GITHUB_ISSUES_LIST_URL}
              >
                <ExternalLink size={13} />
                <span>已有反馈</span>
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={opening}
                onClick={onClose}
                className="btn-ferro disabled:opacity-40"
              >
                取消
              </button>

              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                className="btn-ferro btn-ferro-accent disabled:opacity-40 disabled:cursor-not-allowed"
                title="Ctrl+Enter 提交"
              >
                <ExternalLink size={13} />
                <span>{opening ? '正在打开...' : '前往 GitHub 提交'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

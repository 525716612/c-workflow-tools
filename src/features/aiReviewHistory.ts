import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { gitCommonDir } from '../aiReview/gitRun';
import { artifactPaths } from '../aiReview/report';
import { resolveReviewRepo } from './aiReviewWorking';
import { log } from '../outputChannel';

export const AI_REVIEW_HISTORY_COMMAND = 'c-workflow-tools.aiReviewHistory';

/**
 * AI 审查历史记录：列出历次审查的报告快照（<git-dir>/ai-review/reports/，
 * 保留最近 20 份），QuickPick 选择后打开 Markdown 报告。
 *
 * 解决的问题：连续提交时结果弹窗一个个弹出，关闭后没有任何入口能找回
 * 之前的审查报告——快照文件一直在磁盘上，缺的只是列表入口。
 *
 * 元数据来源：每次写快照时同步追加 reports/index.jsonl（状态/问题数/提交主题）；
 * 旧版本留下的快照没有索引条目，从文件名解析时间+提交哈希兜底展示。
 */

/** 一条审查历史（对应 reports/ 下的一份快照） */
interface HistoryEntry {
    file: string;
    time: string;
    head: string;
    label: string;
    status: string;
    scope: string;
    summary: string;
    detail: string;
    counts: Record<string, number>;
}

/** 快照文件名：report-2026-12-17_14-03-22-123-a1b2c3d4.md */
const SNAPSHOT_RE = /^report-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-(\d{3})-([0-9a-zA-Z]+)\.md$/;

/** 审查范围的中文说明（与结果弹窗口径一致） */
const SCOPE_TEXT: Record<string, string> = {
    staged: '提交前暂存区',
    working: '未提交改动',
    commit: '本地提交',
    merge: '合并',
    rebase: '变基',
    sync: '同步带入',
};

/** 文件名里的时间戳 → 可读时间，如 2026-12-17 14:03:22 */
function prettyTime(stamp: string): string {
    const m = SNAPSHOT_RE.exec(stamp);
    if (!m) {
        return stamp;
    }
    return `${m[1]} ${m[2]}:${m[3]}:${m[4]}`;
}

/** 从索引行读取一条元数据（坏行忽略） */
function fromIndexLine(line: string): HistoryEntry | undefined {
    try {
        const o = JSON.parse(line) as Partial<HistoryEntry>;
        if (!o || typeof o.file !== 'string' || !SNAPSHOT_RE.test(o.file)) {
            return undefined;
        }
        return {
            file: o.file,
            time: prettyTime(o.file),
            head: String(o.head ?? o.file.replace(/^report-.*-([0-9a-zA-Z]+)\.md$/, '$1')),
            label: String(o.label ?? ''),
            status: String(o.status ?? ''),
            scope: String(o.scope ?? ''),
            summary: String(o.summary ?? ''),
            detail: String(o.detail ?? ''),
            counts: (o.counts && typeof o.counts === 'object') ? o.counts as Record<string, number> : {},
        };
    } catch {
        return undefined;
    }
}

/** 旧版本快照没有索引：从文件名解析时间+提交哈希，再从内容首行猜是否审查过 */
function fromSnapshotFile(dir: string, name: string): HistoryEntry {
    const base: HistoryEntry = {
        file: name,
        time: prettyTime(name),
        head: SNAPSHOT_RE.exec(name)?.[6] ?? '',
        label: '',
        status: '',
        scope: '',
        summary: '',
        detail: '',
        counts: {},
    };
    try {
        const head = fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 256);
        base.status = head.includes('未审查') ? 'skipped' : 'reviewed';
    } catch {
        // 读不了就只展示文件名里的时间与哈希
    }
    return base;
}

/** 读取全部历史（新在前；以实际存在的快照文件为准，索引只补充元数据） */
async function loadHistory(repo: string): Promise<{ dir: string; entries: HistoryEntry[] }> {
    const stateDir = path.join(await gitCommonDir(repo), 'ai-review');
    const files = artifactPaths(stateDir);
    const indexed = new Map<string, HistoryEntry>();
    try {
        const raw = fs.readFileSync(path.join(files.reportsDir, 'index.jsonl'), 'utf8');
        for (const line of raw.split(/\r?\n/)) {
            const entry = fromIndexLine(line);
            if (entry) {
                indexed.set(entry.file, entry);
            }
        }
    } catch {
        // 没有索引（旧版本快照）不阻塞，走文件名兜底
    }
    let names: string[] = [];
    try {
        names = fs.readdirSync(files.reportsDir).filter((n) => SNAPSHOT_RE.test(n)).sort().reverse();
    } catch {
        // 目录不存在：还没有任何审查记录
    }
    const entries = names.map((name) => indexed.get(name) ?? fromSnapshotFile(files.reportsDir, name));
    return { dir: files.reportsDir, entries };
}

/** 状态 → 图标 + 文案 */
function statusView(entry: HistoryEntry): { icon: string; text: string } {
    const total = Object.values(entry.counts ?? {}).reduce((s, n) => s + (Number(n) || 0), 0);
    switch (entry.status) {
        case 'reviewed':
            return total > 0
                ? { icon: 'error', text: `发现 ${total} 个问题` }
                : { icon: 'check', text: '未发现问题' };
        case 'clean':
            return { icon: 'check', text: '未发现问题' };
        case 'skipped':
            return { icon: 'circle-slash', text: '未审查' };
        case 'timeout':
            return { icon: 'clock', text: '调用超时，本次改动未被审查' };
        case 'error':
            return { icon: 'debug-disconnect', text: '调用失败，本次改动未被审查' };
        default:
            return { icon: 'file', text: '未知状态' };
    }
}

/** 打开报告快照（Markdown 预览，失败退回普通文本） */
async function openSnapshot(file: string): Promise<void> {
    const uri = vscode.Uri.file(file);
    try {
        await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch {
        await vscode.window.showTextDocument(uri, { preview: true });
    }
}

/** 命令入口：列出当前仓库的审查历史，选择后打开对应报告 */
export async function showAiReviewHistory(): Promise<void> {
    const repo = resolveReviewRepo();
    if (!repo) {
        vscode.window.showWarningMessage('没有找到 git 仓库（请打开仓库内文件后重试）');
        return;
    }
    const { dir, entries } = await loadHistory(repo);
    if (entries.length === 0) {
        vscode.window.showInformationMessage('还没有审查记录（提交或手动审查后会生成报告）');
        return;
    }
    const picks = entries.map((entry) => {
        const { icon, text } = statusView(entry);
        const counts = Object.entries(entry.counts ?? {}).map(([k, v]) => `${k}:${v}`).join(' ');
        const bits = [
            SCOPE_TEXT[entry.scope] ?? entry.scope,
            text + (counts && entry.status === 'reviewed' ? `（${counts}）` : ''),
            entry.summary,
            entry.detail,
        ].filter(Boolean);
        return {
            label: `${entry.time}　${entry.head}`,
            description: entry.label,
            detail: bits.join(' · '),
            iconPath: new vscode.ThemeIcon(icon),
            file: path.join(dir, entry.file),
        };
    });
    const pick = await vscode.window.showQuickPick(picks, {
        title: `AI 审查历史记录 · ${path.basename(repo)}（最多保留 20 份）`,
        placeHolder: '选择一条审查记录打开报告',
    });
    if (!pick) {
        return;
    }
    if (!fs.existsSync(pick.file)) {
        vscode.window.showWarningMessage('报告文件已被清理（快照最多保留 20 份，更早的会被删除）');
        return;
    }
    log(`AI 审查历史：打开报告 ${path.basename(pick.file)}`);
    await openSnapshot(pick.file);
}

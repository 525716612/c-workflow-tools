import * as fs from 'fs';
import * as path from 'path';
import { SEVERITY_ORDER, STATUS_TEXT } from './types';
import type { DiffEntry, Finding, ReviewResult, ReviewStatus, ReviewStatusRecord, Severity } from './types';

/**
 * 结果处理：解析模型输出 → 规范化 → 渲染报告 → 落盘状态/历史。
 * 落盘产物与旧版保持一致，IDE 弹窗仍读 last-status.json。
 */

/** 从模型输出里抽取 JSON（容忍 markdown 代码块与前后废话） */
export function extractJson(text: string): Record<string, unknown> | undefined {
    const candidates: string[] = [];
    for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
        candidates.push(match[1].trim());
    }
    candidates.push(text.trim());
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
        candidates.push(text.slice(start, end + 1));
    }
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object' && ('findings' in parsed || 'summary' in parsed)) {
                return parsed;
            }
        } catch {
            // 继续试下一个候选
        }
    }
    return undefined;
}

function toSeverity(value: unknown): Severity {
    const text = String(value ?? 'low').toLowerCase();
    return text === 'high' || text === 'medium' ? text : 'low';
}

function pick(item: Record<string, unknown>, keys: string[]): string {
    for (const key of keys) {
        const value = item[key];
        if (typeof value === 'string' && value.trim()) {
            return value.trim();
        }
    }
    return '';
}

/** 规范化模型输出（容忍字段别名、非法严重级别） */
export function normalize(parsed: Record<string, unknown>): ReviewResult {
    const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
    const findings: Finding[] = [];
    for (const item of rawFindings) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const record = item as Record<string, unknown>;
        findings.push({
            severity: toSeverity(record.severity),
            file: String(record.file ?? '?'),
            line: String(record.line ?? ''),
            title: pick(record, ['title', 'issue']),
            detail: pick(record, ['detail', 'description']),
            suggestion: pick(record, ['suggestion', 'fix']),
        });
    }
    findings.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]
        || a.file.localeCompare(b.file));
    return {
        summary: String(parsed.summary ?? '').trim(),
        risk: String(parsed.risk ?? '').trim().toLowerCase(),
        findings,
    };
}

/** 统计各级别数量 */
export function countBySeverity(findings: Finding[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const finding of findings) {
        counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
    }
    return counts;
}

export interface ReportMeta {
    repo: string;
    scope: string;
    /** 本次审查对应的 HEAD（短 sha），写进报告以区分"这是哪一次的审查" */
    head: string;
    files: number;
    added: number;
    deleted: number;
    backend: string;
    elapsed: number;
    notes: string[];
}

/** 终端风格纯文本报告 */
export function renderText(result: ReviewResult, meta: ReportMeta, rawText = ''): string {
    const lines: string[] = [];
    lines.push('='.repeat(72));
    lines.push(' AI Code Review');
    lines.push(` repo: ${meta.repo}  |  scope: ${meta.scope}`);
    lines.push(` files: ${meta.files}  |  +${meta.added} -${meta.deleted}  |  `
        + `backend: ${meta.backend}  |  ${meta.elapsed.toFixed(1)}s`);
    lines.push('='.repeat(72));
    if (rawText && result.findings.length === 0 && !result.summary) {
        lines.push('模型未返回可解析的 JSON，原始输出如下：');
        lines.push(rawText.trim() || '(空)');
        return lines.join('\n');
    }
    if (result.summary) {
        lines.push(`Summary: ${result.summary}`);
    }
    if (result.risk) {
        lines.push(`Risk: ${result.risk}`);
    }
    const counts = countBySeverity(result.findings);
    const countText = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ');
    lines.push(`Findings: ${countText || 'none'}`);
    for (const finding of result.findings) {
        lines.push('');
        lines.push(`[${finding.severity.toUpperCase()}] ${finding.file}${finding.line ? `:${finding.line}` : ''}`
            + (finding.title ? `  ${finding.title}` : ''));
        if (finding.detail) {
            lines.push(`   问题: ${finding.detail}`);
        }
        if (finding.suggestion) {
            lines.push(`   建议: ${finding.suggestion}`);
        }
    }
    return lines.join('\n');
}

/** Markdown 报告（写入 last-report.md，供 IDE 预览） */
export function renderMarkdown(result: ReviewResult, meta: ReportMeta, rawText = ''): string {
    const lines: string[] = [];
    lines.push('# AI 代码审查报告');
    lines.push('');
    lines.push(`- 仓库：\`${meta.repo}\``);
    lines.push(`- 范围：${meta.scope}`);
    lines.push(`- 提交：\`${meta.head || '未知'}\``);
    lines.push(`- 文件：${meta.files} 个，+${meta.added} -${meta.deleted} 行`);
    lines.push(`- 后端：${meta.backend}，耗时 ${meta.elapsed.toFixed(1)}s`);
    lines.push(`- 时间：${new Date().toLocaleString()}`);
    lines.push('');
    if (meta.notes.length > 0) {
        lines.push('## 收集说明');
        lines.push('');
        for (const note of meta.notes) {
            lines.push(`- ${note}`);
        }
        lines.push('');
    }
    if (result.summary) {
        lines.push('## 结论');
        lines.push('');
        lines.push(result.summary);
        lines.push('');
    }
    const counts = countBySeverity(result.findings);
    const countText = Object.entries(counts).map(([k, v]) => `${k}:${v}`).join('，');
    lines.push('## 问题');
    lines.push('');
    if (result.findings.length === 0) {
        lines.push(rawText ? '模型未返回可解析的 JSON，原始输出见文末。' : '未发现问题。');
        lines.push('');
    }
    if (countText) {
        lines.push(`分级统计：${countText}`);
        lines.push('');
    }
    for (const finding of result.findings) {
        lines.push(`### [${finding.severity.toUpperCase()}] ${finding.file}`
            + `${finding.line ? `:${finding.line}` : ''} — ${finding.title || '(无标题)'}`);
        lines.push('');
        if (finding.detail) {
            lines.push(`**问题**：${finding.detail}`);
            lines.push('');
        }
        if (finding.suggestion) {
            lines.push(`**建议**：${finding.suggestion}`);
            lines.push('');
        }
    }
    if (rawText) {
        lines.push('## 模型原始输出');
        lines.push('');
        lines.push('```');
        lines.push(rawText.trim());
        lines.push('```');
    }
    return lines.join('\n');
}

/**
 * 「未审查」报告：跳过 / 超时 / 失败 / 后端不可用时也要写一份。
 *
 * 原因：last-report.md 是覆盖写的，不写的话它会一直停在上一份（成功的）旧报告上，
 * 用户点「打开报告」看到的就是很久以前的内容，也无法知道这次到底审了哪些文件。
 */
export function renderUnreviewedReport(
    meta: ReportMeta,
    reason: string,
    entries: DiffEntry[] = [],
    skipped: string[] = []
): string {
    const lines: string[] = [];
    lines.push('# AI 代码审查报告（未审查）');
    lines.push('');
    lines.push(`- 仓库：\`${meta.repo}\``);
    lines.push(`- 范围：${meta.scope}`);
    lines.push(`- 提交：\`${meta.head || '未知'}\``);
    lines.push(`- 文件：${meta.files} 个，+${meta.added} -${meta.deleted} 行`);
    lines.push(`- 后端：${meta.backend}，耗时 ${meta.elapsed.toFixed(1)}s`);
    lines.push(`- 时间：${new Date().toLocaleString()}`);
    lines.push('');
    lines.push(`> 本次改动**没有被审查**（${reason}）。下面的内容只是收集到的改动范围，不代表审查结论。`);
    lines.push('');
    if (entries.length > 0) {
        lines.push('## 本次待审查的文件');
        lines.push('');
        for (const entry of entries) {
            const from = entry.commit ? `（提交 ${entry.commit.slice(0, 8)}）` : '';
            lines.push(`- \`${entry.path}\` +${entry.added} -${entry.deleted}${from}`);
        }
        lines.push('');
    }
    if (meta.notes.length > 0) {
        lines.push('## 收集说明');
        lines.push('');
        for (const note of meta.notes) {
            lines.push(`- ${note}`);
        }
        lines.push('');
    }
    if (skipped.length > 0) {
        lines.push(`## 跳过的文件（${skipped.length} 个，非源码/二进制）`);
        lines.push('');
        for (const name of skipped.slice(0, 50)) {
            lines.push(`- \`${name}\``);
        }
        if (skipped.length > 50) {
            lines.push(`- …… 其余 ${skipped.length - 50} 个略`);
        }
        lines.push('');
    }
    return lines.join('\n');
}

/** 多提交审查中的一节（同步/合并场景：每个提交（或合并解冲突的一组文件）一次独立 AI 调用） */
export interface CommitReviewSection {
    /** 提交 sha（合并解冲突节为空） */
    sha: string;
    /** 展示标签：短 sha + 标题，或「合并解冲突 …」 */
    label: string;
    status: ReviewStatus;
    /** 未审查/未完成的原因或补充说明 */
    detail: string;
    files: number;
    added: number;
    deleted: number;
    elapsed: number;
    result: ReviewResult;
    /** 模型原始输出（未解析出 JSON 时写入报告） */
    rawText: string;
    notes: string[];
    /** 收集到的待审文件（未完成审查时列出范围） */
    entries: DiffEntry[];
}

/** 某一节的状态说明（总览与分节标题共用） */
function sectionStatusText(section: CommitReviewSection): string {
    switch (section.status) {
        case 'reviewed': {
            const counts = countBySeverity(section.result.findings);
            const text = Object.entries(counts).map(([k, v]) => `${k}:${v}`).join('，');
            return `发现 ${section.result.findings.length} 个问题（${text}）`;
        }
        case 'clean':
            return '未发现问题';
        case 'skipped':
            return `未审查（${section.detail || '无需审查'}）`;
        case 'timeout':
            return '未完成审查（AI 调用超时）';
        default:
            return '未完成审查（AI 调用失败）';
    }
}

/** 分节里的问题清单（Markdown） */
function sectionFindingsMarkdown(section: CommitReviewSection): string[] {
    const lines: string[] = [];
    const result = section.result;
    if (result.summary) {
        lines.push(`**结论**：${result.summary}`);
        lines.push('');
    }
    if (result.risk) {
        lines.push(`**风险**：${result.risk}`);
        lines.push('');
    }
    const counts = countBySeverity(result.findings);
    const countText = Object.entries(counts).map(([k, v]) => `${k}:${v}`).join('，');
    if (result.findings.length === 0 && !section.rawText) {
        lines.push('未发现问题。');
        lines.push('');
    }
    if (countText) {
        lines.push(`分级统计：${countText}`);
        lines.push('');
    }
    for (const finding of result.findings) {
        lines.push(`### [${finding.severity.toUpperCase()}] ${finding.file}`
            + `${finding.line ? `:${finding.line}` : ''} — ${finding.title || '(无标题)'}`);
        lines.push('');
        if (finding.detail) {
            lines.push(`**问题**：${finding.detail}`);
            lines.push('');
        }
        if (finding.suggestion) {
            lines.push(`**建议**：${finding.suggestion}`);
            lines.push('');
        }
    }
    if (section.rawText) {
        lines.push('**模型未返回可解析的 JSON，原始输出如下**：');
        lines.push('');
        lines.push('```');
        lines.push(section.rawText.trim());
        lines.push('```');
        lines.push('');
    }
    return lines;
}

/** 多提交汇总的 Markdown 报告（每节来自一次独立的 AI 调用） */
export function renderCommitsMarkdown(sections: CommitReviewSection[], meta: ReportMeta): string {
    const isSync = meta.scope === 'sync';
    const noun = isSync ? '个提交' : '项';
    const unit = isSync ? '提交' : '项';
    const lines: string[] = [];
    lines.push(`# AI 代码审查报告（${isSync ? '同步带入' : '合并'}：按${unit}分别审查，共 ${sections.length} ${noun}）`);
    lines.push('');
    lines.push(`- 仓库：\`${meta.repo}\``);
    lines.push(`- 范围：${meta.scope}（共 ${sections.length} ${noun}，逐${unit}分别调用 AI 审查）`);
    lines.push(`- 提交：\`${meta.head || '未知'}\``);
    lines.push(`- 文件：${meta.files} 个，+${meta.added} -${meta.deleted} 行`);
    lines.push(`- 后端：${meta.backend}，总耗时 ${meta.elapsed.toFixed(1)}s`);
    lines.push(`- 时间：${new Date().toLocaleString()}`);
    lines.push('');
    if (meta.notes.length > 0) {
        lines.push('## 收集说明');
        lines.push('');
        for (const note of meta.notes) {
            lines.push(`- ${note}`);
        }
        lines.push('');
    }
    lines.push('## 审查总览');
    lines.push('');
    for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        lines.push(`${i + 1}. \`${s.label}\` — ${sectionStatusText(s)}`);
    }
    lines.push('');
    for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        lines.push(`## ${i + 1}. \`${s.label}\``);
        lines.push('');
        lines.push(`- 状态：${sectionStatusText(s)}`);
        lines.push(`- 文件：${s.files} 个，+${s.added} -${s.deleted} 行`);
        lines.push(`- 耗时：${s.elapsed.toFixed(1)}s`);
        lines.push('');
        if (s.notes.length > 0) {
            lines.push('收集说明：');
            lines.push('');
            for (const note of s.notes) {
                lines.push(`- ${note}`);
            }
            lines.push('');
        }
        if (s.detail) {
            lines.push(`> ${s.detail}`);
            lines.push('');
        }
        if (s.status === 'reviewed' || s.status === 'clean') {
            lines.push(...sectionFindingsMarkdown(s));
        } else if (s.entries.length > 0) {
            lines.push('本次待审查的文件（未被审查）：');
            lines.push('');
            for (const entry of s.entries) {
                lines.push(`- \`${entry.path}\` +${entry.added} -${entry.deleted}`);
            }
            lines.push('');
        }
    }
    return lines.join('\n');
}

/** 多提交汇总的终端风格纯文本报告 */
export function renderCommitsText(sections: CommitReviewSection[], meta: ReportMeta): string {
    const lines: string[] = [];
    lines.push('='.repeat(72));
    lines.push(' AI Code Review（按提交分别审查后汇总）');
    lines.push(` repo: ${meta.repo}  |  scope: ${meta.scope}  |  sections: ${sections.length}`);
    lines.push(` files: ${meta.files}  |  +${meta.added} -${meta.deleted}  |  `
        + `backend: ${meta.backend}  |  ${meta.elapsed.toFixed(1)}s`);
    lines.push('='.repeat(72));
    for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        lines.push('');
        lines.push(`--- [${i + 1}/${sections.length}] ${s.label} | ${sectionStatusText(s)} ---`);
        if (s.detail) {
            lines.push(`   说明: ${s.detail}`);
        }
        if (s.status === 'reviewed' || s.status === 'clean') {
            if (s.result.summary) {
                lines.push(`Summary: ${s.result.summary}`);
            }
            if (s.result.risk) {
                lines.push(`Risk: ${s.result.risk}`);
            }
            const counts = countBySeverity(s.result.findings);
            const countText = Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ');
            lines.push(`Findings: ${countText || 'none'}`);
            for (const finding of s.result.findings) {
                lines.push(`[${finding.severity.toUpperCase()}] ${finding.file}`
                    + `${finding.line ? `:${finding.line}` : ''}`
                    + (finding.title ? `  ${finding.title}` : ''));
                if (finding.detail) {
                    lines.push(`   问题: ${finding.detail}`);
                }
                if (finding.suggestion) {
                    lines.push(`   建议: ${finding.suggestion}`);
                }
            }
            if (s.rawText) {
                lines.push('模型未返回可解析的 JSON，原始输出如下：');
                lines.push(s.rawText.trim() || '(空)');
            }
        } else if (s.entries.length > 0) {
            lines.push('本次待审查的文件（未被审查）：');
            for (const entry of s.entries) {
                lines.push(`  - ${entry.path} +${entry.added} -${entry.deleted}`);
            }
        }
    }
    return lines.join('\n');
}

export interface ArtifactPaths {
    stateDir: string;
    statusFile: string;
    reportFile: string;
    historyFile: string;
    /** 每次审查的报告快照目录（文件名含时间+提交，指向"那一次"的报告） */
    reportsDir: string;
}

/** 组装产物路径（<git-dir>/ai-review/） */
export function artifactPaths(stateDir: string): ArtifactPaths {
    return {
        stateDir,
        statusFile: path.join(stateDir, 'last-status.json'),
        reportFile: path.join(stateDir, 'last-report.md'),
        historyFile: path.join(stateDir, 'history.log'),
        reportsDir: path.join(stateDir, 'reports'),
    };
}

// ---------------------------------------------------------------------------
// 已审查提交记录（避免合并/同步时把审过的提交再审一遍）
// ---------------------------------------------------------------------------

/** 已审提交记录最多保留的条数（超出丢最旧的，避免文件无限增长） */
const MAX_REVIEWED_COMMITS = 2000;

/** 已审提交记录文件路径 */
export function reviewedCommitsFile(stateDir: string): string {
    return path.join(stateDir, 'reviewed-commits.log');
}

/**
 * 已审查提交记录：sha → 内容签名。
 * 内容签名用于识别「变基/复制后 sha 变了、但内容没变」的提交（如分支 rebase 后再合并回 main）。
 * 旧版记录只有 sha 没有签名，读入时 sigs 里没有对应项。
 */
export interface ReviewedStore {
    /** 已记录的提交 sha */
    shas: Set<string>;
    /** sha → 内容签名（没有签名的旧记录不在 Map 里） */
    sigs: Map<string, string>;
    /** 内容签名集合（查重用，随 sigs 同步维护） */
    sigSet: Set<string>;
    /** 本次查重已尝试补算签名的旧记录（避免重复计算/超出总量上限） */
    legacyTried: Set<string>;
}

/** 读取已审提交记录（兼容旧版只有 sha 的行） */
export function readReviewedStore(stateDir: string): ReviewedStore {
    const store: ReviewedStore = {
        shas: new Set(), sigs: new Map(), sigSet: new Set(), legacyTried: new Set(),
    };
    try {
        const raw = fs.readFileSync(reviewedCommitsFile(stateDir), 'utf8');
        for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) {
                continue;
            }
            const tab = trimmed.indexOf('\t');
            const sha = tab > 0 ? trimmed.slice(0, tab).trim() : trimmed;
            const sig = tab > 0 ? trimmed.slice(tab + 1).trim() : '';
            if (!sha) {
                continue;
            }
            store.shas.add(sha);
            if (sig) {
                store.sigs.set(sha, sig);
                store.sigSet.add(sig);
            }
        }
    } catch {
        // 文件不存在：视为空记录
    }
    return store;
}

/** 读取本插件已审查过的提交 sha */
export function readReviewedCommits(stateDir: string): Set<string> {
    return readReviewedStore(stateDir).shas;
}

/**
 * 记录本次已审查的提交（追加 + 去重 + 保留最近若干条）。
 * 每条可带内容签名（contentSignature 的哈希），后续合并/同步时按内容识别变基后的同一提交。
 * 写失败不影响审查结论，只是下次可能重复审一次。
 */
export function markReviewedCommits(stateDir: string, records: Array<{ sha: string; sig?: string }>): void {
    const valid = records.filter((r) => Boolean(r && r.sha));
    if (valid.length === 0) {
        return;
    }
    try {
        fs.mkdirSync(stateDir, { recursive: true });
        const store = readReviewedStore(stateDir);
        const order = [...store.shas]; // 保持原有顺序（旧→新），新条目追加在尾部
        for (const { sha, sig } of valid) {
            if (!store.shas.has(sha)) {
                store.shas.add(sha);
                order.push(sha);
            }
            if (sig) {
                store.sigs.set(sha, sig);
            }
        }
        const kept = order.length > MAX_REVIEWED_COMMITS
            ? order.slice(order.length - MAX_REVIEWED_COMMITS)
            : order;
        const lines = kept.map((sha) => (store.sigs.has(sha) ? `${sha}\t${store.sigs.get(sha)}` : sha));
        fs.writeFileSync(reviewedCommitsFile(stateDir), lines.join('\n') + '\n', 'utf8');
    } catch {
        // 记录不了就下次重新审，不影响本次结论
    }
}

// ---------------------------------------------------------------------------
// 报告快照（每次审查一份独立文件）
// ---------------------------------------------------------------------------

/** 报告快照最多保留的份数（超出删最旧的，避免目录无限增长） */
const MAX_REPORT_SNAPSHOTS = 20;

/** 快照文件名时间戳（本地时间、可排序、文件名安全），如 2026-10-09_16-36-18-123 */
function snapshotStamp(d = new Date()): string {
    const p = (n: number, w = 2): string => String(n).padStart(w, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
        + `_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/** 快照文件名里的提交标识（短 sha；无提交历史时用占位符） */
function snapshotHeadTag(head: string): string {
    const tag = (head || '').replace(/[^0-9a-zA-Z-]/g, '').slice(0, 8);
    return tag || 'nohead';
}

/** 只保留最近 MAX_REPORT_SNAPSHOTS 份快照（文件名内嵌时间，按名排序即按时间排序） */
function pruneReportSnapshots(dir: string): void {
    let names: string[];
    try {
        names = fs.readdirSync(dir).filter((n) => /^report-.*\.md$/.test(n)).sort();
    } catch {
        return;
    }
    for (let i = 0; i < names.length - MAX_REPORT_SNAPSHOTS; i++) {
        try {
            fs.unlinkSync(path.join(dir, names[i]));
        } catch {
            // 删不掉就算了，不影响本次结果
        }
    }
}

/**
 * 解析「打开报告」实际要打开的文件。
 *
 * 首选本次审查的快照；缺失（写失败等）时回退到「最新报告」last-report.md。
 * 快照固定在 <stateDir>/reports/ 下，last-report.md 固定在 <stateDir> 根。
 */
export function resolveOpenableReportPath(reportPath: string): string {
    if (reportPath && fs.existsSync(reportPath)) {
        return reportPath;
    }
    const dir = reportPath ? path.dirname(reportPath) : '';
    const stateDir = path.basename(dir) === 'reports' ? path.dirname(dir) : dir;
    const latest = stateDir ? path.join(stateDir, 'last-report.md') : '';
    return latest && fs.existsSync(latest) ? latest : '';
}

/** 写 last-status.json / 报告 / history.log（任何一步失败都不影响审查结论） */
export function writeArtifacts(stateDir: string, record: ReviewStatusRecord, report: string): string {
    const files = artifactPaths(stateDir);
    let reportPath = '';
    try {
        fs.mkdirSync(stateDir, { recursive: true });
    } catch {
        return '';
    }
    try {
        fs.writeFileSync(files.statusFile, JSON.stringify(record, null, 2), 'utf8');
    } catch {
        // 状态写不了也要继续
    }
    if (report) {
        // 每次审查写一份独立快照（文件名含时间+提交），「打开报告」指向它。
        // 不能只靠覆盖写 last-report.md：VS Code 的 markdown 预览对"已打开却被
        // 覆盖的同一文件"不会刷新（microsoft/vscode#265277），预览复用同一个 URI
        // 会一直停在第一次的内容上 —— 表现为"打开的报告总是过期的"。
        try {
            fs.mkdirSync(files.reportsDir, { recursive: true });
            const snapshot = path.join(
                files.reportsDir,
                `report-${snapshotStamp()}-${snapshotHeadTag(record.head)}.md`
            );
            fs.writeFileSync(snapshot, report, 'utf8');
            reportPath = snapshot;
            // 逐条登记快照元数据（历史列表用）：快照文件名里只有时间+提交哈希，
            // 状态/问题数/提交主题都在 record 上，不记下来列表就只能显示文件名
            try {
                fs.appendFileSync(
                    path.join(files.reportsDir, 'index.jsonl'),
                    JSON.stringify({
                        file: path.basename(snapshot),
                        head: record.head,
                        label: record.label ?? '',
                        status: record.status,
                        scope: record.scope,
                        repo: record.repo,
                        files: record.files,
                        added: record.added,
                        deleted: record.deleted,
                        counts: record.counts ?? {},
                        summary: (record.summary ?? '').slice(0, 160),
                        detail: (record.detail ?? '').slice(0, 160),
                    }) + '\n',
                    'utf8'
                );
            } catch {
                // 索引写不了不影响报告本身，列表端会从文件名兜底解析
            }
            pruneReportSnapshots(files.reportsDir);
            // 快照被裁剪后同步压缩索引：被删快照的条目不再保留（索引只增会无限膨胀）
            try {
                const indexPath = path.join(files.reportsDir, 'index.jsonl');
                const raw = fs.readFileSync(indexPath, 'utf8');
                const alive = new Set(
                    fs.readdirSync(files.reportsDir).filter((n) => /^report-.*\.md$/.test(n))
                );
                const kept = raw.split(/\r?\n/).filter((line) => {
                    if (!line.trim()) {
                        return false;
                    }
                    try {
                        const file = (JSON.parse(line) as { file?: string }).file;
                        return file ? alive.has(file) : false;
                    } catch {
                        return false; // 坏行直接丢
                    }
                });
                if (kept.length > 0) {
                    fs.writeFileSync(indexPath, kept.join('\n') + '\n', 'utf8');
                } else {
                    fs.unlinkSync(indexPath); // 全部过期：连文件一起删，下次重新追加
                }
            } catch {
                // 索引维护失败不影响报告本身（列表读取端按实际存在的文件兑底）
            }
        } catch {
            // 快照写不了不影响其余产物
        }
        try {
            fs.writeFileSync(files.reportFile, report, 'utf8');
            if (!reportPath) {
                reportPath = files.reportFile; // 快照写失败时至少能打开最新那份
            }
        } catch {
            // 报告写不了不影响弹窗
        }
    }
    try {
        const counts = Object.entries(record.counts).map(([k, v]) => `${k}=${v}`).join(' ');
        const line = `${record.time} status=${record.status} scope=${record.scope}`
            + ` files=${record.files} +${record.added} -${record.deleted}`
            + (counts ? ` ${counts}` : '')
            + (record.detail ? ` 说明=${record.detail}` : '')
            + ` head=${record.head}`;
        fs.appendFileSync(files.historyFile, line + '\n', 'utf8');
    } catch {
        // 历史写不了不影响
    }
    return reportPath;
}

/** 组装状态记录 */
export function buildRecord(params: {
    repo: string;
    scope: ReviewStatusRecord['scope'];
    head: string;
    status: ReviewStatusRecord['status'];
    detail?: string;
    meta: ReportMeta;
    counts?: Record<string, number>;
    risk?: string;
    summary?: string;
    degraded?: string;
    label?: string;
}): ReviewStatusRecord {
    const { meta } = params;
    return {
        time: new Date().toLocaleString(),
        status: params.status,
        status_text: STATUS_TEXT[params.status],
        detail: params.detail ?? '',
        head: params.head,
        repo: params.repo,
        scope: params.scope,
        label: params.label ?? '',
        files: meta.files,
        added: meta.added,
        deleted: meta.deleted,
        backend: meta.backend,
        elapsed: Number(meta.elapsed.toFixed(2)),
        risk: params.risk ?? '',
        counts: params.counts ?? {},
        degraded: params.degraded ?? '',
        summary: params.summary ?? '',
    };
}

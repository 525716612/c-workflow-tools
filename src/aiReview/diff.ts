import * as crypto from 'crypto';
import {
    runGit, runGitQuiet, gitHead, gitParents, commitLabel, subjectMap, subjectOf, rebaseReplayed,
} from './gitRun';
import type { CollectResult, DiffEntry, ReviewConfig } from './types';

/**
 * 待审查内容的收集（各范围统一走 collectDiff）。
 *
 * 范围：
 *   staged  暂存区（普通本地提交）
 *   commit  单个提交自身的改动（普通提交/修订单个提交）
 *   merge   合并提交：人工解冲突的文件 + 本次带入本分支且尚未审过的提交
 *   rebase  变基过程中被人工改写的提交（逐提交比对增删行签名）
 *   sync    合并/拉取带入本分支的提交
 */

/** 值得审查的文件类型 */
const REVIEW_EXTS = new Set([
    '.c', '.h', '.cpp', '.hpp', '.cc', '.hh', '.cxx', '.inc', '.inl',
    '.s', '.asm', '.a51', '.ld', '.sct',
    '.py', '.js', '.ts', '.tsx', '.vue', '.java', '.cs', '.go', '.rs',
    '.sh', '.bat', '.cmd', '.ps1', '.pl', '.rb',
    '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
    '.mk', '.cmake', '.md', '.html', '.css',
]);
const REVIEW_FILENAMES = new Set(['makefile', 'gnumakefile', 'cmakelists.txt', 'kconfig']);
const SKIP_DIR_PARTS = new Set([
    '.git', '.codebuddy', 'node_modules', 'third_party', 'thirdparty', 'vendor',
    'external', 'dist', 'obj', 'out', 'bin', 'build', 'release', 'autobuildrelease',
]);
const SKIP_SUFFIXES = ['.min.js', '.min.css', '.g.cs', '.designer.cs', '.pb.cc', '.pb.h'];

/** 空树对象：用于给根提交（无父）生成 diff */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** 文件是否值得审查（类型白名单 + 目录/后缀黑名单） */
export function isReviewable(name: string): boolean {
    const norm = name.replace(/\\/g, '/');
    const lower = norm.toLowerCase();
    const parts = lower.split('/');
    const base = parts[parts.length - 1] ?? '';
    if (parts.some((part) => SKIP_DIR_PARTS.has(part))) {
        return false;
    }
    if (SKIP_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
        return false;
    }
    if (REVIEW_FILENAMES.has(base)) {
        return true;
    }
    const dot = base.lastIndexOf('.');
    return dot > 0 && REVIEW_EXTS.has(base.slice(dot));
}

function sumInt(values: string[]): number {
    let total = 0;
    for (const value of values) {
        const n = Number.parseInt(value, 10);
        if (!Number.isNaN(n)) {
            total += n;
        }
    }
    return total;
}

/**
 * 改名/复制识别：改名按新路径审、复制按源文件取差异（只传真正变化的部分）。
 * 不加这些选项时，git 把新路径当全新文件、diff 是整文件全文——
 * 复制已有工程配置头只改几行也会被当成几千行新代码送审。
 */
const DIFF_DETECT = ['-M', '-C', '--find-copies-harder'];

/** 剩余预算低于该值时不再塞半截 diff，直接跳过 */
const MIN_BUDGET_SLICE = 2 * 1024;

/** 待审文件（改名/复制带源路径） */
interface ChangedFile {
    /** 目标路径（改名/复制后的新路径） */
    path: string;
    /** 改名/复制时的源路径 */
    oldPath?: string;
}

/** 解析 `git diff --name-status -z`：普通条目 `M\0path\0`，改名/复制 `R100\0old\0new\0` */
function parseNameStatusZ(raw: string): ChangedFile[] {
    const tokens = raw.split('\0');
    const files: ChangedFile[] = [];
    for (let i = 0; i < tokens.length;) {
        const status = tokens[i];
        if (!status) {
            i += 1;
            continue;
        }
        const kind = status[0];
        if (kind === 'R' || kind === 'C') {
            const oldPath = tokens[i + 1];
            const path = tokens[i + 2];
            i += 3;
            if (oldPath && path) {
                files.push({ path, oldPath });
            }
            continue;
        }
        const path = tokens[i + 1];
        i += 2;
        if (path) {
            files.push({ path });
        }
    }
    return files;
}

/** 解析 `git diff --numstat -z` 并按目标路径索引：改名/复制形如 `a\td\t\0旧路径\0新路径\0` */
function parseNumstatZ(raw: string): Map<string, [string, string]> {
    const stats = new Map<string, [string, string]>();
    const tokens = raw.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i] ?? '';
        if (!token.includes('\t')) {
            continue;
        }
        const parts = token.split('\t');
        if (parts.length < 3) {
            continue;
        }
        if (parts[2] === '') {
            const newPath = tokens[i + 2];
            i += 2;
            if (newPath) {
                stats.set(newPath, [parts[0], parts[1]]);
            }
            continue;
        }
        stats.set(parts.slice(2).join('\t'), [parts[0], parts[1]]);
    }
    return stats;
}

/** 一个 diff 块的目标路径（改名/复制块看 copy to/rename to，普通块看 +++ 行） */
function patchBlockTarget(block: string): string | undefined {
    for (const raw of block.split('\n').slice(0, 15)) {
        const line = raw.replace(/\r$/, '');
        const moved = /^(?:copy|rename) to (.+)$/.exec(line);
        if (moved) {
            return moved[1];
        }
        const plus = /^\+\+\+ b\/(.+?)(?:\t.*)?$/.exec(line);
        if (plus) {
            return plus[1];
        }
    }
    return undefined;
}

/**
 * 只保留目标路径对应的 diff 块。
 * 改名/复制时把源路径一起传给 git 当候选，源文件自身若也有改动，输出里会多出源文件的块，
 * 这里过滤掉，避免把源文件的改动重复算进目标文件。
 */
function pickPatchBlock(patch: string, target: string): string {
    if (!patch.startsWith('diff --git ')) {
        return patch;
    }
    const blocks = patch.split(/^(?=diff --git )/m).filter((block) => block !== '');
    if (blocks.length <= 1) {
        return patch;
    }
    return blocks.find((block) => patchBlockTarget(block) === target) ?? patch;
}

/** 按 UTF-8 字节数截断 patch（保留完整行）；一行都放不下返回空串 */
function clipPatchByBytes(patch: string, maxBytes: number): string {
    const kept: string[] = [];
    let used = 0;
    for (const line of patch.split(/\r?\n/)) {
        const size = Buffer.byteLength(line, 'utf8') + 1;
        if (used + size > maxBytes) {
            break;
        }
        kept.push(line);
        used += size;
    }
    return kept.join('\n');
}

/** 进入预算分配阶段的文件 */
interface PreparedFile {
    file: ChangedFile;
    added: string;
    deleted: string;
    patch: string;
    /** 行数超过 maxFileLines 被截断 */
    linesTruncated: boolean;
    /** 超出剩余预算被截断 */
    budgetClipped: boolean;
    /** 截断后的 patch 字节数 */
    size: number;
}

/**
 * 收集一个 diff 范围内值得审查的文件。
 *
 * @param repo    仓库根目录
 * @param diffArgs 传给 git diff 的范围参数（如 ['--cached'] 或 ['<old>', '<new>']）
 * @param pathspec 限定文件子集（可选，如合并场景只审冲突文件）
 * @param cfg     上限配置（文件数 / 体积 / 单文件行数）
 */
export async function collectDiff(
    repo: string,
    diffArgs: string[],
    pathspec: string[] | undefined,
    cfg: ReviewConfig
): Promise<CollectResult> {
    const tail = pathspec && pathspec.length > 0 ? ['--', ...pathspec] : [];
    const statusRaw = await runGit(
        ['diff', ...diffArgs, ...DIFF_DETECT, '--diff-filter=ACMR', '--name-status', '-z', ...tail],
        repo
    );
    const changed = parseNameStatusZ(statusRaw);

    const numstat = await runGitQuiet(
        ['diff', ...diffArgs, ...DIFF_DETECT, '--numstat', '-z', ...tail],
        repo
    );
    const stats = parseNumstatZ(numstat);

    const reviewable: ChangedFile[] = [];
    const skipped: string[] = [];
    for (const file of changed) {
        if (isReviewable(file.path)) {
            reviewable.push(file);
        } else {
            skipped.push(file.path);
        }
    }

    // 改动大的优先选出进入审查的文件（受 maxFiles 限制时保留最相关的）
    const changedLines = (file: ChangedFile): number => {
        const [added, deleted] = stats.get(file.path) ?? ['0', '0'];
        return sumInt([added, deleted]);
    };
    reviewable.sort((a, b) => changedLines(b) - changedLines(a));

    const notes: string[] = [];
    const selected: PreparedFile[] = [];
    for (let i = 0; i < reviewable.length; i += 1) {
        const file = reviewable[i];
        const [added, deleted] = stats.get(file.path) ?? ['0', '0'];
        if (added === '-' || deleted === '-') {
            skipped.push(file.path); // 二进制
            continue;
        }
        if (selected.length >= cfg.maxFiles) {
            let rest = 0;
            for (let j = i; j < reviewable.length; j += 1) {
                const [a, d] = stats.get(reviewable[j].path) ?? ['0', '0'];
                if (a !== '-' && d !== '-') {
                    rest += 1;
                }
            }
            notes.push(`超出单次审查文件上限（${cfg.maxFiles}），跳过 ${rest} 个文件`);
            break;
        }

        // 改名/复制需把源路径一起传作候选，git 才会只输出相对源文件的变化行
        const paths = file.oldPath ? [file.oldPath, file.path] : [file.path];
        let patch = await runGitQuiet(
            ['diff', ...diffArgs, ...DIFF_DETECT, '--unified=5', '--', ...paths],
            repo
        );
        if (file.oldPath) {
            patch = pickPatchBlock(patch, file.path);
        }
        // 二进制标记必须是独立成行（行首），否则改到含该字面量的源码时会被误判为二进制
        if (patch.trim() === '' || /^GIT binary patch$/m.test(patch)) {
            skipped.push(file.path);
            continue;
        }

        let linesTruncated = false;
        const lines = patch.split(/\r?\n/);
        if (lines.length > cfg.maxFileLines) {
            patch = lines.slice(0, cfg.maxFileLines).join('\n');
            linesTruncated = true;
        }
        selected.push({
            file, added, deleted, patch, linesTruncated,
            budgetClipped: false,
            size: Buffer.byteLength(patch, 'utf8'),
        });
    }

    // 预算分配按体积从小到大：小 diff 先完整纳入，避免单个超大的新文件/副本头文件
    // 把预算吃光、导致后面只改几行的文件全被跳过；大文件在剩余预算内按字节截断。
    let budget = cfg.maxDiffKb * 1024;
    const included = new Set<PreparedFile>();
    for (const item of [...selected].sort((a, b) => a.size - b.size)) {
        if (item.size <= budget) {
            budget -= item.size;
            included.add(item);
            continue;
        }
        if (budget < MIN_BUDGET_SLICE) {
            notes.push(`剩余 diff 预算不足（上限 ${cfg.maxDiffKb}KB），跳过 ${item.file.path}`);
            continue;
        }
        const clipped = clipPatchByBytes(item.patch, budget);
        if (!clipped) {
            notes.push(`剩余 diff 预算不足（上限 ${cfg.maxDiffKb}KB），跳过 ${item.file.path}`);
            continue;
        }
        item.patch = clipped;
        item.budgetClipped = true;
        item.size = Buffer.byteLength(clipped, 'utf8');
        budget = Math.max(0, budget - item.size);
        included.add(item);
    }

    const entries: DiffEntry[] = [];
    let totalAdded = 0;
    let totalDeleted = 0;
    for (const item of selected) {
        if (!included.has(item)) {
            continue;
        }
        let patch = item.patch;
        if (item.linesTruncated) {
            patch += `\n[... 该文件 diff 过长已截断，仅显示前 ${cfg.maxFileLines} 行 ...]`;
        }
        if (item.budgetClipped) {
            patch += '\n[... 该文件 diff 超出剩余预算已截断 ...]';
        }
        entries.push({
            path: item.file.path,
            added: sumInt([item.added]),
            deleted: sumInt([item.deleted]),
            patch,
            truncated: item.linesTruncated || item.budgetClipped,
        });
        totalAdded += sumInt([item.added]);
        totalDeleted += sumInt([item.deleted]);
    }

    return { entries, skipped, notes, added: totalAdded, deleted: totalDeleted };
}

/** 暂存区改动（普通提交） */
export function collectStaged(repo: string, cfg: ReviewConfig): Promise<CollectResult> {
    return collectDiff(repo, ['--cached'], undefined, cfg);
}

/**
 * 工作区未提交改动（相对 HEAD，含已暂存与未暂存）——「改完但还没提交」时审查用。
 *
 * `git diff HEAD` 不含**未跟踪的新文件**。这里**不**自动读取它们外发（未跟踪文件常是
 * 刻意不入库的本地密钥/凭据，送到远端模型有泄露风险），只给一条提示；需要审查新文件时
 * 先 `git add`（暂存后即进入本范围）。无提交历史（HEAD 不存在）时退回暂存区。
 */
export async function collectWorking(repo: string, cfg: ReviewConfig): Promise<CollectResult> {
    const head = await gitHead(repo);
    const result = await collectDiff(repo, head ? ['HEAD'] : ['--cached'], undefined, cfg);

    const untracked = (await runGitQuiet(['ls-files', '--others', '--exclude-standard', '-z'], repo))
        .split('\0')
        .filter((n) => n !== '')
        .filter(isReviewable);
    if (untracked.length > 0) {
        // 只报数量、不带文件名：文件名同样会随 notes 进入发给远端模型的 prompt
        result.notes.push(`另有 ${untracked.length} 个可审查的未跟踪新文件未纳入审查（如需审查请先 git add）`);
    }
    return result;
}

/**
 * 单个提交自身的改动（对比它的第一个父提交；根提交对比空树）。
 *
 * 注意不能用 `git diff <旧sha> <新sha>`：变基后父提交变了，会把新基线的改动也带进来。
 */
export async function commitDiffArgs(repo: string, rev: string): Promise<string[]> {
    const parents = await gitParents(repo, rev);
    return parents.length > 0 ? [parents[0], rev] : [EMPTY_TREE, rev];
}

/** patch 的增删行签名：两次提交引入相同代码时签名相同（用于判断变基是否改写过内容） */
export function patchSignature(text: string): string {
    const lines: string[] = [];
    for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('+++') || line.startsWith('---')) {
            continue;
        }
        if (line.startsWith('+') || line.startsWith('-')) {
            lines.push(line);
        }
    }
    return lines.join('\n');
}

/** 单个提交自身的 patch（用于变基比对） */
export async function commitPatch(repo: string, rev: string): Promise<string> {
    return runGitQuiet(['diff', '--no-renames', '--unified=3', ...(await commitDiffArgs(repo, rev))], repo);
}

/**
 * 提交内容签名（文件路径 + 增删行，忽略行号/索引/上下文行）。
 * 变基、cherry-pick、复制提交后 sha 会变，但内容签名不变——用于判断某个提交内容是否早已审过。
 * 没有任何增删行（二进制/仅权限/空文件）时返回空串：这类提交没有可比较的内容，只能按 sha 查重。
 */
export function contentSignature(patch: string): string {
    const parts: string[] = [];
    let file = '';
    let inHunk = false;
    for (const raw of patch.split(/\r?\n/)) {
        if (raw.startsWith('diff --git ')) {
            inHunk = false;
            file = '';
            continue;
        }
        if (raw.startsWith('@@')) {
            inHunk = true;
            continue;
        }
        if (!inHunk) {
            if (raw.startsWith('--- ')) {
                const p = raw.slice(4).replace(/\t.*$/, '');
                if (p !== '/dev/null') {
                    file = p.replace(/^a\//, '');
                }
            } else if (raw.startsWith('+++ ')) {
                const p = raw.slice(4).replace(/\t.*$/, '');
                if (p !== '/dev/null') {
                    file = p.replace(/^b\//, '');
                }
            }
            continue;
        }
        if (raw.startsWith('+') || raw.startsWith('-')) {
            parts.push(`${file}\t${raw}`);
        }
    }
    if (parts.length === 0) {
        return '';
    }
    return crypto.createHash('sha1').update(parts.join('\n')).digest('hex');
}

/** 单个提交的内容签名哈希（提交自身 diff 的增删行，与父提交/基线无关） */
export async function commitContentSig(repo: string, rev: string): Promise<string> {
    if (!rev) {
        return '';
    }
    const patch = await commitPatch(repo, rev);
    if (!patch.trim()) {
        return '';
    }
    return contentSignature(patch);
}

/** 审查单个提交（自带来源标注） */
export async function collectCommit(repo: string, rev: string, cfg: ReviewConfig): Promise<CollectResult> {
    const result = await collectDiff(repo, await commitDiffArgs(repo, rev), undefined, cfg);
    const label = await commitLabel(repo, rev);
    for (const entry of result.entries) {
        entry.commit = label;
    }
    result.commits = [rev];
    return result;
}

/**
 * 合并提交中人工解冲突的文件：与每个父提交都不同（干净合并时文件内容必然等于某一侧）。
 *
 * 仅这些文件是本次新写的内容；带入的提交由 mergeIncomingCommits 列出、按提交分别审查。
 */
export async function mergeResolvedFiles(repo: string, rev: string, parents: string[]): Promise<string[]> {
    if (parents.length < 2) {
        return [];
    }
    const changedVs = async (parent: string): Promise<Set<string>> => {
        const raw = await runGitQuiet(['diff', '--no-renames', '--name-only', parent, rev], repo);
        return new Set(raw.split(/\r?\n/).filter((n) => n !== ''));
    };
    const vsFirst = await changedVs(parents[0]);
    const vsOthers = await Promise.all(parents.slice(1).map((p) => changedVs(p)));
    const resolved: string[] = [];
    for (const name of vsFirst) {
        // 与每个父提交都不同 ⇒ 这段内容是人写的
        if (isReviewable(name) && vsOthers.every((set) => set.has(name))) {
            resolved.push(name);
        }
    }
    return resolved;
}

/**
 * 本次合并带入本分支的提交（被合并分支有、第一父分支原先没有的，新的在前）。
 *
 * 不能因"内容来自被合并分支"就认为它审过：审查只在本插件里发生，被合并的提交可能是
 * 别人推的、或在其它机器上产生的。调用方用 reviewed（本插件实际审过的提交记录）去重。
 */
export async function mergeIncomingCommits(repo: string, rev: string, parents: string[]): Promise<string[]> {
    if (parents.length < 2) {
        return [];
    }
    const incoming = new Set<string>();
    for (const parent of parents.slice(1)) {
        const raw = await runGitQuiet(['rev-list', parent, '--not', parents[0]], repo);
        for (const sha of raw.split(/\r?\n/).filter(Boolean)) {
            incoming.add(sha);
        }
    }
    return [...incoming];
}

/**
 * 变基（事后判定）：找出内容被人工改写的提交。
 *
 * 两步判定：
 *   1. 候选提交以 reflog 里的 `rebase (pick)` 为准 —— 只有这些才是本次变基重放的
 *      自己的提交；新基线带进来的提交不在其中（它们不是"被改写"的内容，这里不该审）。
 *      reflog 不可用时退化为「新出现的提交里、提交信息在旧提交中存在同名者」。
 *   2. 候选与原始提交按「增删行签名」比对：一致 = 原样重放（原提交时已审过）→ 跳过；
 *      不一致或找不到原提交 = 解冲突时人工改写过 → 审查。
 *
 * 原样重放的提交若其原提交确实在本插件的已审记录里（reviewedShas），把新 sha 记入已审
 *（重放后 sha 变了），避免后续合并/同步时按新 sha 又审一遍；原提交本插件没审过的
 *（例如别人推的提交）不记入，交由后续合并/同步正常审查。
 */
export async function collectRebase(
    repo: string,
    oldHead: string,
    newHead: string,
    cfg: ReviewConfig,
    reviewedShas?: Set<string>
): Promise<CollectResult> {
    const newCommits = (await runGitQuiet(['rev-list', newHead, '--not', oldHead], repo))
        .split(/\r?\n/).filter(Boolean);
    if (newCommits.length === 0) {
        return { entries: [], skipped: [], notes: [], added: 0, deleted: 0 };
    }
    const oldCommits = (await runGitQuiet(['rev-list', oldHead, '--not', newHead], repo))
        .split(/\r?\n/).filter(Boolean);

    const picks = await rebaseReplayed(repo);
    const oldBySubject = await subjectMap(repo, oldCommits);
    const candidates = picks.length > 0 ? picks : newCommits;

    const entries: DiffEntry[] = [];
    const skipped: string[] = [];
    const notes: string[] = [];
    const commits: string[] = [];
    let added = 0;
    let deleted = 0;
    let rewritten = 0;

    for (const rev of candidates.slice(0, cfg.maxCommits)) {
        const subject = await subjectOf(repo, rev);
        const original = oldBySubject.get(subject);
        if (!original && picks.length === 0) {
            continue; // 没有 reflog 依据时，只处理能与旧提交配对的，避免把新基线提交当改写
        }
        if (original
            && patchSignature(await commitPatch(repo, original)) === patchSignature(await commitPatch(repo, rev))) {
            // 原样重放：原提交确实审过时，重放后 sha 变了——把新 sha 记入已审，
            // 否则后续合并/同步拉取时会按新 sha 认定“未审”而再审一遍；
            // 原提交本插件没审过（别人推的/插件外产生的）则不记，留给后续合并/同步正常审
            if (reviewedShas?.has(original)) {
                commits.push(rev);
            }
            continue;
        }
        rewritten += 1;
        commits.push(rev);
        const sub = await collectCommit(repo, rev, cfg);
        if (sub.entries.length === 0) {
            continue;
        }
        entries.push(...sub.entries);
        skipped.push(...sub.skipped);
        notes.push(...sub.notes);
        added += sub.added;
        deleted += sub.deleted;
    }
    if (candidates.length > cfg.maxCommits) {
        notes.push(`变基重放的提交较多，只检查了最近的 ${cfg.maxCommits} 个`);
    }
    if (entries.length > 0) {
        notes.push(`变基中有 ${rewritten} 个提交内容被改写，只审查这些提交`
            + (picks.length > 0 ? '' : '（reflog 不可用，按提交信息配对近似判定）'));
    }
    return { entries, skipped, notes, added, deleted, commits };
}

/**
 * 同步（事后判定）：列出本次合并/拉取带入本分支的提交（新的在前）。
 * 已审过的（reviewed）由调用方过滤；逐个提交的审查由引擎按提交分别执行。
 */
export async function listSyncCommits(repo: string, oldHead: string, newHead: string): Promise<string[]> {
    const raw = await runGitQuiet(['rev-list', newHead, '--not', oldHead], repo);
    return raw.split(/\r?\n/).filter(Boolean);
}

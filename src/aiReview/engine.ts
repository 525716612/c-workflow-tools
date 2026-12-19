import * as path from 'path';
import {
    collectStaged, collectWorking, collectCommit, collectRebase, collectDiff, mergeResolvedFiles,
    mergeIncomingCommits, listSyncCommits, commitContentSig,
} from './diff';
import { loadRules, ensureRulesFile } from './rules';
import { buildPrompt } from './prompt';
import { resolveBackend, callCli } from './backend';
import { buildCallContext } from './callContext';
import {
    extractJson, normalize, countBySeverity, renderText, renderMarkdown, renderUnreviewedReport,
    writeArtifacts, buildRecord, readReviewedStore, markReviewedCommits,
    renderCommitsMarkdown, renderCommitsText,
} from './report';
import type { ReportMeta, CommitReviewSection, ReviewedStore } from './report';
import { gitCommonDir, gitHead, gitParents, gitLastAction, isAncestor, commitLabel, runGitQuiet } from './gitRun';
import { SEVERITY_ORDER } from './types';
import type { CollectResult, DiffEntry, Finding, ReviewConfig, ReviewOutcome, ReviewResult, ReviewScope, ReviewStatus, Severity } from './types';

/**
 * 审查引擎：收集改动 → 组提示词 → 调 codebuddy CLI → 解析 → 出报告/状态。
 *
 * 方案 B（纯插件、无钩子）下，触发来源有两类：
 *   - 「审查并提交」命令：提交前审暂存区，可拦截（scope=staged）；
 *   - 监听 HEAD 变化：提交/合并/变基/同步都已是既成事实，只做事后审查（scope=commit|merge|rebase|sync）。
 */

export interface ReviewRequest {
    repo: string;
    scope: ReviewScope;
    /** scope=commit|merge 时的目标提交 */
    rev?: string;
    /** scope=rebase|sync 时的改动前后 HEAD */
    oldHead?: string;
    newHead?: string;
    cfg: ReviewConfig;
    /** 多提交审查（同步/合并）时每开始一项回调一次，供 IDE 更新进度（引擎不依赖 vscode） */
    onProgress?: (current: number, total: number, label: string) => void;
}

/**
 * 按范围收集待审查内容（单节场景：staged/working/commit/rebase）。
 * 同步/合并会把多个提交拆成多节（见 buildMultiPlans），不走这里。
 */
async function collectFor(req: ReviewRequest, reviewedShas?: Set<string>): Promise<CollectResult> {
    const { repo, cfg, scope } = req;
    if (scope === 'staged') {
        return collectStaged(repo, cfg);
    }
    if (scope === 'working') {
        return collectWorking(repo, cfg);
    }
    if (scope === 'commit') {
        return req.rev ? collectCommit(repo, req.rev, cfg) : emptyCollect();
    }
    if (scope === 'rebase') {
        return req.oldHead && req.newHead
            ? collectRebase(repo, req.oldHead, req.newHead, cfg, reviewedShas)
            : emptyCollect();
    }
    return emptyCollect();
}

function emptyCollect(): CollectResult {
    return { entries: [], skipped: [], notes: [], added: 0, deleted: 0 };
}

/** 该范围下"没有内容可审"时的说明 */
function emptyReason(scope: ReviewScope): string {
    switch (scope) {
        case 'merge':
            return '本次合并没有人工解冲突改动，且带入本分支的提交都已审过或没有可审的源码改动';
        case 'rebase':
            return '变基重放的提交内容未被改写（解冲突未改动代码）';
        case 'sync':
            return '本次没有带入本分支的提交';
        case 'working':
            return '工作区没有未提交的源码改动';
        default:
            return '没有可审查的源码改动（只改了非源码文件或为空）';
    }
}

/**
 * 生成视野外调用关系附录（配置关闭/搜索失败/无内容时返回空串，不阻塞审查）。
 */
async function safeCallContext(req: ReviewRequest, entries: DiffEntry[]): Promise<string> {
    if (!req.cfg.callContext || entries.length === 0) {
        return '';
    }
    try {
        return await buildCallContext(req.repo, entries, req.cfg.language);
    } catch {
        return ''; // 附录只是参考，搜不出来就退回纯 diff 审查
    }
}

/** 旧版已审记录没有内容签名：查重时按最近优先补算，最多补算这么多个（避免历史很长时慢） */
const MAX_LEGACY_SIG_SCAN = 300;

/**
 * 判断一个提交是否已经审查过：
 *   1. sha 直接命中已审记录；
 *   2. sha 没命中（变基/复制后 sha 变了）但内容签名与已审提交相同（如分支 rebase 后再合并回 main）。
 * 内容命中时顺带把新 sha 写入已审记录，后续合并/同步不再重复计算。
 */
async function matchReviewedCommit(
    repo: string,
    stateDir: string,
    reviewed: ReviewedStore,
    sha: string,
    persist: boolean
): Promise<boolean> {
    if (reviewed.shas.has(sha)) {
        return true;
    }
    const sig = await commitContentSig(repo, sha);
    if (!sig) {
        return false;
    }
    if (reviewed.sigSet.has(sig)) {
        reviewed.shas.add(sha);
        reviewed.sigs.set(sha, sig);
        if (persist) {
            markReviewedCommits(stateDir, [{ sha, sig }]);
        }
        return true;
    }
    // 旧记录（只有 sha 无签名）：按最近优先补算签名，本次审查内总计最多补算 MAX_LEGACY_SIG_SCAN 条
    if (reviewed.legacyTried.size >= MAX_LEGACY_SIG_SCAN) {
        return false;
    }
    const legacy = [...reviewed.shas]
        .filter((old) => !reviewed.sigs.has(old) && !reviewed.legacyTried.has(old))
        .reverse()
        .slice(0, MAX_LEGACY_SIG_SCAN - reviewed.legacyTried.size);
    const upgraded: Array<{ sha: string; sig: string }> = [];
    for (const old of legacy) {
        reviewed.legacyTried.add(old);
        const oldSig = await commitContentSig(repo, old);
        if (!oldSig) {
            continue;
        }
        upgraded.push({ sha: old, sig: oldSig });
        reviewed.sigs.set(old, oldSig);
        reviewed.sigSet.add(oldSig);
        if (oldSig === sig) {
            if (persist) {
                markReviewedCommits(stateDir, upgraded);
            }
            reviewed.shas.add(sha);
            reviewed.sigs.set(sha, sig);
            if (persist) {
                markReviewedCommits(stateDir, [{ sha, sig }]);
            }
            return true;
        }
    }
    if (persist && upgraded.length > 0) {
        markReviewedCommits(stateDir, upgraded);
    }
    return false;
}

/** 记录已审提交（附内容签名，供后续合并/同步按内容识别变基后的同一提交） */
async function markReviewedWithSigs(repo: string, stateDir: string, shas: string[]): Promise<void> {
    const records: Array<{ sha: string; sig?: string }> = [];
    for (const sha of shas) {
        if (!sha) {
            continue;
        }
        const sig = await commitContentSig(repo, sha);
        records.push(sig ? { sha, sig } : { sha });
    }
    markReviewedCommits(stateDir, records);
}

/**
 * 只做「收集 + 组提示词」，不调用 AI（dry-run / 排障用）。
 * 返回的 reason 非空表示没什么可审的。
 * 同步/合并场景真实运行是「每个提交一次独立调用」，预览也按提交分别拼接各自的提示词。
 */
export async function preparePrompt(
    req: ReviewRequest,
    reviewed?: ReviewedStore
): Promise<{ prompt: string; collected: CollectResult; reason: string }> {
    const stateDir = path.join(await gitCommonDir(req.repo), 'ai-review');
    const store = reviewed ?? readReviewedStore(stateDir);
    const multi = await buildMultiPlans(req, store, stateDir, false);
    if (multi) {
        if (multi.plans.length === 0) {
            const collected: CollectResult = {
                entries: [], skipped: [], notes: multi.notes, added: 0, deleted: 0,
            };
            return { prompt: '', collected, reason: multi.emptyReasonText };
        }
        const rules = loadRules(req.repo, req.cfg.globalRulesFile);
        const collected = emptyCollect();
        const prompts: string[] = [];
        for (let i = 0; i < multi.plans.length; i++) {
            const plan = multi.plans[i];
            const sub = await plan.collect();
            collected.entries.push(...sub.entries);
            collected.skipped.push(...sub.skipped);
            collected.notes.push(...sub.notes);
            collected.added += sub.added;
            collected.deleted += sub.deleted;
            if (sub.entries.length === 0) {
                continue;
            }
            if (req.cfg.minLines > 0 && sub.added + sub.deleted < req.cfg.minLines) {
                continue;
            }
            const prompt = buildPrompt({
                entries: sub.entries,
                scope: plan.scope,
                context: plan.context,
                rules,
                language: req.cfg.language,
                notes: sub.notes,
                callContext: await safeCallContext(req, sub.entries),
            });
            prompts.push(`===== [${i + 1}/${multi.plans.length}] ${plan.label} =====\n${prompt}`);
        }
        if (prompts.length === 0) {
            return { prompt: '', collected, reason: '没有可审查的源码改动（只改了非源码文件或为空）' };
        }
        collected.notes.unshift(...multi.notes);
        return { prompt: prompts.join('\n'), collected, reason: '' };
    }
    const collected = await collectFor(req, store.shas);
    if (collected.entries.length === 0) {
        return { prompt: '', collected, reason: emptyReason(req.scope) };
    }
    const rules = loadRules(req.repo, req.cfg.globalRulesFile);
    const prompt = buildPrompt({
        entries: collected.entries,
        scope: req.scope,
        rules,
        language: req.cfg.language,
        notes: collected.notes,
        callContext: await safeCallContext(req, collected.entries),
    });
    return { prompt, collected, reason: '' };
}

/** 运行一次审查 */
export async function runReview(req: ReviewRequest): Promise<ReviewOutcome> {
    const { repo, scope, cfg } = req;
    const started = Date.now();
    const stateDir = path.join(await gitCommonDir(repo), 'ai-review');
    const reviewed = readReviewedStore(stateDir);
    // 同步/合并可能一次带入多个提交：按提交（或合并解冲突的一组文件）分别调用 AI，
    // 每个提交各自享有 maxFiles/maxDiffKb 预算，全部结束后汇总成一份报告、一次弹窗
    if ((scope === 'sync' && req.oldHead && req.newHead) || (scope === 'merge' && req.rev)) {
        const multi = await buildMultiPlans(req, reviewed, stateDir, true);
        if (multi) {
            const head = req.rev || req.newHead || await gitHead(repo);
            return runSectionedReview(req, stateDir, head, multi.plans, multi.notes, multi.emptyReasonText);
        }
    }
    // 本次审查对应的提交：commit/merge 用 rev，rebase/sync 用 newHead；只有
    // staged/working（改动还没提交）才取当前 HEAD。不能一律取当前 HEAD——
    // 连续提交时审查按队列串行，轮到排队项时 HEAD 已指向更新的提交，
    // 报告/快照文件名/状态记录里的提交哈希会张冠李戴（审的是 B，写出来的却是 C）。
    const head = req.rev || req.newHead || await gitHead(repo);
    const repoName = path.basename(repo);
    // 提交标签（短 sha + 主题）：commit/merge 场景填充，弹窗/报告据此自证身份
    //（多次提交的审查结果完成顺序与提交顺序可能不一致，没有标签就分不清弹窗对应哪次）
    const label = req.rev ? await commitLabel(repo, req.rev) : '';

    if (cfg.globalRulesFile) {
        ensureRulesFile(cfg.globalRulesFile);
    }

    const collected = await collectFor(req, reviewed.shas);
    const meta: ReportMeta = {
        repo: repoName,
        scope,
        head: head.slice(0, 8),
        files: collected.entries.length,
        added: collected.added,
        deleted: collected.deleted,
        backend: 'codebuddy',
        elapsed: 0,
        notes: collected.notes,
    };

    // 快进合并（ff merge）单个已审提交也会被归类为 commit：已审过的提交不再重复审查
    if (scope === 'commit' && req.rev && reviewed.shas.has(req.rev)) {
        meta.elapsed = (Date.now() - started) / 1000;
        return finishEmpty(repo, scope, head, stateDir, meta, '该提交此前已审查过，不再重复审查', collected);
    }

    // 没有可审内容：不调 AI（干净合并/干净变基都走这里）
    if (collected.entries.length === 0) {
        meta.elapsed = (Date.now() - started) / 1000;
        return finishEmpty(repo, scope, head, stateDir, meta, emptyReason(scope), collected);
    }

    const changedLines = collected.added + collected.deleted;
    if (cfg.minLines > 0 && changedLines < cfg.minLines) {
        meta.elapsed = (Date.now() - started) / 1000;
        return finishEmpty(repo, scope, head, stateDir, meta,
            `改动过小（${changedLines} 行 < 阈值 ${cfg.minLines} 行），跳过审查`, collected);
    }

    const backend = resolveBackend(cfg);
    if (!backend.available) {
        const detail = backend.detail;
        meta.backend = 'none';
        meta.elapsed = (Date.now() - started) / 1000;
        const record = buildRecord({ repo: repoName, scope, head, status: 'error', detail, meta, label });
        // 也写报告：否则 last-report.md 会停在上一次的内容上，看起来像"报告一直是老的"
        const report = renderUnreviewedReport(meta, detail, collected.entries, collected.skipped);
        const reportPath = writeArtifacts(stateDir, record, report);
        return {
            status: 'error', record, report, text: `[ai-review] ${detail}`,
            reportPath, blockingCount: 0, message: detail,
        };
    }
    meta.backend = `codebuddy(${path.basename(backend.cliPath)})`;

    const rules = loadRules(repo, cfg.globalRulesFile);
    const prompt = buildPrompt({
        entries: collected.entries,
        scope,
        rules,
        language: cfg.language,
        notes: collected.notes,
        callContext: await safeCallContext(req, collected.entries),
    });

    let stdout = '';
    try {
        const call = await callCli(backend.cliPath, prompt, cfg);
        stdout = call.stdout;
    } catch (e) {
        const message = (e as Error).message;
        const status: ReviewStatus = message.includes('__TIMEOUT__') ? 'timeout' : 'error';
        const detail = message.replace('__TIMEOUT__ ', '');
        meta.elapsed = (Date.now() - started) / 1000;
        const record = buildRecord({
            repo: repoName, scope, head, status, detail, meta, label,
        });
        // 超时/失败同样出报告：记录本次没审到的文件，避免打开报告看到的还是上一次的旧内容
        const report = renderUnreviewedReport(meta, detail, collected.entries, collected.skipped);
        const reportPath = writeArtifacts(stateDir, record, report);
        const text = `[ai-review] 未完成审查（${detail}）`;
        return { status, record, report, text, reportPath, blockingCount: 0, message: text };
    }

    meta.elapsed = (Date.now() - started) / 1000;
    const parsed = extractJson(stdout);
    const result = parsed ? normalize(parsed) : { summary: '', risk: '', findings: [] };
    const counts = countBySeverity(result.findings);
    const status: ReviewStatus = result.findings.length > 0 ? 'reviewed' : 'clean';

    const report = renderMarkdown(result, meta, parsed ? '' : stdout);
    const text = renderText(result, meta, parsed ? '' : stdout);
    const record = buildRecord({
        repo: repoName, scope, head, status, meta, label,
        counts,
        risk: result.risk,
        summary: result.summary,
        detail: parsed ? '' : '模型未返回可解析的 JSON（原始输出见报告）',
    });
    const reportPath = writeArtifacts(stateDir, record, report);
    // 真正审完（不论有没有问题）才记入"已审"，超时/失败的下次还会再审
    if (collected.commits && collected.commits.length > 0) {
        await markReviewedWithSigs(repo, stateDir, collected.commits);
    }

    const blockingCount = result.findings
        .filter((f) => SEVERITY_ORDER[f.severity] >= SEVERITY_ORDER[cfg.blockAt]).length;
    const countText = Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(' ');
    const message = result.findings.length > 0
        ? `发现 ${result.findings.length} 个问题（${countText}）`
        : '未发现问题';

    return { status, record, result, report, text, reportPath, blockingCount, message };
}

/** 无需审查/无法审查时统一收尾（仍写状态，避免"看起来审过"） */
async function finishEmpty(
    repo: string,
    scope: ReviewScope,
    head: string,
    stateDir: string,
    meta: ReportMeta,
    reason: string,
    collected: CollectResult
): Promise<ReviewOutcome> {
    // 变基原样重放等「无需再审但确实是已审过的提交」：把新 sha 记入已审，防止后续合并/同步再审
    if (collected.commits && collected.commits.length > 0) {
        await markReviewedWithSigs(repo, stateDir, collected.commits);
    }
    // 跳过原因带上收集说明：例如「只有未跟踪新文件」时，提示"如需审查请先 git add"要能被看到
    const detail = [reason, ...collected.notes].filter(Boolean).join('；');
    const record = buildRecord({
        repo: path.basename(repo), scope, head, status: 'skipped', detail, meta,
    });
    const report = renderUnreviewedReport(meta, reason, collected.entries, collected.skipped);
    const reportPath = writeArtifacts(stateDir, record, report);
    const text = `[ai-review] ${detail}`;
    return { status: 'skipped', record, report, text, reportPath, blockingCount: 0, message: detail };
}

// ---------------------------------------------------------------------------
// 多提交审查（同步/合并带入多个提交）：按提交分别调用 AI，结束后汇总一份报告
// ---------------------------------------------------------------------------

/** 多提交审查中的一节：一次独立的 AI 调用（单个提交，或合并解冲突的一组文件） */
interface SectionPlan {
    /** 具体提交（成功审完后记入已审）；非提交节为空 */
    commit?: string;
    /** 展示标签：短 sha + 标题（或「合并解冲突 …」） */
    label: string;
    /** 提示词里的范围（复用 buildPrompt 的默认说明） */
    scope: ReviewScope;
    /** 覆盖提示词默认范围说明（讲清"这是多个提交里的第几个"） */
    context?: string;
    /** 收集本节要审的改动 */
    collect: () => Promise<CollectResult>;
}

interface MultiPlanSet {
    plans: SectionPlan[];
    notes: string[];
    emptyReasonText: string;
}

/**
 * 把同步/合并场景拆成「一节一个提交」的计划。
 *
 * 为什么拆：多个提交的 diff 拼在一次 AI 调用里会共用 maxFiles/maxDiffKb 预算，
 * 一次同步带入的提交稍多就整体超限、后面的提交被预算挤掉；拆开后每个提交都有完整预算。
 * 非 sync/merge 范围返回 undefined（走原来的单节流程）。
 */
async function buildMultiPlans(
    req: ReviewRequest,
    reviewed: ReviewedStore,
    stateDir: string,
    persist: boolean
): Promise<MultiPlanSet | undefined> {
    if (req.scope === 'sync') {
        return buildSyncPlans(req, reviewed, stateDir, persist);
    }
    if (req.scope === 'merge' && req.rev) {
        return buildMergePlans(req, reviewed, stateDir, persist);
    }
    return undefined;
}

/** 同步（快进/拉取）带入本分支的提交：未审过的每个提交一节（含按内容识别变基后的同一提交） */
async function buildSyncPlans(
    req: ReviewRequest,
    reviewed: ReviewedStore,
    stateDir: string,
    persist: boolean
): Promise<MultiPlanSet> {
    const { repo, cfg } = req;
    const all = await listSyncCommits(repo, req.oldHead ?? '', req.newHead ?? '');
    if (all.length === 0) {
        return { plans: [], notes: [], emptyReasonText: emptyReason('sync') };
    }
    const pending: string[] = [];
    for (const sha of all) {
        if (!(await matchReviewedCommit(repo, stateDir, reviewed, sha, persist))) {
            pending.push(sha);
        }
    }
    if (pending.length === 0) {
        // notes 留空：emptyReasonText 已经承载这条说明，两边都放会在 detail 里重复一遍
        return { plans: [], notes: [], emptyReasonText: `带入本分支的 ${all.length} 个提交均已审查过，不再重复审查` };
    }
    const already = all.length - pending.length;
    // rev-list 新的在前：预算优先给最新带入的提交；审查/报告按时间正序（先旧后新）更好读
    const taken = pending.slice(0, Math.max(1, cfg.maxCommits)).reverse();
    const total = taken.length;
    const notes = [
        `本次带入本分支的提交共 ${all.length} 个：按提交分别审查其中未审过的 ${total} 个`
            + (already > 0 ? `（${already} 个此前已审查过）` : '')
            + (pending.length > total
                ? `；受单次上限 ${cfg.maxCommits} 限制，另有 ${pending.length - total} 个未审` : ''),
    ];
    const zh = cfg.language.startsWith('zh');
    const plans: SectionPlan[] = [];
    for (let i = 0; i < taken.length; i++) {
        const sha = taken[i];
        const label = await commitLabel(repo, sha);
        plans.push({
            commit: sha,
            label,
            scope: 'sync',
            context: zh
                ? `本次是同步审查：下面是本次合并/拉取带入本分支的 ${total} 个提交中的第 ${i + 1} 个`
                    + `（${label}），按单个提交审查。`
                : `Sync review: commit ${i + 1} of ${total} brought in by merge/pull (${label}); `
                    + 'review this single commit only.',
            collect: () => collectCommit(repo, sha, cfg),
        });
    }
    return { plans, notes, emptyReasonText: emptyReason('sync') };
}

/** 合并提交：人工解冲突的文件一节 + 带入本分支的未审提交各一节 */
async function buildMergePlans(
    req: ReviewRequest,
    reviewed: ReviewedStore,
    stateDir: string,
    persist: boolean
): Promise<MultiPlanSet> {
    const { repo, cfg } = req;
    const rev = req.rev ?? '';
    const parents = await gitParents(repo, rev);
    const plans: SectionPlan[] = [];
    const notes: string[] = [];
    const zh = cfg.language.startsWith('zh');
    const mergeLabel = await commitLabel(repo, rev);

    // 1) 人工解冲突的文件（与每个父提交都不同）：本次新写的内容，单独一节审查
    const resolved = await mergeResolvedFiles(repo, rev, parents);
    if (resolved.length > 0) {
        notes.push(`合并人工解冲突的文件 ${resolved.length} 个`);
        plans.push({
            label: `合并解冲突 ${mergeLabel}`,
            scope: 'merge',
            context: zh
                ? '本次是合并提交审查：下面只包含人工解冲突时手写的内容'
                    + '（与每个父提交都不同的文件）；本次合并带入的提交另行按提交分别审查。'
                : 'Merge review: only the conflict-resolution edits (files that differ from every parent); '
                    + 'commits brought in by this merge are reviewed separately.',
            collect: () => collectDiff(repo, [parents[0], rev], resolved, cfg),
        });
    }

    // 2) 带入本分支的提交（被合并分支有、第一父分支原先没有的）：未审过的按提交分别审查
    const incoming = await mergeIncomingCommits(repo, rev, parents);
    if (incoming.length > 0) {
        const pending: string[] = [];
        for (const sha of incoming) {
            if (!(await matchReviewedCommit(repo, stateDir, reviewed, sha, persist))) {
                pending.push(sha);
            }
        }
        const already = incoming.length - pending.length;
        if (pending.length === 0) {
            notes.push(`本次合并带入 ${incoming.length} 个提交，均已审查过，不再重复审查`);
        } else {
            const taken = pending.slice(0, Math.max(1, cfg.maxCommits)).reverse();
            const total = taken.length;
            notes.push(`本次合并带入本分支 ${incoming.length} 个提交：按提交分别审查其中未审过的 ${total} 个`
                + (already > 0 ? `（${already} 个此前已审过）` : '')
                + (pending.length > total
                    ? `；受单次上限 ${cfg.maxCommits} 限制，仍有 ${pending.length - total} 个未审` : ''));
            for (let i = 0; i < taken.length; i++) {
                const sha = taken[i];
                const label = await commitLabel(repo, sha);
                plans.push({
                    commit: sha,
                    label,
                    scope: 'merge',
                    context: zh
                        ? `本次是合并审查：下面是本次合并带入本分支的 ${total} 个提交中的第 ${i + 1} 个`
                            + `（${label}），按单个提交审查。`
                        : `Merge review: commit ${i + 1} of ${total} brought in by this merge (${label}); `
                            + 'review this single commit only.',
                    collect: () => collectCommit(repo, sha, cfg),
                });
            }
        }
    }

    return { plans, notes, emptyReasonText: emptyReason('merge') };
}

/**
 * 多节审查执行：逐节独立收集 + 调 AI（任一节超时/失败不影响其余节），
 * 全部结束后汇总计数/结论，写一份统一报告和一条状态记录（只弹一次窗）。
 */
async function runSectionedReview(
    req: ReviewRequest,
    stateDir: string,
    head: string,
    plans: SectionPlan[],
    notes: string[],
    emptyReasonText: string,
): Promise<ReviewOutcome> {
    const { repo, cfg, scope } = req;
    const started = Date.now();
    const repoName = path.basename(repo);
    if (cfg.globalRulesFile) {
        ensureRulesFile(cfg.globalRulesFile);
    }

    if (plans.length === 0) {
        const meta: ReportMeta = {
            repo: repoName, scope, head: head.slice(0, 8), files: 0, added: 0, deleted: 0,
            backend: 'codebuddy', elapsed: (Date.now() - started) / 1000, notes,
        };
        const collected: CollectResult = { entries: [], skipped: [], notes, added: 0, deleted: 0 };
        return finishEmpty(repo, scope, head.slice(0, 8), stateDir, meta, emptyReasonText, collected);
    }

    const backend = resolveBackend(cfg);
    const rules = loadRules(repo, cfg.globalRulesFile);
    const sections: CommitReviewSection[] = [];
    const total = plans.length;

    for (let i = 0; i < plans.length; i++) {
        const plan = plans[i];
        req.onProgress?.(i + 1, total, plan.label);
        const sStarted = Date.now();
        const collected = await plan.collect();
        const section: CommitReviewSection = {
            sha: plan.commit ?? '',
            label: plan.label,
            status: 'clean',
            detail: '',
            files: collected.entries.length,
            added: collected.added,
            deleted: collected.deleted,
            elapsed: 0,
            result: { summary: '', risk: '', findings: [] },
            rawText: '',
            notes: collected.notes,
            entries: collected.entries,
        };
        const finish = (): void => {
            section.elapsed = (Date.now() - sStarted) / 1000;
            sections.push(section);
        };
        if (collected.entries.length === 0) {
            section.status = 'skipped';
            section.detail = emptyReason('commit');
            finish();
            continue;
        }
        const changedLines = collected.added + collected.deleted;
        if (cfg.minLines > 0 && changedLines < cfg.minLines) {
            section.status = 'skipped';
            section.detail = `改动过小（${changedLines} 行 < 阈值 ${cfg.minLines} 行），跳过审查`;
            finish();
            continue;
        }
        if (!backend.available) {
            section.status = 'error';
            section.detail = backend.detail;
            finish();
            continue;
        }
        const prompt = buildPrompt({
            entries: collected.entries,
            scope: plan.scope,
            context: plan.context,
            rules,
            language: cfg.language,
            notes: collected.notes,
            callContext: await safeCallContext(req, collected.entries),
        });
        try {
            const call = await callCli(backend.cliPath, prompt, cfg);
            const parsed = extractJson(call.stdout);
            const result = parsed ? normalize(parsed) : { summary: '', risk: '', findings: [] };
            section.result = result;
            section.status = result.findings.length > 0 ? 'reviewed' : 'clean';
            section.rawText = parsed ? '' : call.stdout;
            if (!parsed) {
                section.detail = '模型未返回可解析的 JSON（原始输出见报告）';
            }
            // 真正审完才记入"已审"（超时/失败的下次还会再审）
            if (plan.commit) {
                await markReviewedWithSigs(repo, stateDir, [plan.commit]);
            }
        } catch (e) {
            const message = (e as Error).message;
            section.status = message.includes('__TIMEOUT__') ? 'timeout' : 'error';
            section.detail = message.replace('__TIMEOUT__ ', '');
        }
        finish();
    }

    // ---- 汇总：所有节结束之后只出一个结论、一份报告 ----
    const finished = sections.filter((s) => s.status === 'reviewed' || s.status === 'clean');
    const failed = sections.filter((s) => s.status === 'timeout' || s.status === 'error');
    const skipped = sections.filter((s) => s.status === 'skipped');
    const findings: Finding[] = sections.flatMap((s) => s.result.findings);
    findings.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]
        || a.file.localeCompare(b.file));
    const counts = countBySeverity(findings);

    let risk: Severity | '' = '';
    for (const section of finished) {
        const r = section.result.risk.toLowerCase();
        if (r === 'high' || r === 'medium' || r === 'low') {
            if (!risk || SEVERITY_ORDER[r] > SEVERITY_ORDER[risk]) {
                risk = r;
            }
        }
    }

    const isSync = scope === 'sync';
    const noun = isSync ? '个提交' : '项';
    const problemCount = finished.filter((s) => s.result.findings.length > 0).length;

    let status: ReviewStatus;
    if (findings.length > 0) {
        status = 'reviewed';
    } else if (failed.length > 0) {
        status = failed.some((s) => s.status === 'error') ? 'error' : 'timeout';
    } else if (finished.length === 0) {
        status = 'skipped';
    } else {
        status = 'clean';
    }

    const detailParts: string[] = [];
    if (failed.length > 0) {
        detailParts.push(`${failed.length} 项未完成审查（`
            + failed.map((s) => `${s.sha.slice(0, 8) || s.label} ${s.status === 'timeout' ? '调用超时' : '调用失败'}`)
                .join('、')
            + '）');
    }
    if (skipped.length > 0) {
        const reasons = [...new Set(skipped.map((s) => s.detail).filter(Boolean))];
        if (finished.length === 0 && failed.length === 0) {
            detailParts.push(...(reasons.length > 0 ? reasons : [emptyReasonText]));
        } else {
            detailParts.push(`${skipped.length} 项跳过审查（${reasons.join('；') || '无可审查改动'}）`);
        }
    }
    const detail = detailParts.join('；');

    let summary = '';
    if (findings.length > 0) {
        summary = `共审查 ${total} ${noun}，发现 ${findings.length} 个问题（其中 ${problemCount} ${noun}有问题）`
            + (failed.length > 0 ? `；${failed.length} 项未完成审查` : '');
    } else if (failed.length > 0) {
        summary = `共审查 ${total} ${noun}，其中 ${failed.length} 项未完成审查`;
    } else if (status !== 'skipped') {
        summary = `共审查 ${total} ${noun}，未发现问题`;
    }

    const meta: ReportMeta = {
        repo: repoName,
        scope,
        head: head.slice(0, 8),
        files: sections.reduce((sum, s) => sum + s.files, 0),
        added: sections.reduce((sum, s) => sum + s.added, 0),
        deleted: sections.reduce((sum, s) => sum + s.deleted, 0),
        backend: backend.available ? `codebuddy(${path.basename(backend.cliPath)})` : 'none',
        elapsed: (Date.now() - started) / 1000,
        notes,
    };
    const report = renderCommitsMarkdown(sections, meta);
    const text = renderCommitsText(sections, meta);
    const label = sections.length === 1 ? sections[0].label : `${sections.length} ${noun}`;
    const record = buildRecord({
        repo: repoName, scope, head: head.slice(0, 8), status, detail, meta,
        counts, risk, summary, label,
    });
    const reportPath = writeArtifacts(stateDir, record, report);

    const countText = Object.entries(counts).map(([k, v]) => `${k}:${v}`).join(' ');
    let message: string;
    if (findings.length > 0) {
        message = `发现 ${findings.length} 个问题（${countText}），共审查 ${total} ${noun}`;
    } else if (status === 'skipped') {
        message = detail || emptyReasonText;
    } else if (failed.length > 0) {
        message = `${failed.length}/${total} ${isSync ? '个提交' : '项'}未完成审查，其余未发现问题`;
    } else {
        message = `未发现问题（共审查 ${total} ${noun}）`;
    }

    const blockingCount = findings
        .filter((f) => SEVERITY_ORDER[f.severity] >= SEVERITY_ORDER[cfg.blockAt]).length;
    const result: ReviewResult = { summary, risk, findings };
    return { status, record, result, report, text, reportPath, blockingCount, message };
}

// ---------------------------------------------------------------------------
// HEAD 变化分类（方案 B：事后判定发生了什么操作）
// ---------------------------------------------------------------------------

export interface HeadChange {
    /** 需要审查的范围；none = 不是新的提交事件 */
    scope: ReviewScope | 'none';
    /** commit/merge 场景的目标提交 */
    rev?: string;
    /** 展示用说明 */
    detail: string;
}

/**
 * 判断 HEAD 从 oldHead 变成 newHead 属于什么操作。
 *
 * 依据（每条都可解释、可测）：
 *   - reflog 的动作描述是第一信号：checkout/reset/clone 只是切分支或回退，不是新提交；
 *   - 合并提交（≥2 个父）→ merge；
 *   - 单父且父正好是旧 HEAD → 普通提交（也覆盖 cherry-pick）；
 *   - reflog 说 amend → 按普通提交审这次修订的内容；
 *   - 旧 HEAD 是新 HEAD 的祖先但差多个提交 → 快进/拉取 → sync；
 *   - 旧 HEAD 不是新 HEAD 的祖先且 reflog 说 rebase → 变基。
 */
export async function classifyHeadChange(
    repo: string,
    oldHead: string,
    newHead: string,
    action: string
): Promise<HeadChange> {
    if (!newHead || !oldHead || newHead === oldHead) {
        return { scope: 'none', detail: 'HEAD 未变化' };
    }
    const verb = action.split(':')[0].trim().toLowerCase();
    if (verb.startsWith('checkout') || verb.startsWith('reset') || verb.startsWith('clone')) {
        return { scope: 'none', detail: `HEAD 变化来自 ${verb}（不是新的提交）` };
    }

    const parents = await gitParents(repo, newHead);
    if (parents.length >= 2) {
        return { scope: 'merge', rev: newHead, detail: '检测到合并提交' };
    }
    if (parents.length === 1 && parents[0] === oldHead) {
        const label = await commitLabel(repo, newHead);
        return { scope: 'commit', rev: newHead, detail: `检测到新提交：${label}` };
    }
    if (action.toLowerCase().includes('amend')) {
        const label = await commitLabel(repo, newHead);
        return { scope: 'commit', rev: newHead, detail: `检测到提交修订（amend）：${label}` };
    }
    if (await isAncestor(repo, oldHead, newHead)) {
        return { scope: 'sync', detail: '检测到快进/拉取（带入新提交）' };
    }
    if (verb.startsWith('rebase') || action.toLowerCase().includes('rebase')) {
        return { scope: 'rebase', detail: '检测到变基' };
    }
    return { scope: 'none', detail: `无法判定的 HEAD 变化（reflog: ${action || '未知'}）` };
}

/** 读取 reflog 的最近动作（供调用方与分类一起用） */
export async function lastAction(repo: string): Promise<string> {
    return gitLastAction(repo);
}

/** 供 UI 展示的严重级别说明 */
export function describeBlocking(count: number, blockAt: Severity): string {
    return count > 0 ? `有 ${count} 个 ${blockAt} 及以上级别的问题` : '没有达到拦截级别的问题';
}

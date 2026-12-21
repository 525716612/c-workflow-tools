import * as vscode from 'vscode';
import * as path from 'path';
import { evaluateGate } from './aiReviewSetup';
import { runReview } from '../aiReview/engine';
import { showOutcomeNotification, hasStagedChanges } from './aiReviewWatch';
import { getGitWorkingDir, findGitRoot } from '../utils/git';
import { log } from '../outputChannel';

export const AI_REVIEW_WORKING_COMMAND = 'c-workflow-tools.aiReviewWorking';

/**
 * 解析要审查的仓库：优先显式给定路径（工具入参），否则用当前文件/工作区所在仓库。
 */
export function resolveReviewRepo(explicit?: string): string | undefined {
    if (explicit && explicit.trim()) {
        return findGitRoot(explicit.trim());
    }
    return getGitWorkingDir();
}

/**
 * 命令「AI 审查未提交改动」：改完还没提交时先审一遍（不提交、不改动文件）。
 *
 * 主动触发规则：先看暂存区——有内容只审暂存区（git diff --cached）；
 * 暂存区为空时弹窗询问是否审工作区全部未提交改动（git diff HEAD），不默认把暂存+未暂存混在一起审。
 */
export async function reviewWorkingTree(context: vscode.ExtensionContext): Promise<void> {
    const gate = evaluateGate(context);
    if (!gate.enabled) {
        vscode.window.showWarningMessage(`AI 审查未启用：${gate.reason}`);
        return;
    }
    const repo = resolveReviewRepo();
    if (!repo) {
        vscode.window.showWarningMessage('没有找到 git 仓库（请打开仓库内文件后重试）');
        return;
    }
    let scope: 'staged' | 'working' = 'staged';
    if (!(await hasStagedChanges(repo))) {
        const pick = await vscode.window.showInformationMessage(
            '暂存区没有改动，是否审查全部未提交改动（工作区）？',
            {
                modal: true,
                detail: '工作区审查范围：相对 HEAD 的全部改动（git diff HEAD，含未暂存改动；'
                    + '未跟踪新文件不自动读取，需先 git add）',
            },
            '审查全部改动'
        );
        if (pick !== '审查全部改动') {
            log('AI 审查未提交改动：暂存区为空，已取消审查工作区');
            return;
        }
        scope = 'working';
    }
    log(`AI 审查未提交改动：${path.basename(repo)}`
        + `（${scope === 'staged' ? '审查暂存区' : '暂存区为空，审查工作区全部改动'}）`);
    const outcome = await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: scope === 'staged' ? 'AI 正在审查暂存区改动…' : 'AI 正在审查工作区未提交改动…',
            cancellable: false,
        },
        () => runReview({ repo, scope, cfg: gate.cfg })
    );
    log(`AI 审查未提交改动：${outcome.record.status_text}（${outcome.message}）`);
    if (outcome.status === 'skipped') {
        // 用户主动发起：把"没有可审内容/未跟踪需 git add"等说明直接告诉他（showOutcomeNotification 对 skipped 不打扰）
        vscode.window.showInformationMessage(`AI 审查未提交改动：${outcome.message}`);
        return;
    }
    await showOutcomeNotification(outcome);
}
import * as fs from 'fs';
import * as path from 'path';
import { runGitQuiet } from './gitRun';
import { isReviewable } from './diff';
import type { DiffEntry } from './types';

/**
 * 视野外调用关系：把 diff 之外、但与本次改动直接相关的符号上下文附进提示词，
 * 弥补"模型只看得到改动本身"的视野缺陷。两类信息：
 *
 *   1. 改动代码里**调用了**的函数 → 工作区内搜索其定义（改动调用的东西是什么行为）；
 *   2. **被改动**的函数（diff hunk 头的所在函数）→ 工作区内搜索谁调用了它（改动会不会破坏调用方）。
 *
 * 实现走 `git grep`（一次交替正则搜全部符号）：快、自动限定已跟踪文件、
 * 且本模块与整个 src/aiReview/ 一样**不能 import vscode**（独立 CLI 入口要能跑）。
 * 规模全部限额，附录超限截断，避免提示词被撑爆。
 */

/** 附录规模上限 */
const MAX_CALLED = 18;          // 送搜的「被调符号」数（按 diff 中出现频次取）
const MAX_MODIFIED = 12;        // 送搜的「被改函数」数
const MAX_DEFS_PER_SYMBOL = 2;  // 每符号附的定义数
const MAX_CALLS_PER_SYMBOL = 6; // 每符号附的调用点数
const MAX_TOTAL_LINES = 140;    // 附录总行数
const LINE_TRUNC = 180;         // 单行截断长度
const DEF_CTX_RADIUS = 3;       // 定义处上下文半径（行）
const GREP_TIMEOUT = 30000;     // git grep 超时

/** 控制关键字：不是函数调用 */
const KEYWORDS = new Set([
    'if', 'for', 'while', 'switch', 'return', 'sizeof', 'defined', 'else', 'do',
    'case', 'default', 'goto', 'typedef', 'struct', 'union', 'enum', 'static',
    'const', 'volatile', 'unsigned', 'signed', 'extern', 'inline', 'register',
    'restrict', 'void', 'int', 'char', 'float', 'double', 'long', 'short',
    'function', 'var', 'let', 'new', 'delete', 'class', 'import', 'export',
    'def', 'lambda', 'async', 'await', 'yield', 'print', 'catch', 'throw',
    'try', 'typeof', 'instanceof', 'in', 'of', 'and', 'or', 'not',
]);

/** 行首控制流词：这种开头的行不是函数定义（如 `for (...) {`） */
const FLOW_START = new Set([
    'for', 'while', 'switch', 'if', 'return', 'else', 'do', 'case',
    'foreach', 'until', 'elif', 'catch', 'try',
]);

/** 调用/定义样符号的提取正则：`(?<!\.)` 排除成员方法（`xxx.filter(` 之类） */
const CALL_RE = /(?<![.\w])([A-Za-z_]\w*)\s*\(/g;

/** 单符号命中判定正则（与 CALL_RE 同口径） */
function callPattern(name: string): RegExp {
    return new RegExp(`(?<![.\\w])${escapeRe(name)}\\s*\\(`);
}

interface Hit {
    file: string;
    line: number;
    text: string;
}

interface Extracted {
    /** 改动代码中调用的符号 → 出现次数 */
    called: Map<string, number>;
    /** 被改动的函数（hunk 头所在函数）→ hunk 数 */
    modified: Map<string, number>;
}

/** 正则元字符转义（拼交替正则用） */
function escapeRe(name: string): string {
    return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 一行是否是「函数定义样」（粗启发，附录里标注为"疑似定义"，模型自行判断）：
 * 不以分号结尾（排除声明）、不是预处理行、括号外无赋值等号、行首不是控制流词、
 * 符号不是成员调用。
 */
function looksDef(text: string): boolean {
    const t = text.trim();
    if (!t || t.endsWith(';') || t.startsWith('#')) {
        return false;
    }
    const first = /^[A-Za-z_]\w*/.exec(t)?.[1] ?? '';
    if (FLOW_START.has(first)) {
        return false;
    }
    const m = /(?<![.\w])([A-Za-z_]\w*)\s*\(/.exec(t);
    if (!m) {
        return false;
    }
    // 把括号内容去掉再看有没有赋值等号（默认参数里的等号不算）
    const outside = t.replace(/\([^)]*\)/g, '()');
    if (outside.includes('=')) {
        return false;
    }
    return true;
}

/** 定义样行的函数名（用于把 diff 内已出现的定义从搜索目标里排除） */
function defLikeName(line: string): string | undefined {
    if (!looksDef(line)) {
        return undefined;
    }
    const m = /(?<![.\w])([A-Za-z_]\w*)\s*\(/.exec(line);
    return m?.[1];
}

/** hunk 头 `@@ ... @@ static void Foo(int a)` 中的所在函数名 */
function hunkFunc(rest: string): string | undefined {
    const names = [...rest.matchAll(/(?<![.\w])([A-Za-z_]\w*)\s*\(/g)]
        .map((m) => m[1])
        .filter((n) => !KEYWORDS.has(n));
    return names[names.length - 1];
}

/** 从 patch 提取两类符号 */
function extractSymbols(entries: DiffEntry[]): Extracted {
    const called = new Map<string, number>();
    const modified = new Map<string, number>();
    for (const entry of entries) {
        const lines = entry.patch.split(/\r?\n/);
        // patch 里已有定义样出现的名字：模型看得到，不用外搜
        const inDiff = new Set<string>();
        for (const line of lines) {
            const name = defLikeName(line);
            if (name && !KEYWORDS.has(name)) {
                inDiff.add(name);
            }
        }
        for (const line of lines) {
            if (line.startsWith('@@')) {
                const name = hunkFunc(line.slice(line.lastIndexOf('@@') + 2));
                if (name && name.length >= 3 && !inDiff.has(name)) {
                    modified.set(name, (modified.get(name) ?? 0) + 1);
                }
                continue;
            }
            if (!line.startsWith('+') || line.startsWith('+++')) {
                continue; // 只看新增行：上下文行的调用是既有代码，不是本次改动引入的依赖
            }
            for (const m of line.slice(1).matchAll(CALL_RE)) {
                const name = m[1];
                if (KEYWORDS.has(name) || name.length < 3 || inDiff.has(name)) {
                    continue;
                }
                called.set(name, (called.get(name) ?? 0) + 1);
            }
        }
    }
    return { called, modified };
}

/** git grep 一次搜出全部符号的命中（文件:行:内容），按符号分组 */
async function grepSymbols(repo: string, symbols: string[]): Promise<Map<string, Hit[]>> {
    const grouped = new Map<string, Hit[]>();
    if (symbols.length === 0) {
        return grouped;
    }
    const alt = symbols.map(escapeRe).join('|');
    const raw = await runGitQuiet(
        ['grep', '-n', '-E', '-e', `\\b(${alt})\\s*\\(`],
        repo,
        GREP_TIMEOUT
    );
    if (!raw) {
        return grouped;
    }
    for (const line of raw.split(/\r?\n/)) {
        const m = /^([^:\n]+):(\d+):(.*)$/.exec(line);
        if (!m) {
            continue; // 二进制命中（形如 file:Binary ...）等
        }
        const file = m[1].replace(/\\/g, '/');
        if (!isReviewable(file)) {
            continue; // third_party/build 等不进附录
        }
        const sym = symbols.find((s) => callPattern(s).test(m[3]));
        if (!sym) {
            continue;
        }
        const list = grouped.get(sym) ?? [];
        if (list.length < 200) {
            list.push({ file, line: Number(m[2]), text: m[3].slice(0, LINE_TRUNC) });
            grouped.set(sym, list);
        }
    }
    return grouped;
}

/** 读定义处上下文（±半径行），行号前缀对齐 */
function readContext(repo: string, file: string, line: number): string[] {
    try {
        const lines = fs.readFileSync(path.join(repo, file), 'utf8').split(/\r?\n/);
        const start = Math.max(1, line - DEF_CTX_RADIUS);
        const end = Math.min(lines.length, line + DEF_CTX_RADIUS);
        const width = String(end).length;
        const out: string[] = [];
        for (let i = start; i <= end; i++) {
            out.push(`  ${String(i).padStart(width)} | ${lines[i - 1]?.slice(0, LINE_TRUNC) ?? ''}`);
        }
        return out;
    } catch {
        return [];
    }
}

/** 组装单个符号的附录块；返回 [文本, 是否超预算] */
function renderSymbol(
    sym: string,
    kind: 'called' | 'modified',
    hits: Hit[] | undefined,
    diffFiles: Set<string>,
    repo: string,
    zh: boolean,
    remaining: number
): { text: string[]; overflow: boolean } {
    const text: string[] = [];
    const overflow = (): boolean => text.length >= remaining;
    const kindText = zh
        ? (kind === 'called'
            ? '本改动调用了它（定义在 diff 之外）'
            : '本改动修改了它，以下是其调用方')
        : (kind === 'called'
            ? 'called by this change (defined outside the diff)'
            : 'modified by this change; callers below');
    text.push(`- ${sym}()：${kindText}`);
    const defs = (hits ?? []).filter((h) => looksDef(h.text)).slice(0, MAX_DEFS_PER_SYMBOL);
    const calls = (hits ?? []).filter((h) => !looksDef(h.text) && !diffFiles.has(h.file));
    if (kind === 'called') {
        // 外部符号：附定义上下文；没有定义样命中（库函数/头文件声明）时退而附引用行
        if (defs.length === 0) {
            const refs = calls.slice(0, 2);
            for (const ref of refs) {
                if (overflow()) { break; }
                text.push(`  ${ref.file}:${ref.line}（引用，未找到定义）`);
            }
            if (refs.length === 0 && !overflow()) {
                text.push(zh ? '  工作区未搜到定义（可能是库函数/宏）' : '  no definition found in workspace');
            }
        }
        for (const def of defs) {
            if (overflow()) { break; }
            text.push(`  ${zh ? '定义' : 'defined'} ${def.file}:${def.line}`);
            for (const ctxLine of readContext(repo, def.file, def.line)) {
                if (overflow()) { break; }
                text.push(ctxLine);
            }
        }
    } else {
        // 被改函数：列出调用方（排除 diff 文件本身的内容，模型已看得到）
        const shown = calls.slice(0, MAX_CALLS_PER_SYMBOL);
        for (const call of shown) {
            if (overflow()) { break; }
            text.push(`  ${call.file}:${call.line}: ${call.text.trim()}`);
        }
        if (calls.length > shown.length && !overflow()) {
            text.push(zh ? `  （另有 ${calls.length - shown.length} 处调用略）` : `  (${calls.length - shown.length} more callers)`);
        }
        if (shown.length === 0 && !overflow()) {
            text.push(zh ? '  工作区内没有搜到调用点' : '  no callers found in workspace');
        }
    }
    return { text, overflow: text.length >= remaining };
}

/**
 * 构建调用关系附录。返回空串表示没有可附的内容（prompt 里不放空段）。
 */
export async function buildCallContext(repo: string, entries: DiffEntry[], language: string): Promise<string> {
    if (entries.length === 0) {
        return '';
    }
    const zh = language.startsWith('zh');
    const { called, modified } = extractSymbols(entries);
    // 按频次取前若干个
    const byFreq = (map: Map<string, number>, max: number): string[] =>
        [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([name]) => name);
    const symbols = [...byFreq(modified, MAX_MODIFIED), ...byFreq(called, MAX_CALLED)];
    if (symbols.length === 0) {
        return '';
    }

    const grouped = await grepSymbols(repo, symbols);
    const diffFiles = new Set(entries.map((e) => e.path.replace(/\\/g, '/')));

    const lines: string[] = [zh
        ? '【视野外调用关系（工作区文本搜索所得，仅供理解上下文，不要审查这些代码、不要对它们报问题）】'
        : '[Call context outside the diff (from workspace text search, for understanding only; do not review or report on these lines)]'];
    const budget = MAX_TOTAL_LINES - lines.length;
    let used = 0;
    let truncated = false;
    // 先被改函数（调用方 = 回归风险最相关的信息），再被调符号（定义参考）
    for (const kind of ['modified', 'called'] as const) {
        const map = kind === 'modified' ? modified : called;
        const order = byFreq(map, kind === 'modified' ? MAX_MODIFIED : MAX_CALLED);
        for (const sym of order) {
            const remaining = budget - used;
            if (remaining <= 2) { truncated = true; break; }
            const { text, overflow } = renderSymbol(
                sym, kind, grouped.get(sym), diffFiles, repo, zh, remaining
            );
            // 没有任何有用命中的符号不占篇幅
            if (text.length <= 1 && (grouped.get(sym)?.length ?? 0) === 0) {
                continue;
            }
            lines.push(...text);
            used += text.length;
            if (overflow) { truncated = true; break; }
        }
        if (truncated) { break; }
    }
    if (lines.length <= 1) {
        return '';
    }
    if (truncated) {
        lines.push(zh ? '（附录超出规模上限，已截断）' : '(call context truncated)');
    }
    return lines.join('\n');
}

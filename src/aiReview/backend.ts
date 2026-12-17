import * as fs from 'fs';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';
import { killProcessTree } from '../utils/proc';
import type { ReviewConfig } from './types';

/**
 * 后端：只依赖 `codebuddy` CLI（插件不内置任何 API Key 逻辑）。
 * 调用方式与旧版一致：`codebuddy -p <额外参数>`，**提示词走 stdin**
 * （提示词很长且含各种引号，走 stdin 可以完全避开命令行长度与转义问题）。
 */

/** CLI 可执行名候选 */
const CLI_NAMES = ['codebuddy', 'cbc'];

/**
 * Windows 下 Node 能直接 spawn 的扩展名。
 * 注意：npm 全局安装会在同一目录同时生成 `codebuddy`（bash shim，无扩展名）、
 * `codebuddy.cmd`、`codebuddy.ps1`；无扩展名那个只能由 git-bash 执行，
 * 直接 spawn 会 ENOENT —— 所以查找时必须优先带扩展名的 shim。
 * PATHEXT 里的 .vbs/.js/.wsf/.msc 之类要靠解释器，spawn 不了，因此用白名单而非 PATHEXT 全集。
 */
const WIN_SPAWNABLE_EXTS = ['.exe', '.cmd', '.bat', '.com'];

/** Windows 下该文件能否被直接 spawn（npm 生成的无扩展名 bash shim 不能） */
function isSpawnableOnWindows(file: string): boolean {
    const lower = file.toLowerCase();
    return WIN_SPAWNABLE_EXTS.some((ext) => lower.endsWith(ext));
}

/** 用户在设置里填了无扩展名的 shim 时，自动换成同目录可直接执行的兄弟文件 */
function withSpawnableExt(full: string): string {
    if (process.platform !== 'win32' || isSpawnableOnWindows(full)) {
        return full;
    }
    for (const ext of WIN_SPAWNABLE_EXTS) {
        const candidate = full + ext;
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return full;
}

/**
 * WSL interop 会把 Windows 的 PATH 原样带进 WSL，Windows 盘符默认挂在 /mnt/<盘>/ 下
 * （如 /mnt/c/Users/xxx/AppData/Roaming/npm）。从这些目录找到的 codebuddy 是 Windows 侧
 * 的 npm bash shim，它执行时需要 WSL 内有 node —— 没装就必然「127: exec: node: not found」。
 */
const WIN_MOUNT_RE = /^\/mnt\/[a-zA-Z](\/|$)/;

function isWindowsMount(p: string): boolean {
    return WIN_MOUNT_RE.test(p.replace(/\\/g, '/'));
}

let nodeAvailable: boolean | undefined;

/** 当前环境能否直接运行 node（WSL 未装 node 时为 false）；只缓存成功结果，
 * 环境修复（如 WSL 装完 node）后下一次调用即可重新探测，无需重载窗口 */
function isNodeAvailable(): boolean {
    if (nodeAvailable === true) {
        return true;
    }
    try {
        const r = spawnSync('node', ['--version'], { timeout: 5000, windowsHide: true });
        nodeAvailable = !r.error && r.status === 0;
    } catch {
        nodeAvailable = false;
    }
    return nodeAvailable;
}

/** 默认屏蔽的工具：提示词是自包含的，禁掉工具可避免交互式授权弹窗把审查卡死 */
export const DEFAULT_DENY_TOOLS = 'Bash,Write,Edit,Read,Glob,Grep,WebFetch,WebSearch';

export interface BackendInfo {
    /** 可用则为 CLI 路径，不可用为空 */
    cliPath: string;
    /** 展示用说明 */
    detail: string;
    available: boolean;
    /** 可用但有隐患时的提示（如 WSL 命中 Windows 侧 CLI，登录态/配置读不到）；状态面板展示 */
    warning?: string;
}

/** 在 PATH 中查找可执行文件（不依赖 shell，兼容 Windows 的 .cmd/.exe） */
function lookupOnPath(name: string): string | undefined {
    if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) {
        return fs.existsSync(name) ? withSpawnableExt(path.resolve(name)) : undefined;
    }
    let dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    // WSL 下把 Windows 侧目录（/mnt/c/...）排到最后：里面只有依赖 WSL 内 node 的
    // Windows shim，原生安装的 codebuddy / cbc 应当优先命中（找不到时才作兜底）。
    if (process.platform !== 'win32') {
        const mounted = dirs.filter(isWindowsMount);
        if (mounted.length > 0) {
            dirs = [...dirs.filter((d) => !isWindowsMount(d)), ...mounted];
        }
    }
    // Windows 先找能直接执行的 .exe/.cmd/.bat/.com：npm 全局安装会同时生成无扩展名的
    // bash shim（如 C:\Users\xxx\AppData\Roaming\npm\codebuddy），它只能由 git-bash 执行，
    // 直接 spawn 会 ENOENT。无扩展名只作最后兜底，且下面 resolveBackend 会再校验一次。
    const names = process.platform === 'win32'
        ? [...WIN_SPAWNABLE_EXTS.map((ext) => name + ext), name]
        : [name];
    for (const dir of dirs) {
        for (const candidate of names) {
            const full = path.join(dir, candidate);
            try {
                if (fs.statSync(full).isFile()) {
                    return full;
                }
            } catch {
                // 继续找
            }
        }
    }
    return undefined;
}

/** 定位 codebuddy CLI；找不到返回 undefined */
export function findCli(explicit = ''): string | undefined {
    if (explicit.trim()) {
        return lookupOnPath(explicit.trim());
    }
    for (const name of CLI_NAMES) {
        const found = lookupOnPath(name);
        if (found) {
            return found;
        }
    }
    return undefined;
}

/** 解析后端可用性（启动闸门之一） */
export function resolveBackend(cfg: ReviewConfig): BackendInfo {
    const cliPath = findCli(cfg.cliPath);
    if (!cliPath) {
        return {
            cliPath: '',
            available: false,
            detail: cfg.cliPath
                ? `设置里的 codebuddy 路径不存在：${cfg.cliPath}`
                : '未找到 codebuddy CLI（请先 npm install -g @tencent-ai/codebuddy-code）',
        };
    }
    if (process.platform === 'win32' && !isSpawnableOnWindows(cliPath)) {
        // 典型情况：找到了 npm 的 bash shim，Windows 下启动必失败
        return {
            cliPath: '',
            available: false,
            detail: `${path.basename(cliPath)} 是 npm 生成的 shell 脚本，Windows 下无法直接启动；`
                + `请设置 c-workflow-tools.aiReview.cliPath 为 ${cliPath}.cmd`,
        };
    }
    if (process.platform !== 'win32' && isWindowsMount(cliPath)) {
        // 典型情况：WSL 里经 interop PATH 找到的是 Windows 侧 npm 的 bash shim。
        // WSL 内没装 node 时 shim 必然报「127: node: not found」，直接拦下；
        // 有 node 时 shim "能跑"，但其登录态/配置存在 Windows 用户目录，WSL 内读不到，
        // 真正调用大概率失败 —— 不拦截（保持 0.1.14 起的可用性），但带警告让用户能看到根因。
        const hint = '请在 WSL 内原生安装：npm i -g @tencent-ai/codebuddy-code；'
            + '若安装后 which codebuddy 仍指向 /mnt/...，说明 WSL 的 npm 全局目录被配置到了'
            + ' Windows 侧（npm config get prefix 检查），改回 Linux 目录后重装';
        if (!isNodeAvailable()) {
            return {
                cliPath: '',
                available: false,
                detail: `WSL 内没有 node：找到的是 Windows 侧的 ${path.basename(cliPath)}`
                    + '（/mnt/... 下的 bash shim，执行依赖 WSL 内的 node）。' + hint
                    + '，或改在 Windows 环境下审查。',
            };
        }
        return {
            cliPath,
            available: true,
            detail: cliPath,
            warning: `找到的是 Windows 侧 CLI（${cliPath}）：其登录态/配置存在 Windows 用户目录，`
                + 'WSL 内读不到，审查大概率失败。' + hint,
        };
    }
    return { cliPath, available: true, detail: cliPath };
}

/**
 * Windows 下 .cmd/.bat 是批处理 shim，CreateProcess 无法直接执行，需要经 cmd.exe。
 * （这也是"假死"的根源：kill 掉 cmd.exe 后真正干活的 node 子进程还活着。）
 */
function wrapWindowsShim(command: string, args: string[]): { command: string; args: string[] } {
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
        return { command: process.env.COMSPEC ?? 'cmd.exe', args: ['/c', command, ...args] };
    }
    return { command, args };
}

/** 退出码 127 = shell「命令未找到」；典型是 WSL 里跑了 Windows shim 却没有 node，补一条可操作的提示 */
function exit127Hint(stderr: string): string {
    if (process.platform === 'win32' || !(stderr.includes('node') && stderr.includes('not found'))) {
        return '';
    }
    return '（127 = shell 未找到命令：当前环境缺少 node。若是 WSL，Windows 侧的 codebuddy shim'
        + '无法直接运行，需在 WSL 内安装 Node.js 并执行 npm i -g @tencent-ai/codebuddy-code）';
}

export interface CliCallResult {
    stdout: string;
    /** 已运行毫秒数 */
    elapsedMs: number;
}

/**
 * 调用 CLI 并把提示词写进 stdin。
 * 超时会结束整棵进程树（否则 cmd.exe 下的 node 会一直挂着）。
 */
export function callCli(cliPath: string, prompt: string, cfg: ReviewConfig): Promise<CliCallResult> {
    const args = ['-p'];
    // 审查固定用较快的模型（默认 deepseek-v4.1-flash）；cliArgs 里已带 --model 时以其为准
    if (cfg.model && !cfg.cliArgs.includes('--model')) {
        args.push('--model', cfg.model);
    }
    args.push(...cfg.cliArgs);
    const wrapped = wrapWindowsShim(cliPath, args);
    const timeoutMs = Math.max(5, cfg.timeoutSec) * 1000;
    const started = Date.now();

    return new Promise<CliCallResult>((resolve, reject) => {
        const child = spawn(wrapped.command, wrapped.args, {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;

        const settle = (action: () => void): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            action();
        };
        const timer = setTimeout(() => {
            timedOut = true;
            killProcessTree(child);
            settle(() => reject(new Error(`__TIMEOUT__ AI 调用超时（${cfg.timeoutSec}s）`)));
        }, timeoutMs);

        child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
        child.stderr.on('data', (d: Buffer) => {
            if (stderr.length < 16 * 1024) { stderr += d.toString('utf8'); }
        });
        child.on('error', (e: Error) => settle(() => reject(new Error(`无法启动 codebuddy CLI：${e.message}`
            + (process.platform === 'win32' && !isSpawnableOnWindows(cliPath)
                ? `（${path.basename(cliPath)} 是 shell 脚本，请改用 ${cliPath}.cmd）` : '')))));
        child.on('close', (code) => {
            settle(() => {
                const out = stdout.trim();
                if (out) {
                    resolve({ stdout: out, elapsedMs: Date.now() - started });
                    return;
                }
                const tail = stderr.trim().slice(-800);
                if (timedOut) {
                    reject(new Error('__TIMEOUT__ AI 调用超时'));
                    return;
                }
                reject(new Error(code === 0
                    ? 'codebuddy CLI 没有返回任何内容'
                    : `codebuddy CLI 退出码 ${code}：${tail || '无错误输出'}${exit127Hint(stderr)}`));
            });
        });

        // 提示词整段写进 stdin；写完关闭，CLI 才会开始处理
        if (child.stdin) {
            child.stdin.on('error', () => {
                // CLI 提前退出时写 stdin 会 EPIPE，属正常路径，错误由 close 分支处理
            });
            child.stdin.end(prompt, 'utf8');
        }
    });
}

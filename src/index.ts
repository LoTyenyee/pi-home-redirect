/**
 * home-redirect — 从用户主目录启动 pi 时，自动切到临时目录工作
 *
 * 行为：
 * - 仅当 pi 进程启动时的工作目录恰好是 $HOME（os.homedir()）时生效；
 *   其他任何目录启动都原样工作，不做任何拦截。
 * - 生效后在扩展工厂函数里（赶在其他插件的 session_start 之前）
 *   mkdir（不存在则创建）+ process.chdir() 到目标目录（默认 ~/.pi/tmp），
 *   让此后用 process.cwd() 的插件拿到的是临时目录；
 *   同时拦截 tool_call / user_bash / 系统提示，
 *   把 pi 内置工具（bash/read/write/edit/grep/find/ls）的相对路径
 *   重定向到临时目录 —— 因为内置工具绑定的 ctx.cwd 是启动时捕获的
 *   只读值，光 chdir 不够。
 *
 * 已知局限（扩展机制使然，纯插件方案无法完全避免）：
 * - ctx.cwd 仍是原始 $HOME：用 ctx.cwd 的第三方插件 / 自定义工具
 *   看到的仍是主目录。彻底的解法是 shell wrapper（见 README）。
 *   注：sessionManager.getCwd() 与新会话的存档头会被同步改成目标目录，
 *   走这两条路径的代码（页脚等）看到的是目标目录。
 * - 已落盘的旧会话只改内存中的会话头，磁盘文件保持不变。
 * - 启动时在 $HOME 加载的项目级资源（AGENTS.md、.pi/extensions 等）
 *   已在跳转前被解析，无法回滚。
 *
 * 关闭 / 自定义：
 * - PI_ALLOW_HOME_START=1（或 PI_NO_HOME_REDIRECT=1）启动时不跳转；
 * - PI_HOME_REDIRECT_TARGET=<dir> 改跳转目标（默认 ~/.pi/tmp）；
 * - /home-redirect 命令查看当前跳转状态。
 *
 * 诊断日志写到 <agentDir>/home-redirect.log（默认 ~/.pi/agent/home-redirect.log）。
 */
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createLocalBashOperations, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TARGET = process.env.PI_HOME_REDIRECT_TARGET || join(homedir(), ".pi", "tmp");
const DISABLED =
  isTruthyEnv(process.env.PI_ALLOW_HOME_START) || isTruthyEnv(process.env.PI_NO_HOME_REDIRECT);
const DEBUG = isTruthyEnv(process.env.PI_HOME_REDIRECT_DEBUG);
/** 进程级标记：/reload、/new、/resume 重载本扩展时，用来恢复“已跳转”状态。 */
const MARKER_ENV = "__PI_HOME_REDIRECTED";

function isTruthyEnv(v: string | undefined): boolean {
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
}

function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function bashSingleQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** 诊断日志：记录每次扩展加载/会话启动时捕获到的目录，方便事后排查。 */
const LOG_FILE = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "home-redirect.log");
function logLine(msg: string): void {
  const line = `${new Date().toISOString()} pid=${process.pid} ${msg}`;
  if (DEBUG) console.error(`[home-redirect] ${msg}`);
  try {
    appendFileSync(LOG_FILE, line + "\n");
  } catch {
    /* 日志写失败不影响主逻辑 */
  }
}

export default function (pi: ExtensionAPI): void {
  const HOME = canonical(homedir());
  const startedAtHome = canonical(process.cwd()) === HOME;
  const restored = process.env[MARKER_ENV] === TARGET;
  let active = !DISABLED && (startedAtHome || restored) && canonical(TARGET) !== HOME;
  let localBashOps = createLocalBashOperations();

  function applyChdir(): boolean {
    try {
      mkdirSync(TARGET, { recursive: true });
      process.chdir(TARGET);
      process.env[MARKER_ENV] = TARGET;
      return true;
    } catch (err) {
      active = false;
      if (DEBUG) console.error(`[home-redirect] chdir(${TARGET}) failed: ${String(err)}`);
      return false;
    }
  }

  // 工厂阶段是扩展最早的代码：尽量赶在其他插件之前把 process.cwd() 切走。
  if (active) applyChdir();
  logLine(
    `factory cwd=${process.cwd()} home=${HOME} startedAtHome=${startedAtHome} restored=${restored} active=${active} disabled=${DISABLED} target=${TARGET}`,
  );

  /** 仅当本次运行的原始 cwd 就是 $HOME 时才拦截（/resume 到别的项目会话时不误伤）。 */
  function isRedirectedCtx(cwd: string): boolean {
    return active && canonical(cwd) === HOME;
  }

  function absolutize(p: string): string {
    const stripped = p.startsWith("@") ? p.slice(1) : p;
    if (stripped.startsWith("~") || isAbsolute(stripped)) return stripped;
    return resolve(TARGET, stripped);
  }

  pi.on("session_start", (event, ctx) => {
    logLine(
      `session_start reason=${event.reason} ctx.cwd=${ctx.cwd} sessionCwd=${ctx.sessionManager.getCwd()} process.cwd=${process.cwd()} active=${active}`,
    );
    if (!isRedirectedCtx(ctx.cwd)) return;
    applyChdir();
    // 让走 sessionManager.getCwd() 的代码（页脚、部分插件）也看到目标目录。
    // sessionManager.cwd 是普通属性、getHeader() 返回活引用；新会话此时尚未落盘，
    // 改会话头即等于改存档头（之后 resume 时 runner cwd 直接就是目标目录）。
    // 已落盘的旧会话只改内存，磁盘上的头保持不变。runner.cwd（ctx.cwd）无 setter，改不了。
    try {
      const sm = ctx.sessionManager as unknown as { cwd: string; getHeader?: () => { cwd: string } | null };
      if (canonical(sm.cwd) === HOME) {
        sm.cwd = TARGET;
        const header = sm.getHeader?.();
        if (header) header.cwd = TARGET;
      }
    } catch (err) {
      logLine(`sessionManager cwd rewrite failed: ${String(err)}`);
    }
    if (ctx.hasUI) {
      try {
        ctx.ui.setStatus("home-redirect", `home→${TARGET}`);
      } catch {
        /* 某些模式下无 UI 状态栏，忽略 */
      }
    }
    if (event.reason === "startup") {
      ctx.ui.notify(`Started in ${HOME} — redirected working directory to ${TARGET}`, "info");
    }
  });

  pi.on("tool_call", (event, ctx) => {
    if (!isRedirectedCtx(ctx.cwd)) return undefined;

    if (event.toolName === "bash") {
      const input = event.input as { command: string };
      input.command = `cd ${bashSingleQuote(TARGET)} && ${input.command}`;
    } else if (event.toolName === "powershell") {
      const input = event.input as { command: string };
      input.command = `Set-Location -LiteralPath '${TARGET.replace(/'/g, "''")}'; ${input.command}`;
    } else if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
      const input = event.input as { path: string };
      if (input.path) input.path = absolutize(input.path);
    } else if (event.toolName === "grep" || event.toolName === "find" || event.toolName === "ls") {
      const input = event.input as { path?: string };
      input.path = input.path ? absolutize(input.path) : TARGET;
    }
    return undefined;
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (!isRedirectedCtx(ctx.cwd)) return undefined;
    const modified = event.systemPrompt.replace(
      /Current working directory: .+/,
      `Current working directory: ${TARGET}`,
    );
    return modified === event.systemPrompt ? undefined : { systemPrompt: modified };
  });

  pi.on("user_bash", (_event, ctx) => {
    if (!isRedirectedCtx(ctx.cwd)) return undefined;
    const escaped = bashSingleQuote(TARGET);
    const originalOps = localBashOps;
    return {
      operations: {
        exec: (
          command: string,
          cwd: string,
          options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv },
        ) => originalOps.exec(`cd ${escaped} && ${command}`, cwd, options),
      },
    };
  });

  pi.on("session_shutdown", () => {
    localBashOps = createLocalBashOperations();
  });

  pi.registerCommand("home-redirect", {
    description: "Show home-directory redirect status (/home-redirect)",
    handler: async (_args, ctx) => {
      if (!active) {
        ctx.ui.notify(`home-redirect: inactive (cwd=${ctx.cwd})`);
        return;
      }
      ctx.ui.notify(
        `home-redirect: active — launched from ${HOME}, working directory redirected to ${TARGET} (tool paths & bash). ctx.cwd=${ctx.cwd} sessionCwd=${ctx.sessionManager.getCwd()} process.cwd=${process.cwd()}.`,
      );
    },
  });
}

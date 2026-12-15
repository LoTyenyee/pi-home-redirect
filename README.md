# pi-home-redirect

在主目录（`$HOME`）里启动 pi 时，自动把工作目录切到临时目录 `~/.pi/tmp`（不存在会自动创建），避免某些插件在主目录下扫描或折腾文件。在其他任何目录启动，行为和没装这个扩展一样。

## 为什么需要它

终端打开后默认就在主目录，直接敲 `pi` 就启动了。这时 pi 的工作目录是整个主目录，有些插件（比如会在当前目录里扫描项目、找 git 仓库、建缓存的）就会在 `$HOME` 下工作：范围太大、太杂，容易慢或者出问题。临时目录干净、空，拿来当 pi 的工作区正合适。

实际效果：

| 启动 pi 时的目录 | 实际工作目录 |
|---|---|
| `$HOME`（主目录） | `~/.pi/tmp`（或 `PI_HOME_REDIRECT_TARGET` 指定的目录） |
| 其他任何目录 | 不变 |

## 安装

前提：本机已经装好 [pi](https://pi.dev)，命令行能直接运行 `pi`。

### 方法一：克隆后用 `pi install` 安装（推荐）

```bash
git clone https://github.com/LoTyenyee/pi-home-redirect.git
pi install /path/to/pi-home-redirect
```

把 `/path/to/pi-home-redirect` 换成你 clone 下来的实际路径。

### 方法二：只复制单个文件

不想用包管理的话，把 `src/index.ts` 复制为全局扩展即可：

```bash
cp src/index.ts ~/.pi/agent/extensions/00-home-redirect.ts
```

在已经开着的 pi 里输入 `/reload`，或重启 pi，扩展生效。

### 卸载

方法一安装的，用安装时的同一路径移除（在设置里删掉这条记录）：

```bash
pi remove /path/to/pi-home-redirect
```

方法二就是删掉复制过去的那个文件、再 `/reload`（或重启）。

## 用法

装好后什么都不用配：在主目录里启动 `pi`，工作目录会自动变成 `~/.pi/tmp`，第一次启动时会弹一条提示，页脚状态栏也会显示正在跳转。

两个环境变量可调：

| 变量 | 作用 |
|---|---|
| `PI_ALLOW_HOME_START=1` | 本次启动不跳转，就在主目录里运行（别名 `PI_NO_HOME_REDIRECT=1` 同样有效） |
| `PI_HOME_REDIRECT_TARGET=<目录>` | 改跳转目标目录，默认 `~/.pi/tmp` |

例如：

```bash
PI_ALLOW_HOME_START=1 pi                          # 这次要在主目录里干活
PI_HOME_REDIRECT_TARGET=/tmp/my-scratch pi       # 换一个临时目录
```

会话里输入 `/home-redirect` 可以查看当前状态：启动目录、目标目录，以及 `ctx.cwd`、`sessionCwd`、`process.cwd` 三个值分别是什么。排查问题时每次启动的诊断日志会写到 `~/.pi/agent/home-redirect.log`。

注意：所有从主目录启动的 pi 会话共用同一个目标目录（默认 `~/.pi/tmp`）。这是一个临时工作区，会话文件本身各存在各的目录里，但你在里面建的文件是共享的——别在里面放互相冲突的东西。

## 它是怎么工作的

pi 在启动早期就把工作目录固定下来了，后面加载扩展时已经改不了它记录的那个值（`ctx.cwd`）。所以这个扩展做了三件事来尽量绕开这个限制：

1. 在扩展加载的最早期（其他扩展的 `session_start` 还没跑之前），发现启动目录是 `$HOME` 就先建好目标目录并 `chdir` 过去。之后用 `process.cwd()` 取目录的插件，拿到的都是目标目录；
2. 拦截内置工具的调用：启动时绑定的工作目录改不了，那就把 `bash` 命令加上 `cd` 前缀，把相对路径的 `read`/`write`/`edit`/`grep`/`find`/`ls` 参数改成目标目录下的绝对路径，`!` 手动命令和给模型的系统提示也同样处理；
3. 把会话管理器记录的目录、对应的默认会话目录（`sessionDir`）和新会话的存档头同步改成目标目录，这样页脚等显示的地方、`/resume` 的 `All` 列表和 `Current Folder`、以及日后恢复这个会话时，看到的都是目标目录；新会话也保存在目标目录对应的默认 session 目录里。已经落盘的旧会话继续保留原来的存档文件位置，只同步运行时的目录信息。

## 已知局限

- 直接读 `ctx.cwd` 的第三方插件或工具，看到的仍然是主目录——这个值 pi 设成只读了，扩展改不了。如果你那个有问题的插件恰好属于这类，用下面的 shell 包装函数代替它（在 pi 启动前先切换目录，效果最彻底，二选一即可，不要同时用）：

  ```sh
  pi() {
    if [ "$PWD" = "$HOME" ]; then
      mkdir -p "$HOME/.pi/tmp"
      (cd "$HOME/.pi/tmp" && command pi "$@")
    else
      command pi "$@"
    fi
  }
  ```

- 主目录里的 `AGENTS.md`、`.pi/` 等项目资源在扩展运行之前就已经被加载，跳转不会回滚这一步。
- 已经存盘的旧会话，磁盘上记录的目录保持不变（只是运行时页脚等显示会指向目标目录）；新会话的存档从一开始就是目标目录。

## License

MIT

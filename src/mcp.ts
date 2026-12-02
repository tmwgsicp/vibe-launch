// MCP server：把部署能力暴露给 Claude Code / Cursor / Codex 等 AI 工具
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, saveConfig, addProject } from "./core/config.js";
import { deploy } from "./core/deploy.js";
import { restart } from "./core/restart.js";
import { status } from "./core/status.js";
import { onboard } from "./core/onboard.js";
import { setupGit } from "./core/setup-git.js";
import { getHistory } from "./core/history.js";
import { readOps } from "./core/oplog.js";
import { doctor, installDocker } from "./core/doctor.js";
import { applyProxy, setupProxy, addCert } from "./core/proxy.js";
import { lintConfig } from "./core/lint.js";
import { listZones, listRecords, pointRecord } from "./core/dns.js";
import { advise } from "./core/advise.js";
import { preDeploy } from "./core/predeploy.js";
import { checkExposure } from "./core/portcheck.js";
import { getServerStats } from "./core/serverstats.js";
import { listContainers, getContainerLogs } from "./core/containers.js";
import { enableSshPool, runOnServer } from "./core/ssh.js";
import { suggestDeploy } from "./core/scaffold.js";
import { dockerExecCmd } from "./core/run.js";
import { pushCode } from "./core/push.js";
import { VERSION } from "./version.js";

function text(obj: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] };
}

export async function startMcp() {
  enableSshPool(); // 长驻进程：复用 SSH 连接
  const server = new McpServer({ name: "vibe-launch", version: VERSION });

  server.tool(
    "list_projects",
    "列出所有可部署的项目和服务器（清单）",
    async () => text({ servers: loadConfig().servers, projects: loadConfig().projects })
  );

  server.tool(
    "deploy_project",
    "部署指定项目：SSH 到它所在服务器，（有配则先跑 preDeploy 钩子）跑部署命令、（postDeploy 钩子）再做健康检查。返回成功与否、输出、钩子结果、git 版本、健康检查结果。dryRun=true 时只返回编排计划、不实际执行。",
    {
      project: z.string().describe("项目名，见 list_projects"),
      dryRun: z.boolean().optional().describe("只返回执行计划（含 pre/postDeploy 钩子），不在服务器上跑任何命令"),
    },
    async ({ project, dryRun }) => {
      const r = await deploy(loadConfig(), project, { dryRun });
      return { ...text(r), isError: !r.success };
    }
  );

  server.tool(
    "restart_project",
    "重启项目配置的容器（docker restart）再做健康检查。只重启、不拉代码、不构建 —— 幂等安全。用于容器假死、改了 .env/配置要重新加载。only 可只重启子集（如 poller 改动只重 worker）。返回每个容器的重启结果 + 健康检查。",
    {
      project: z.string().describe("项目名，见 list_projects"),
      only: z.array(z.string()).optional().describe("只重启这些容器（须是项目 containers 的子集），省略则全部"),
    },
    async ({ project, only }) => {
      const r = await restart(loadConfig(), project, { only });
      return { ...text(r), isError: !r.success };
    }
  );

  server.tool(
    "get_status",
    "看项目当前状态：git 版本 + 容器状态 + 健康检查。省略 project 则看全部。",
    { project: z.string().optional().describe("项目名；省略看全部") },
    async ({ project }) => {
      const c = loadConfig();
      const names = project ? [project] : Object.keys(c.projects);
      const out = [];
      for (const n of names) out.push(await status(c, n));
      return text(out);
    }
  );

  server.tool(
    "add_project",
    "登记一个部署项目：部署到哪台服务器、用什么命令部署、容器名、健康检查 URL。",
    {
      name: z.string().describe("项目名"),
      server: z.string().describe("部署到哪台服务器的别名（需先 onboard_server）"),
      deploy: z.string().describe("部署命令（服务器上跑），如 'git pull && docker restart x'"),
      dir: z.string().optional().describe("服务器上的工作目录"),
      containers: z.array(z.string()).optional().describe("容器名列表"),
      health: z.array(z.string()).optional().describe("健康检查 URL 列表"),
    },
    async ({ name, ...proj }) => {
      const c = loadConfig();
      addProject(c, name, proj);
      const path = saveConfig(c);
      return text({ ok: true, name, path });
    }
  );

  server.tool(
    "onboard_server",
    "接入一台新服务器：自动把本地公钥装上去（之后免密 SSH）+ 可选创建部署用户 + 写进清单。",
    {
      alias: z.string().describe("给服务器起的别名"),
      host: z.string().describe("IP/域名"),
      user: z.string().default("root").describe("初次登录用户"),
      password: z.string().optional().describe("初次登录密码（一次性装公钥用；不填则用现有 key）"),
      port: z.number().optional().describe("SSH 端口，默认 22"),
      deployUser: z.string().optional().describe("顺便创建的专用部署用户"),
      auth: z.enum(["key", "password"]).optional().describe("认证方式：key=装钥匙免密(推荐)，password=存密码"),
      note: z.string().optional().describe("备注，如 海外/国内"),
    },
    async (args) => {
      const r = await onboard(args);
      return { ...text(r), isError: !r.success };
    }
  );

  server.tool(
    "setup_git",
    "把项目目录在服务器上转成 git checkout：装 git + 生成专用 deploy key + 用本地 gh 把 key 加到 GitHub 仓库(只读) + 配好免密拉取。之后该项目就能 git pull 部署。需要项目已配 dir，且本地 gh 已登录。",
    {
      project: z.string().describe("项目名（需先 add_project 且配了 dir）"),
      repo: z.string().describe("GitHub 仓库：owner/repo 或完整 git URL"),
      branch: z.string().optional().describe("分支，默认 main"),
      adopt: z
        .boolean()
        .optional()
        .describe("目录非空且非 git 时先备份再转换（用仓库覆盖被跟踪文件，保留 .env/.output 等未跟踪文件）"),
      token: z
        .string()
        .optional()
        .describe("GitHub PAT（替代 gh；需 repo / Administration:write 权限。也可设环境变量 GITHUB_TOKEN）"),
    },
    async ({ project, repo, branch, adopt, token }) => {
      const r = await setupGit(loadConfig(), { project, repo, branch, adopt, token });
      return { ...text(r), isError: !r.success };
    }
  );

  // ── 只读诊断工具：让 AI 看见操作台能看到的数据，形成"部署→查健康→读日志→决策"闭环 ──
  server.tool(
    "get_logs",
    "拉某容器的日志尾部（只读）。健康检查失败、容器异常时用它定位原因。",
    {
      server: z.string().describe("服务器别名，见 list_projects"),
      container: z.string().describe("容器名"),
      tail: z.number().optional().describe("行数，默认 200，最多 2000"),
    },
    async ({ server, container, tail }) => {
      try { return text(await getContainerLogs(loadConfig(), server, container, tail ?? 200)); }
      catch (e) { return { ...text({ error: (e as Error).message }), isError: true }; }
    }
  );

  server.tool(
    "preview_deploy",
    "部署前预览：列出本次部署将拉取的新提交（git fetch 后比对，只读、不动工作区）。决定要不要部署前用。",
    { project: z.string().describe("项目名，见 list_projects") },
    async ({ project }) => {
      try { return text(await preDeploy(loadConfig(), project)); }
      catch (e) { return { ...text({ error: (e as Error).message }), isError: true }; }
    }
  );

  server.tool(
    "get_history",
    "看部署 / 回滚历史（只读）。省略 project 看全部。",
    {
      project: z.string().optional().describe("项目名；省略看全部"),
      limit: z.number().optional().describe("条数，默认 20"),
    },
    async ({ project, limit }) => text(getHistory(project, limit ?? 20))
  );

  server.tool(
    "get_server_stats",
    "看服务器实时指标：CPU / 内存 / 磁盘 / 负载 / 容器数 / 运行时长（只读，一次 SSH 采集）。",
    { server: z.string().describe("服务器别名") },
    async ({ server }) => {
      const c = loadConfig();
      if (!c.servers[server]) return { ...text({ error: `服务器 ${server} 不存在` }), isError: true };
      return text(await getServerStats(c.servers[server]));
    }
  );

  server.tool(
    "list_containers",
    "列出服务器上全部容器（含已停止），看状态 / 镜像（只读）。",
    { server: z.string().describe("服务器别名") },
    async ({ server }) => {
      try { return text(await listContainers(loadConfig(), server)); }
      catch (e) { return { ...text({ error: (e as Error).message }), isError: true }; }
    }
  );

  server.tool(
    "check_ports",
    "检测服务器上的数据库端口（PG / Redis / MySQL / Mongo / SQL Server）是否暴露公网（只读诊断，含针对性关闭指引）。",
    { server: z.string().describe("服务器别名") },
    async ({ server }) => {
      try { return text(await checkExposure(loadConfig(), server)); }
      catch (e) { return { ...text({ error: (e as Error).message }), isError: true }; }
    }
  );

  server.tool(
    "check_network",
    "服务器体检（只读）：system 段给内存健康（swappiness 实际生效值、内存/IO 压力 PSI、有无 earlyoom 兜底）及发现的问题——机器变慢/卡死/抓取频繁超时先看这里；" +
      "另探 Docker Hub / GitHub / Caddy / npm / PyPI 的可达性（HTTP 码 + 耗时 + 失败原因）+ DNS + docker 版本 + 现有镜像。" +
      "部署失败 / git pull 卡住 / docker pull 慢时，用它判断是网络/DNS/证书/被墙哪种问题，而不是瞎猜。" +
      "reason 会说清：DNS 解析失败 / 连接超时(被墙) / CA 证书缺失 等。",
    { server: z.string().describe("服务器别名，见 list_projects") },
    async ({ server }) => {
      try { return text(await doctor(loadConfig(), server)); }
      catch (e) { return { ...text({ error: (e as Error).message }), isError: true }; }
    }
  );

  server.tool(
    "install_docker",
    "给服务器装 Docker（含 compose 插件），已装则直接返回版本。download.docker.com 不通（国内常见）会自动改用阿里云 docker-ce 源。" +
      "会改系统包源、装系统包 —— 调用前先向用户确认。",
    {
      server: z.string().describe("服务器别名"),
      mirror: z.enum(["auto", "official", "aliyun"]).optional().describe("安装源，默认 auto（自动判断）"),
    },
    async ({ server, mirror }) => {
      const r = await installDocker(loadConfig(), server, { mirror });
      return { ...text(r), isError: !r.success };
    }
  );

  server.tool(
    "apply_proxy",
    "给项目配域名反代并生效（HTTPS）。自动按服务器现状选：已有 1Panel OpenResty 就写进它的 conf.d（不抢端口），否则用 Caddy（需先 setup_proxy）。" +
      "传 domain/upstream/cert 会先存进项目配置再生效；cert 是 add_cert 存过的证书名（Cloudflare 源站证书走这个；1Panel 机器开 HTTPS 必填）。" +
      "写入前会校验配置，失败自动回滚、不影响已有站点。",
    {
      project: z.string().describe("项目名，见 list_projects"),
      domain: z.string().optional().describe("对外域名，多个用空格分隔"),
      upstream: z.string().optional().describe("上游 host:port，如 127.0.0.1:8000"),
      cert: z.string().optional().describe("证书名（vl proxy cert add 存的）"),
      tls: z.boolean().optional().describe("false 则只走 http"),
    },
    async ({ project, domain, upstream, cert, tls }) => {
      const c = loadConfig();
      if (domain || upstream || cert !== undefined || tls !== undefined) {
        const p = c.projects[project];
        if (!p) return { ...text({ error: `项目不存在：${project}` }), isError: true };
        const cur = p.proxy;
        const d = domain || cur?.domain;
        if (!d) return { ...text({ error: "项目还没有 proxy 配置，需要传 domain" }), isError: true };
        p.proxy = { ...cur, domain: d, upstream: upstream || cur?.upstream || "127.0.0.1:8000", tls: tls ?? cur?.tls, cert: cert ?? cur?.cert };
        saveConfig(c);
      }
      const r = await applyProxy(loadConfig(), project);
      return { ...text(r), isError: !r.success };
    }
  );

  server.tool(
    "setup_proxy",
    "准备服务器的反代（每台一次）：已有 1Panel OpenResty 只做识别、不装任何东西；否则装 Caddy 并接好线。" +
      "80/443 被别的程序占用时直接报错、不安装。裸机会装系统包 —— 调用前先向用户确认。",
    { server: z.string().describe("服务器别名") },
    async ({ server }) => {
      const r = await setupProxy(loadConfig(), server);
      return { ...text(r), isError: !r.success };
    }
  );

  server.tool(
    "add_cert",
    "把证书（如 Cloudflare 源站证书）存到服务器，之后 apply_proxy 的 cert 传这个名字。" +
      "来源二选一：用户本机的证书/私钥文件路径（certFile + keyFile），或服务器上已有的证书目录（fromDir，含 fullchain.pem + privkey.pem，如 1Panel 站点的 ssl 目录）。" +
      "私钥只写进服务器文件，不回显、不进日志；不要把私钥内容读进对话。",
    {
      server: z.string().describe("服务器别名"),
      name: z.string().describe("证书名，只允许字母数字 . _ -，如 my-origin"),
      certFile: z.string().optional().describe("本机证书文件路径（如 origin.pem）"),
      keyFile: z.string().optional().describe("本机私钥文件路径（如 origin.key）"),
      fromDir: z.string().optional().describe("服务器上已有证书目录的绝对路径"),
    },
    async ({ server, name, certFile, keyFile, fromDir }) => {
      if (!fromDir && !(certFile && keyFile))
        return { ...text({ error: "需要 certFile + keyFile，或 fromDir" }), isError: true };
      const r = await addCert(loadConfig(), server, name, { certFile, keyFile, fromDir });
      return { ...text(r), isError: !r.success };
    }
  );

  server.tool(
    "dns_list",
    "查看 Cloudflare 域名（只读）：不传 zone 列出令牌能管理的域名；传 zone（如 example.com）列出它的全部 DNS 记录（类型/名称/内容/是否代理）。",
    { zone: z.string().optional().describe("根域名，如 example.com") },
    async ({ zone }) => {
      try {
        return text(zone ? await listRecords(zone) : await listZones());
      } catch (e) {
        return { ...text({ error: (e as Error).message }), isError: true };
      }
    }
  );

  server.tool(
    "dns_point",
    "把域名的 A 记录指向一台服务器（已登记的服务器别名或 IPv4）：已有则改、没有则建，默认开 Cloudflare 代理。" +
      "域名开了代理时切换立刻生效、线上流量马上走新机器 —— 正式修改前先 dryRun=true 给用户看改动并得到确认。改回旧 IP 即回滚。",
    {
      name: z.string().describe("完整域名，如 app.example.com"),
      target: z.string().describe("服务器别名或 IPv4"),
      proxied: z.boolean().optional().describe("是否开 Cloudflare 代理，默认 true"),
      dryRun: z.boolean().optional().describe("只返回会怎么改，不动"),
    },
    async ({ name, target, proxied, dryRun }) => {
      const r = await pointRecord(loadConfig(), name, target, { proxied, dryRun });
      return { ...text(r), isError: !r.success };
    }
  );

  server.tool(
    "get_advisories",
    "看当前建议（只读）：从监测/配置发现的问题 + 对应怎么办 —— 磁盘满/Swap 高/健康检查失败/容器崩溃循环/配置错等，每条带解法和可执行动作(看日志/部署/体检/排查命令)。巡检、排障时用它一眼看全'有什么问题 + 该怎么办'。",
    {},
    async () => text(advise(loadConfig()))
  );

  server.tool(
    "check_config",
    "清单 lint（只读，本地）：扫配置常见错误 —— Windows 路径 dir（git-bash 转换坑）、占位/空 deploy、连不上的 server（缺 auth）、frontend/envFile 路径问题等。登记项目后、部署前用它自查配置。",
    {},
    async () => text(lintConfig(loadConfig()))
  );

  server.tool(
    "get_oplog",
    "看操作日志（只读，全量审计流）：deploy / restart / rollback / env-set / run / proxy / 接入 / 删容器 等所有改动型操作的留痕（时间、动作、目标、成败、摘要）。" +
      "比 get_history 更全（get_history 只有部署/回滚）。排查'谁在什么时候改了什么导致现在的状态'时用。",
    {
      target: z.string().optional().describe("只看某项目/服务器；省略看全部"),
      limit: z.number().optional().describe("条数，默认 40"),
    },
    async ({ target, limit }) => text(readOps(limit ?? 40, target))
  );

  server.tool(
    "suggest_deploy",
    "探测服务器上某目录的项目类型（VitePress / Nuxt / Next / Python / Node / 静态），返回推荐的「壳子」部署命令 + 端口 + 健康检查 + 注意事项。部署新项目前先用它拿起点，可改后传给 add_project。基础镜像复用，不 docker build/拉镜像。",
    {
      server: z.string().describe("服务器别名"),
      dir: z.string().describe("服务器上的项目目录（已 clone/setup-git）"),
      name: z.string().optional().describe("项目/容器名，默认 app"),
      port: z.number().optional().describe("对外端口，默认 8080"),
    },
    async ({ server, dir, name, port }) => {
      const c = loadConfig();
      if (!c.servers[server]) return { ...text({ error: `服务器 ${server} 不存在` }), isError: true };
      try { return text(await suggestDeploy(c, server, dir, name || "app", port || 8080)); }
      catch (e) { return { ...text({ error: (e as Error).message }), isError: true }; }
    }
  );

  server.tool(
    "push_code",
    "把本地代码文件夹上传到项目的服务器目录（sftp，不用 git）。给不用 git/GitHub 的项目：AI 写好本地代码，用它推上服务器，之后 deploy_project 起服务。" +
      "自动跳过 node_modules/.git/dist 等（服务器上由部署命令重装依赖）。localDir 不填则用项目 localSource 或当前目录。" +
      "有副作用（覆盖服务器上同名文件），确认目的后再用。",
    {
      project: z.string().describe("项目名（需已配 dir 工作目录）"),
      localDir: z.string().optional().describe("本地代码目录，不填则用项目 localSource 或当前目录"),
    },
    async ({ project, localDir }) => {
      const r = await pushCode(loadConfig(), project, localDir);
      return { ...text(r), isError: !r.success };
    }
  );

  // ── 万能原语：在服务器上跑任意命令 ──
  // AI 原生的关键。结构化动词覆盖常见安全操作，但部署的长尾（探测环境 / 构建 / 起容器 /
  // 排障 / 改配置）千变万化，不可能都预设成工具。给 AI 一个直接执行命令的原语，它就能
  // 像人一样灵活把项目部署起来，而不是被死板的预设框住。强大且有副作用，AI 应按需谨慎用。
  server.tool(
    "run_command",
    "在指定服务器上执行任意 shell 命令，返回 stdout/stderr/退出码。这是灵活部署的万能原语：" +
      "探测环境(docker ps/inspect、ls、检查端口)、构建、起/改容器、看配置、排障等结构化工具没覆盖的，都用它。" +
      "带 container 则自动 docker exec 进容器跑（DB 迁移 / psql / redis-cli）。" +
      "有副作用、权限大，请明确目的后再用；只读探测随意，破坏性操作(删除/重启线上/迁移)要谨慎。",
    {
      server: z.string().describe("服务器别名，见 list_projects"),
      command: z.string().describe("要执行的 shell 命令（带 container 时是容器内执行的命令）"),
      container: z.string().optional().describe("容器名：填了就 docker exec 进该容器跑 command"),
      cwd: z.string().optional().describe("工作目录（容器模式下为容器内 -w 目录）"),
      timeout: z.number().optional().describe("超时秒数，默认 120；构建类可调大，最多 600"),
    },
    async ({ server, command, container, cwd, timeout }) => {
      const c = loadConfig();
      if (!c.servers[server]) return { ...text({ error: `服务器 ${server} 不存在` }), isError: true };
      const tmo = Math.min(600, Math.max(1, timeout ?? 120)) * 1000;
      try {
        const effective = container ? dockerExecCmd(container, command, cwd) : command;
        const r = await runOnServer(c.servers[server], effective, container ? undefined : cwd, tmo);
        return { ...text({ code: r.code, stdout: r.stdout, stderr: r.stderr }), isError: r.code !== 0 };
      } catch (e) {
        return { ...text({ error: (e as Error).message }), isError: true };
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("vibe-launch MCP server 已启动 (stdio)");
}

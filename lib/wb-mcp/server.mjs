/**
 * wb-mcp · server 组装（dt_xbobex · dt_eaxp4w A段公开化改造）
 * ------------------------------------------------
 * 用官方 @modelcontextprotocol/sdk 组装 stdio MCP server：
 *   - 6 域 tool（readonly profile 只注册 wb_query）
 *   - tools/call 全部过串行队列（防 dev_tasks 打勾竞态）
 *   - confirm 写门（写动词命令须 confirm:true）
 *   - spawn 子进程执行 wb-cli，输出 strip ANSI + 8KB 截断
 *   - 全部 --yes（wb-cli 交互提示在 MCP 场景无法应答）
 *
 * 复用关系：零侵入 wb-cli——spawn scripts/wb-cli.mjs 子进程，
 * 与人敲命令完全同路径（switch 11 命令 + registry cmd-* 族全覆盖）。
 *
 * v5.6.0 公开化：
 *   - pickNode 改 process.execPath——任意机器 clone 即用，不再硬编码本机受管 node
 *   - tools/call 支持 args 数组——长文原样传 argv，不再被空白切分
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import * as os from 'node:os';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { runQueued } from './queue.mjs';
import { humanize } from './humanize.mjs';
import {
  DOMAIN_DESC,
  DOMAIN_TIMEOUT,
  TIMEOUT_WRITE,
  LOCAL_FILE_TOOLS,
  buildToolDefs,
  commonInputSchema,
  isWriteCommand,
  domainOf,
  toArgv,
  displayOf,
  splitCommandString,
  WRITE_TOOL_SPECS,
  specToInputSchema,
  specDescription,
  buildSpecArgv,
} from './tools.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(__dirname, '..', '..');
const WB_CLI = resolve(ROOT, 'scripts', 'wb-cli.mjs');

/**
 * node 探测链（B段 FR-4）：env WB_NODE → process.execPath → PATH node。
 * 逐级 spawnSync --version 验证可用性；全失败返回 null（不阻断启动，
 * spawn error 路径给三层排查指引）。结果进程内缓存，避免每次 spawn 前重复探测。
 */
export function resolveNode({ refresh = false } = {}) {
  if (!refresh && _nodeCache) return _nodeCache;
  const candidates = [
    { v: process.env.WB_NODE, src: 'env WB_NODE' },
    { v: process.execPath, src: 'process.execPath' },
    { v: 'node', src: 'PATH' },
  ];
  let picked = null;
  for (const c of candidates) {
    if (!c.v) continue;
    if (c.src !== 'PATH' && !existsSync(c.v)) continue;
    // PATH 兜底命中 = execPath 异常的降级信号（正常情况 execPath 恒命中在前）
    if (nodeWorks(c.v)) { picked = { node: c.v, source: c.src, degraded: c.src === 'PATH' }; break; }
  }
  _nodeCache = picked || { node: null, source: 'none', degraded: false };
  return _nodeCache;
}

/** 兼容旧名：execWbCli 内部取当前生效 node（探测链缓存，兜底 execPath） */
function pickNode() {
  return resolveNode().node || process.execPath;
}

/** node 可用性验证（--version 探测，5s 超时） */
function nodeWorks(p) {
  try {
    const r = spawnSync(p, ['--version'], { timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

let _nodeCache = null;

/** strip ANSI 转义码 */
export function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

/**
 * 单次返回上限（C段 FR-7 起 8KB；2026-09-28 结构性修复改可配置）。
 * WB_MAX_OUT 环境变量可调（字符数）；未设置或非法值回落 8192，缺省行为与历史版本一致。
 * 调大的代价：更多 token 进入模型上下文、长输出延迟上升——按需使用。
 */
const MAX_OUT = (() => {
  const n = Number(process.env.WB_MAX_OUT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 8 * 1024;
})();

/**
 * spawn 执行 wb-cli 命令并收集输出（A段 FR-3：stdout/stderr 分池，不合并——
 * stderr 仅作诊断进 MCP 日志，返回正文恒为 wb-cli stdout）。
 * @param {string|string[]} command 命令串或 argv 数组（数组原样传，不切分——长文安全）
 * @param {object} [opts]
 * @param {boolean} [opts.json=true] D段修复：重试关 --json 用此开关——
 *   不得在 handler 对 argv 做 slice（会误删最后一个用户参数，A段遗留 bug 实锤）
 * @returns {Promise<{code:number, out:string, err:string}>}
 */
export function execWbCli(command, opts = {}) {
  return new Promise((resolveP) => {
    const node = pickNode();
    // 数组原样作为 argv（args 形态），字符串按 shell 引号规则切分（command 形态）
    const base = Array.isArray(command)
      ? command.map((a) => String(a))
      : splitCommandString(String(command || ''));
    const argv = [WB_CLI, ...base, '--yes', ...(opts.json === false ? [] : ['--json'])];
    // P3 修复（20261019）：远程模式下客户端 key 跟随请求下传——
    // wb-cli 以调用者自己的 key 落库，域级 scope 在 MCP 场景同样生效（容器 env 仅兜底）
    const child = spawn(node, argv, {
      cwd: ROOT,
      env: {
        ...process.env,
        // 记录流统一流水（2026-11-28）：经 MCP 壳调起来的录入标成「MCP」（容器 env 没设时兜底；网关审计头同理）
        WB_VIA: process.env.WB_VIA || 'mcp',
        ...(opts.clientKey ? { WB_API_KEY: opts.clientKey } : {}),
      },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      const secs = Math.round((opts.timeoutMs || 30000) / 1000);
      const maybe = opts.mayHaveWritten
        ? '⏱ 超时但命令可能已部分执行——请用对应 list/show 命令核对实际写入结果（如 todo list --limit 5）'
        : '如需更长耗时请拆批或走异步任务通道（P1 FR-5 骨架）';
      resolveP({ code: 124, out, err: `${err ? `${err}\n` : ''}[wb-mcp] 执行超时（${secs}s，档位 ${opts.timeoutLabel || 'default'}），进程已终止。${maybe}` });
    }, opts.timeoutMs || 30000);
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => {
      clearTimeout(timer);
      // B段 FR-4：spawn 失败不再裸文本——结构化错误附 node/key/网络 三层排查指引，
      // 放 out（JSON 正文）供 handler isError:true 透传，err 通道同步进日志。
      const { node: n, source: ns } = resolveNode();
      const guidance = [
        `node 路径：当前生效「${n || '探测全部失败'}」（来源 ${ns}）；异常时用 env WB_NODE 指向正确的 node 可执行文件后重启`,
        'key：确认 WB_PROFILE 对应 profile 的 wbk_ key 已配置（~/.workbuddy/agents/<profile>.env）；缺 key 到 liflow.cn/settings/ 站长密码自助签发',
        '网络：检查到 api.liflow.cn 的连通性，或用 WB_GATEWAY_URL 指向可达网关；也可运行 wb-cli doctor 一步定位',
      ];
      resolveP({
        code: 1,
        out: JSON.stringify({ success: false, error: { code: 'SPAWN_FAILED', message: e.message, guidance } }, null, 2),
        err: `[wb-mcp] spawn 失败：${e.message}（node=${n || 'none'}）`,
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveP({ code: code ?? 0, out, err });
    });
  });
}

/**
 * 输出净化（2026-09-28 结构性修复）——超限时三件事：
 * ① 头部 2KB 预览（不砍尾丢数据）；
 * ② 全文落临时文件（与输入侧 longInput 通道对称），返回可复制的文件路径；
 * ③ 保留降载指引（--limit / --fields / --cursor）。
 * 落盘失败（tmp 不可写等）自动降级为纯预览+指引，不阻断返回。
 * 注意：isParseableJson 校验用原始输出（handler 内先于本函数），此处仅影响展示文本。
 */
export function cleanOutput(raw, { remote = false } = {}) {
  const text = stripAnsi(raw).trim();
  if (text.length <= MAX_OUT) return text;
  const preview = text.slice(0, 2048);
  const lines = [
    `${preview}`,
    `…[输出共 ${text.length} 字符，超出单次返回上限 ${MAX_OUT}——以上为头部 2KB 预览（未砍尾丢数据）。`,
  ];
  // Phase 2 远程模式：落盘路径在服务器上，客户端读不到——只给预览+分页指引（方案缺口②）
  if (remote) {
    lines.push('远程模式不落盘：请按下方指引降载取全量。');
  } else {
    try {
      const file = resolve(os.tmpdir(), `.wb-longout-${Date.now()}-${process.pid}.txt`);
      writeFileSync(file, text, 'utf8');
      lines.push(`全文已落盘：${file}（可 cat/read 该文件取全量，文件由调用方或系统清理）。`);
    } catch {
      lines.push('全文落盘失败（tmp 不可写），请直接降载重试。');
    }
  }
  lines.push('降载取全量：list 类命令加 --limit N 与 --fields 列裁剪，或用 --cursor 分页续取（取上一页返回的 next_cursor）]');
  return lines.join('\n');
}

/** stdout 是否为可解析的 JSON 对象/数组（FR-3.4 校验；纯标量与空串不算） */
export function isParseableJson(text) {
  try {
    const v = JSON.parse(String(text || '').trim());
    return v !== null && typeof v === 'object';
  } catch {
    return false;
  }
}

/**
 * CallTool 参数到执行 argv 的最终归一。
 * 细粒度工具的 specArgv 已由 buildSpecArgv 安全组装，必须原样优先。
 */
export function callParamsToArgv({ specArgv, command, args } = {}) {
  if (Array.isArray(specArgv) && specArgv.length > 0) {
    return specArgv.map((value) => String(value));
  }
  return toArgv(command, args);
}

/**
 * 组装 McpServer。
 * @param {object} opts
 * @param {string} opts.version serverInfo.version（APP_VERSION）
 * @param {boolean} [opts.readonly=false] readonly profile（hermes）只注册 wb_query
 * @param {object} [opts.logger] { info, error } 可选日志器
 * @param {string} [opts.clientKey] 客户端 key（远程 HTTP 场景：权限跟随调用者，域级生效）
 */
export async function buildServer({ version, readonly = false, logger, remoteMode = false, clientKey } = {}) {
  const log = logger || { info: () => {}, error: () => {} };
  // B段 FR-4：启动自检 node 探测链——结果缓存 + 日志；异常只告警不阻断（spawn error 路径兜底）
  const nd = resolveNode();
  if (!nd.node) log.error('[wb-mcp] node 探测链全部失败（WB_NODE/execPath/PATH），spawn 将失败；请设 WB_NODE 后重启，或运行 wb-cli doctor 定位');
  else if (nd.degraded) log.error(`[wb-mcp] node 已降级为 PATH 查找「${nd.node}」（execPath 异常）；建议设 WB_NODE 固定路径`);
  else log.info(`[wb-mcp] node=${nd.node}（${nd.source}）`);
  // 低层 Server API（JSON Schema 直传，无 Zod 依赖，SDK 版本兼容面广）
  const server = new Server(
    { name: 'wb-mcp', version: String(version || '0.0.0') },
    {
      instructions: 'AI 工作台 wb-cli 的 MCP 壳。录入路由：泛化记录指令（「帮我记录/用wb记一下」等未点名类型）一律走 wb_add（内置 AI 判类自动落表；调用方必须原样传递用户文本，不要总结、改写或润色；wb-cli 仅保留既有口语转写自动修正）；wb_note_add/wb_idea_add/wb_schedule_add 等细粒度工具仅当用户明确点名类型时使用。查询先用 wb_query（跨表检索）。图片上传一律走 wb_image_upload：path 传本机图片绝对路径，confirm 必须 true；成功后使用返回 JSON 的 data.url 作为公网 URL，可直发用户或写成 Markdown ![说明](url)，不要自行拼 URL。完整 HTML 产物上传一律走 wb_artifact_upload：path 传本机绝对路径，confirm 必须 true，成功后使用返回 JSON 的 data.url，不要自行拼 URL。其他任何文件（PPT/Word/Excel/PDF/压缩包等成果与参照材料）存入 AI 产物池一律走 wb_drive_upload：path 传本机绝对路径，confirm 必须 true，不需要填分类（自动归类）；找之前存过的成果用 wb_drive（drive search / drive list）。写操作必须传 confirm:true。',
      capabilities: { tools: {} },
    },
  );

  const defs = buildToolDefs({ readonly });
  // D段 FR-8：细粒度写工具（参数级 schema 校验）；readonly profile 不暴露写路径
  const writeSpecs = readonly ? [] : WRITE_TOOL_SPECS;

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...defs.map((d) => ({
        name: d.name,
        description: `${DOMAIN_DESC[d.domain]}${d.readOnly ? '' : '（本域含写操作）'}`,
        inputSchema: commonInputSchema(),
      })),
      ...writeSpecs.map((spec) => ({
        name: spec.tool,
        description: specDescription(spec),
        inputSchema: specToInputSchema(spec),
      })),
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const toolName = req.params.name;
    // D段 FR-8：细粒度写工具分流——参数校验 + argv 组装后，走与域 tool 完全相同的
    // confirm 门/串行队列/纯净度路径；校验失败直接 isError 拦截，不发起子进程。
    const spec = writeSpecs.find((w) => w.tool === toolName);
    let command;
    let args;
    let confirm;
    let expectedDomain;
    let tmpFiles = [];
    let specArgv;
    if (spec) {
      // Phase 2 远程模式缺口①：本地文件类上传工具在服务器读不到客户端磁盘——显式引导而非静默失败
      if (remoteMode && LOCAL_FILE_TOOLS.has(spec.tool)) {
        return {
          content: [{
            type: 'text',
            text: `❌ ${spec.tool} 在远程模式下不可用：该工具需要读取调用方本机文件，服务器无法访问。\n替代方案：\n  1. 在调用方本机用 wb-cli 直接执行 image / artifact / drive upload；\n  2. 或通过工作台网页（liflow.cn 的产物池 /drive/ 或中转站 /relay/）手动上传。`,
          }],
          isError: true,
        };
      }
      // Phase 2 远程模式缺口③：tmp 中转文件落在服务器上对客户端无意义——远程直接 argv 传递
      const built = buildSpecArgv(spec, req.params.arguments || {}, { tmpDir: os.tmpdir(), remote: remoteMode });
      if (!built.ok) {
        return {
          content: [{ type: 'text', text: `❌ ${spec.tool} 参数校验失败：\n${built.errors.map((e) => `  · ${e}`).join('\n')}\n（参数级拦截，未执行。可用参数见 tool description）` }],
          isError: true,
        };
      }
      tmpFiles = built.tmpFiles || [];
      specArgv = built.argv;
      command = specArgv.join(' ');
      confirm = req.params.arguments?.confirm === true;
      expectedDomain = spec.domain;
    } else {
      const def = defs.find((d) => d.name === toolName);
      if (!def) {
        return { content: [{ type: 'text', text: `❌ 未知 tool：${toolName}` }], isError: true };
      }
      ({ command, args, confirm } = req.params.arguments || {});
      expectedDomain = def.domain;
    }
    const argv = callParamsToArgv({ specArgv, command, args });
    if (!argv) {
      return {
        content: [{
          type: 'text',
          text: '❌ command 与 args 均为空。用法：{ command: "todo list", confirm?: true } 或 { command: "note add", args: ["note","add","正文"], confirm: true }',
        }],
        isError: true,
      };
    }
    // 域校验：tool 名与命令首词的域必须匹配
    const dom = domainOf(argv);
    if (dom !== expectedDomain) {
      return { content: [{ type: 'text', text: `❌ 该命令属 ${dom || '未知'} 域，请改用 wb_query/wb_todo/wb_fin/wb_note/wb_manage/wb_dev_task/wb_vault/wb_archive/wb_skill/wb_drive 对应 tool。收到："${displayOf(argv)}"` }], isError: true };
    }
    // confirm 写门（数组 join(' ') 判定，语义与字符串形态完全一致）
    if (isWriteCommand(argv) && confirm !== true) {
      return { content: [{ type: 'text', text: `🔒 写操作安全门：命令含写动词，须显式传 confirm:true 才执行。收到："${displayOf(argv)}"` }], isError: true };
    }
    // 串行队列执行（A段 FR-3：stderr 进日志不进正文；失败 isError+结构化 error；解析失败移除 --json 重试一次）
    try {
      // P1 FR-6 超时三档：按域查默认档，写调用抬到写档（60s）
      const baseTimeout = DOMAIN_TIMEOUT[dom] || 30000;
      const mayWrite = isWriteCommand(argv);
      const timeoutMs = mayWrite ? Math.max(baseTimeout, TIMEOUT_WRITE) : baseTimeout;
      const runOnce = (a, o) => runQueued(() => execWbCli(a, { mayHaveWritten: mayWrite, timeoutLabel: `${Math.round(timeoutMs / 1000)}s`, timeoutMs, clientKey, ...o }));
      const logStderr = (r, tag) => {
        const s = String(r.err || '').trim();
        if (s) log.error(`[wb-mcp:stderr] ${tag}: ${s.slice(0, 500)}`);
      };
      let r = await runOnce(argv);
      let tag = displayOf(argv);
      logStderr(r, tag);
      let text = r.out;
      // FR-3.3：仅当 stdout 不可解析（空/人读输出）时关 --json 重试一次（兼容 fill 等无 --json 命令）。
      // D段修复：①重试经 opts.json:false 关闭——A段 argv.slice(0,-1) 会误删最后一个用户参数；
      // ②失败信封（exit≠0 但 stdout 已是结构化 JSON）直接透传，不再被重试结果覆盖。
      if (!isParseableJson(text)) {
        const r2 = await runOnce(argv, { json: false });
        logStderr(r2, tag);
        if (r2.code === 0) {
          r = r2;
          text = r2.out;
        } else if (!text.trim()) {
          r = r2;
          text = r2.out;
        }
        // 重试仍失败但第一次已有输出（错误信封/人读报错）→ 保留第一次
      }
      if (r.code === 0) {
        // 人话反馈层：写命令成功 + 摘要器命中 → 得到大脑式摘要（文末仍附原始 JSON，
        // AI 消费方按 id/状态回写的链路不受影响）；未命中原样透传，读命令零改动。
        // 2026-09-28 顺序修复：摘要器必须吃原始 stdout——旧序 cleanOutput→humanize
        // 会把已截断文本喂给摘要器，长文写入回执 JSON.parse 失败（19K 字符实测）。
        // 现在先摘要、后净化，超限兜底（预览+落盘）统一由 cleanOutput 收口。
        let body = text;
        if (mayWrite) {
          const digest = humanize(argv.join(' '), text);
          if (digest) body = digest;
        }
        return { content: [{ type: 'text', text: cleanOutput(body, { remote: remoteMode }) || '(无输出)' }] };
      }
      // 失败：stdout 若已是 wb-cli 失败信封 JSON 则原样透传；否则包结构化 error。
      // 不再加「⚠️ 退出码 N」文字前缀，不合并 stderr——机器可判定 isError 并 JSON.parse。
      let body = stripAnsi(text).trim();
      if (!isParseableJson(body)) {
        body = JSON.stringify({
          success: false,
          error: {
            code: r.code === 124 ? 'TIMEOUT' : 'CLI_FAIL',
            message: cleanOutput(text, { remote: remoteMode }) || `wb-cli 退出码 ${r.code}（诊断见 MCP 日志）`,
            exit_code: r.code,
          },
        }, null, 2);
      }
      return { content: [{ type: 'text', text: body }], isError: true };
    } catch (e) {
      return { content: [{ type: 'text', text: `❌ 执行失败：${e.message}` }], isError: true };
    } finally {
      // P1 FR-3：长文中转临时文件用后即删
      for (const f of tmpFiles) { try { unlinkSync(f); } catch {} }
    }
  });

  log.info(`wb-mcp tools=${defs.length}${readonly ? '（readonly）' : ''}`);
  return server;
}

/** 启动（stdio transport） */
export async function startServer(opts) {
  const server = await buildServer(opts);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

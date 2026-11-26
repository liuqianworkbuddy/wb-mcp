/**
 * wb-cli · 产物池命令族（2026-11-26）
 * ------------------------------------------------------------
 * 定位：AI 产物池 = 人用网页（/drive/）、AI 用 wb-mcp 的文件池。文件本体存
 *       drive-mcp 的私有 COS 桶，清单与分类存工作台库（drive_files）。
 *
 * 上传不填任何分类字段：网关读文件内容后按「分类标准」自动归类。标准不是固定
 *       清单——每次由库里现有归类 + 刘总手动改过的样例 + 他写的规则现场归纳
 *       （cloudbase/functions/ai-proxy/drive.cjs，网页与命令行共用一份）。
 *       同名文件重复上传自动叠版本；内容与最新版相同则不再上传。
 * 流程：prepare（定存储键 / 同内容去重）→ /v1/storage/upload（字节流式直传）
 *       → /v1/drive/register（读内容 → 自动分类 → 登记版本）。
 * 人工干预入口（分类标准靠这些演进）：
 *       reclassify --human   刘总本人改归类 → 进分类标准的最高权重样例
 *       rule set             写一条归类规则 → 每次分类原样进提示词
 *       merge                把 A 并入 B → 批量改归类，并自动记一条规则防 A 复活
 * 依赖：wbk_ key（网关通道）。分类在网关做，不需要本机配大模型 Key。
 */

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { makeApi } from '../wb-auth.mjs';
import { resolveRowById } from './shared.mjs';

const MAX_BYTES = 200 * 1024 * 1024;
const BUCKET = 'drive-cos';
const UNCATEGORIZED = '未分类';

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  bmp: 'image/bmp', avif: 'image/avif', heic: 'image/heic',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/opus',
  pdf: 'application/pdf',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', html: 'text/html', htm: 'text/html', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
  zip: 'application/zip', epub: 'application/epub+zip',
};

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const cleanTag = (t) => String(t == null ? '' : t).replace(/^#+/, '').replace(/\s+/g, ' ').trim().slice(0, 30);
const oneLine = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const cleanSource = (v) => String(v || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
const enc = encodeURIComponent;

export function mimeOf(fileName) {
  const ext = extname(String(fileName || '')).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/** 标签入参归一：数组或「a,b，c」串 → 去重、去 #、每条 ≤30 字、最多 8 个 */
export function parseTags(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，]/) : [];
  const out = [];
  for (const t of list.map(cleanTag).filter(Boolean)) if (!out.includes(t)) out.push(t);
  return out.slice(0, 8);
}

/** drive list 的过滤条件（PostgREST 查询串，不含 select/order） */
export function listFilters(flags = {}) {
  let extra = '';
  if (!flags['all-versions']) extra += '&is_latest=eq.true';
  if (flags.uncategorized) extra += `&topic=eq.${enc(UNCATEGORIZED)}`;
  if (isText(flags.topic)) extra += `&topic=eq.${enc(flags.topic.trim())}`;
  if (isText(flags.section)) extra += `&section=eq.${enc(flags.section.trim())}`;
  if (isText(flags.source)) extra += `&source=eq.${enc(cleanSource(flags.source))}`;
  if (isText(flags.tag)) extra += `&tags=cs.{${enc(cleanTag(flags.tag))}}`;
  return extra;
}

/** drive search 的查询：标题/文件名/概述/需求一句话 模糊匹配；关键词足够「干净」时再按标签包含匹配 */
export function searchQuery(keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) throw new Error('用法：drive search <关键词>');
  const k = enc(kw);
  const clauses = ['title', 'file_name', 'summary', 'request_note'].map((c) => `${c}.ilike.*${k}*`);
  if (!/[\s,，"{}[\]\\]/.test(kw)) clauses.push(`tags.cs.{${k}}`);
  return `drive_files?select=id,title,file_name,ext,size_bytes,topic,section,tags,version,source,classified_by,summary,created_at&is_latest=eq.true&or=(${clauses.join(',')})&order=created_at.desc&limit=100`;
}

export function formatSize(n) {
  const b = Number(n) || 0;
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${b} B`;
}

/** 真 UTC ISO → 北京时间 'YYYY-MM-DD HH:mm' */
export function beijingTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '').slice(0, 16).replace('T', ' ');
  return new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
}

/** 下载落盘路径：--out 以分隔符结尾、是已存在的目录、或不带扩展名且不存在 → 当目录（自动创建）；否则当文件路径；缺省当前目录 */
export function resolveOutPath(out, row) {
  const ext = extname(row.file_name);
  const defaultName = `${basename(row.file_name, ext)}-v${row.version}${ext}`;
  if (isText(out)) {
    const target = resolve(out);
    if (out.endsWith('/') || out.endsWith('\\') || (existsSync(target) && statSync(target).isDirectory()) || !extname(target)) return join(target, defaultName);
    return target;
  }
  return join(process.cwd(), defaultName);
}

/** 打开网关通道（wbk_ key）：/v1/drive/* 与 /v1/storage/* 不走 REST 封装，这里自带鉴权与错误归一 */
function openGateway() {
  const { auth, base } = makeApi({ profile: process.env.WB_PROFILE });
  if (auth.mode !== 'gateway') {
    throw new Error('产物池需要 WB_API_KEY（wbk_ 前缀）。请在 ~/.workbuddy/agents/<profile>.env 配置后重试');
  }
  const origin = String(base || '').replace(/\/v1\/rest$/, '').replace(/\/+$/, '');
  return {
    async call(method, path, body, opts = {}) {
      const headers = { Authorization: `Bearer ${auth.key}`, ...(opts.headers || {}) };
      if (body !== undefined && !opts.raw && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
      const res = await fetch(`${origin}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : opts.raw ? body : JSON.stringify(body),
        ...(opts.raw ? { duplex: 'half' } : {}),
        signal: AbortSignal.timeout(opts.timeoutMs || 60000),
      });
      const text = await res.text();
      let data = null;
      try { data = JSON.parse(text); } catch { /* 非 JSON */ }
      if (res.status === 404 && path.startsWith('/v1/drive/')) throw new Error('网关不支持产物池接口（需 ai-proxy v1.16.0 及以上）');
      if (!res.ok || !data || data.ok === false) {
        // 只带网关给的 code/message，绝不拼请求头
        throw new Error(data && (data.message || data.code) ? `${data.code || `HTTP ${res.status}`}：${data.message || ''}` : `网关 ${method} ${path.split('?')[0]} → HTTP ${res.status}`);
      }
      return data;
    },
  };
}

async function hashFile(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function writeGuard(ctx, label, flags) {
  // --json 模式回显走 stderr（stdout 只留数据）
  (flags.json ? console.error : console.log)(`将执行 · ${label}`);
  if (flags.yes) return true;
  if (process.stdin.isTTY) {
    if (await ctx.confirm('确认执行？')) return true;
    console.log('已取消（加 --yes 跳过确认）');
    return false;
  }
  console.error('非 TTY 环境写操作需 --yes');
  process.exitCode = 2;
  return false;
}

async function resolveFile(ctx, idPrefix) {
  if (!isText(idPrefix)) throw new Error('缺少文件 id。用法：drive <show|get|reclassify|delete> <id>');
  return resolveRowById(ctx.api, 'drive_files', idPrefix.trim());
}

async function signedUrl(row, { download = false } = {}) {
  const gw = openGateway();
  const name = download ? `&name=${enc(row.file_name)}` : '';
  const data = await gw.call('GET', `/v1/storage/url?bucket=${enc(row.bucket)}&key=${enc(row.storage_key)}${download ? '&download=1' : ''}${name}`);
  return data.url;
}

const classifyLine = (row) => `${row.topic || UNCATEGORIZED}${row.section ? ` / ${row.section}` : ''}${Array.isArray(row.tags) && row.tags.length ? `  ${row.tags.map((t) => `#${t}`).join(' ')}` : ''}`;
const pendingMark = (row) => (row.classified_by === 'fallback' ? '  [待归类]' : row.classified_by === 'human' ? '  [刘总改过]' : '');

function printFile(row, { withSummary = true } = {}) {
  console.log(`v${row.version} ${row.title || row.file_name}${pendingMark(row)}`);
  console.log(`   ${classifyLine(row)}`);
  if (withSummary && row.summary) console.log(`   概述：${row.summary}`);
  const meta = [`id=${row.id}`, row.file_name, formatSize(row.size_bytes)];
  if (row.source) meta.push(`来源=${row.source}`);
  if (row.created_at) meta.push(beijingTime(row.created_at));
  console.log(`   ${meta.join('  ')}`);
}

export function register(registry, ctx) {
  registry.register('drive', {
    summary: 'AI 产物池（文件存私有 COS 桶；分类由 AI 按不断演进的分类标准自动定，人只管改错）',
    lines: [
      '  drive upload <文件路径> [--note 需求一句话] [--source 来源] [--session 会话] [--yes]  存入产物池（自动归类，同名叠版本）',
      '  drive list [--topic T] [--section S] [--tag X] [--source Z] [--uncategorized] [--all-versions] [--limit N] [--cursor]',
      '  drive search <关键词>                   标题/文件名/概述/标签模糊检索',
      '  drive show <id>                         详情、版本历史、限时访问链接',
      '  drive get <id> [--out <目录或文件路径>]  取回本机（文件名带版本号）',
      '  drive reclassify <id> [--topic T] [--section S|--no-section] [--tags a,b] [--title X] [--summary Y] [--human] [--all-versions] [--yes]',
      '  drive delete <id> [--all-versions] [--yes]',
      '  drive taxonomy                          当前分类标准（主题/板块/标签/刘总改过的样例/规则）',
      '  drive rule set <规则原文>|--content-file <md>|--stdin [--yes] | drive rule clear [--yes]   归类规则：每次 AI 分类都会带上',
      '  drive merge --topic A --into B | --section A --into B [--topic T] [--yes]  合并分类（批量改归类并记规则）',
    ],
    handler: (flags, pos) => cmdDrive(flags, pos, ctx),
    domain: 'drive',
    write: true,
    confirmNeed: true,
    params: [
      { name: 'path', type: 'string', required: true, positional: true, desc: '本机文件路径（upload 用）' },
      { name: 'note', type: 'string', desc: '需求一句话：当时为什么要这个文件（给 AI 归类用，会随文件保存）' },
      { name: 'source', type: 'string', desc: '上传方名称（缺省取 WB_PROFILE，如 zcode / workbuddy / dsh）' },
      { name: 'session', type: 'string', desc: '关联会话标识（便于回溯）' },
    ],
    resultFields: ['id', 'title', 'topic', 'section', 'tags', 'summary', 'version', 'url', 'classified_by'],
  });

  const subUsage = '用法：drive upload <文件> | list | search <关键词> | show <id> | get <id> | reclassify <id> | delete <id> | taxonomy | rule | merge';

  async function cmdDrive(flags, pos) {
    const sub = pos[0] || 'list';
    const rest = pos.slice(1);
    switch (sub) {
      case 'upload': return upload(flags, rest);
      case 'list': return listFiles(flags);
      case 'search': return ctx.api('GET', searchQuery(rest.join(' '))).then((rows) => outputRows(rows, `检索「${rest.join(' ')}」`));
      case 'show': return show(rest[0]);
      case 'get': return download(rest[0], flags);
      case 'reclassify': return reclassify(rest[0], flags);
      case 'delete': return remove(rest[0], flags);
      case 'taxonomy': return taxonomy();
      case 'rule': return rule(flags, rest);
      case 'merge': return merge(flags);
      default: throw new Error(`未知子命令：${sub}（${subUsage}）`);
    }
  }

  function outputRows(rows, head) {
    ctx.output({ count: rows.length, files: rows }, () => {
      if (!rows.length) { console.log('（产物池里没有匹配的文件）'); return; }
      console.log(`${head}：${rows.length} 个文件\n`);
      for (const r of rows) printFile(r, { withSummary: false });
    });
  }

  /* ---------- upload ---------- */
  async function upload(flags, rest) {
    const rawPath = rest[0];
    if (!isText(rawPath)) throw new Error('缺少文件路径。用法：drive upload <本机文件路径> [--note 需求一句话] [--yes]');
    const filePath = resolve(rawPath.replace(/^~(?=\/|$)/, process.env.USERPROFILE || process.env.HOME || '.'));
    if (!existsSync(filePath)) throw new Error(`文件不存在：${filePath}`);
    const st = statSync(filePath);
    if (!st.isFile()) throw new Error(`不是普通文件：${filePath}`);
    if (st.size > MAX_BYTES) throw new Error(`文件超出 200MB 上限：${formatSize(st.size)}`);
    const fileName = basename(filePath);
    const note = oneLine(flags.note, 1000);
    const sessionRef = oneLine(flags.session, 200);
    const source = cleanSource(flags.source) || cleanSource(process.env.WB_PROFILE) || 'cli';
    const gw = openGateway();

    // 上传前先问网关：定存储键；同名同内容直接返回已有登记，不传字节
    const sha256 = await hashFile(filePath);
    const prep = await gw.call('POST', '/v1/drive/prepare', { fileName, sha256, size: st.size });
    if (prep.deduped) {
      const existing = prep.file;
      const url = await signedUrl(existing);
      const result = { uploaded: false, deduped: true, file: existing, url };
      ctx.output(result, () => {
        console.log(`内容与池里的最新版相同，未重复上传：v${existing.version} ${existing.title}`);
        console.log(`   id=${existing.id}`);
        console.log(`   链接：${url}`);
      });
      return;
    }

    if (!(await writeGuard(ctx, `上传「${fileName}」（${formatSize(st.size)}）到产物池`, flags))) return;

    // 字节流式直传网关（不整块读进内存）；登记失败时回收刚上传的对象，不留孤儿
    const up = await gw.call('POST', `/v1/storage/upload?bucket=${BUCKET}&key=${enc(prep.key)}`, createReadStream(filePath), {
      raw: true, timeoutMs: 600000, headers: { 'Content-Type': mimeOf(fileName), 'Content-Length': String(st.size) },
    });
    let reg;
    try {
      reg = await gw.call('POST', '/v1/drive/register', { key: prep.key, fileName, size: st.size, sha256, mimeType: mimeOf(fileName), note, source, sessionRef });
    } catch (e) {
      await gw.call('POST', '/v1/storage/delete', { bucket: BUCKET, keys: [prep.key] }).catch(() => {});
      throw new Error(`字节已上传但登记失败，已回收该对象。原因：${e.message}`);
    }
    const file = reg.file;
    const result = { uploaded: true, deduped: false, file, url: up.url, urlExpiresIn: up.expiresIn, classification: reg.classification, taxonomy: reg.taxonomy };
    ctx.output(result, () => {
      console.log('已存入产物池');
      console.log(`   标题：${file.title}`);
      console.log(`   归类：${classifyLine(file)}${pendingMark(file)}`);
      if (file.summary) console.log(`   概述：${file.summary}`);
      console.log(`   版本：v${file.version}（同名再传自动叠版本）  id=${file.id}`);
      console.log(`   链接：${up.url}（${Math.round((up.expiresIn || 0) / 60)} 分钟内有效，之后用 drive show ${file.id.slice(0, 8)} 取新链接）`);
      if (file.classified_by === 'fallback') {
        console.error(`⚠️ AI 归类暂不可用（${file.classify_reason || '未知原因'}），已放入「未分类」；稍后可 drive reclassify ${file.id.slice(0, 8)} 归类`);
      }
    });
    await ctx.logCli('cli_add', 'drive', file.id, {
      title: file.title,
      content: `产物池上传：${file.topic}${file.section ? ` / ${file.section}` : ''}；${file.summary || ''}`,
      type: 'drive_upload', table: 'drive_files', source, key: prep.key,
    });
  }

  /* ---------- list ---------- */
  async function listFiles(flags) {
    const list = await ctx.apiList('drive_files', {
      fields: 'id,title,file_name,ext,size_bytes,topic,section,tags,version,source,classified_by,created_at',
      order: 'created_at.desc,id',
      extra: listFilters(flags),
      limit: flags.limit != null ? Number(flags.limit) : 100,
      cursor: isText(flags.cursor) ? flags.cursor : null,
      all: !!flags.all,
    });
    const scope = flags['all-versions'] ? '全部版本' : '最新版';
    ctx.output(list, () => {
      if (!list.data.length) { console.log('（产物池里没有匹配的文件）'); return; }
      console.log(`产物池共 ${list.total} 条（${scope}；本页 ${list.data.length}${list.has_more ? '，加 --cursor 续取' : ''}）\n`);
      for (const r of list.data) printFile(r, { withSummary: false });
    });
  }

  /* ---------- show ---------- */
  async function show(id) {
    const row = await resolveFile(ctx, id);
    const versions = await ctx.api('GET', `drive_files?select=id,version,is_latest,size_bytes,sha256,classified_by,created_at&version_key=eq.${enc(row.version_key)}&order=version.desc`);
    const url = await signedUrl(row);
    const result = { file: row, versions, url };
    ctx.output(result, () => {
      printFile(row);
      console.log(`   文件：${row.file_name}（${row.mime_type || '-'}）  sha256=${row.sha256 || '-'}`);
      if (row.request_note) console.log(`   需求：${row.request_note}`);
      if (row.session_ref) console.log(`   会话：${row.session_ref}`);
      if (row.classify_reason) console.log(`   归类依据：${row.classify_reason}`);
      console.log(`   链接：${url}（限时有效）`);
      if (versions.length > 1) {
        console.log('   版本历史：');
        for (const v of versions) console.log(`     v${v.version}${v.is_latest ? '（当前）' : ''}  ${formatSize(v.size_bytes)}  ${beijingTime(v.created_at)}  id=${v.id}`);
      }
    });
  }

  /* ---------- get ---------- */
  async function download(id, flags) {
    const row = await resolveFile(ctx, id);
    const target = resolveOutPath(flags.out, row);
    if (existsSync(target)) throw new Error(`目标文件已存在：${target}（换个 --out，或先删除它）`);
    const url = await signedUrl(row, { download: true });
    await mkdir(dirname(target), { recursive: true });
    const res = await fetch(url, { signal: AbortSignal.timeout(600000) });
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(target));
    ctx.output({ id: row.id, file_name: row.file_name, path: target, size: row.size_bytes }, () => {
      console.log(`已取回到本机：${target}（${formatSize(row.size_bytes)}）`);
    });
  }

  /* ---------- reclassify ---------- */
  async function reclassify(id, flags) {
    const row = await resolveFile(ctx, id);
    const patch = {};
    if (isText(flags.topic)) patch.topic = oneLine(flags.topic, 40);
    if (flags['no-section']) patch.section = null;
    else if (isText(flags.section)) patch.section = oneLine(flags.section, 60);
    if (isText(flags.tags)) patch.tags = parseTags(flags.tags);
    if (isText(flags.title)) patch.title = oneLine(flags.title, 60);
    if (isText(flags.summary)) patch.summary = oneLine(flags.summary, 300);
    if (!Object.keys(patch).length) {
      throw new Error('至少指定一项要改的：--topic / --section / --no-section / --tags / --title / --summary');
    }
    // --human：刘总本人改的，进分类标准的最高权重样例；否则记为 AI 归类
    patch.classified_by = flags.human ? 'human' : 'ai';
    patch.classified_at = new Date().toISOString();
    patch.updated_at = patch.classified_at;

    const allVersions = !!flags['all-versions'];
    const scope = allVersions ? `drive_files?version_key=eq.${enc(row.version_key)}` : `drive_files?id=eq.${enc(row.id)}`;
    const changes = Object.keys(patch).filter((k) => !['classified_by', 'classified_at', 'updated_at'].includes(k))
      .map((k) => `${k}→${patch[k] === null ? '（无）' : Array.isArray(patch[k]) ? patch[k].join('、') : patch[k]}`).join('，');
    if (!(await writeGuard(ctx, `改归类「${row.title}」${allVersions ? '（全部版本）' : ''}：${changes}${flags.human ? '（记为刘总手动调整）' : ''}`, flags))) return;
    await ctx.api('PATCH', scope, patch);
    const [updated] = await ctx.api('GET', `drive_files?select=*&id=eq.${enc(row.id)}`);
    await ctx.logCli('cli_edit', 'drive', row.id, { title: row.title, content: `改归类：${changes}`, type: flags.human ? '产物池手动归类' : '产物池改归类', table: 'drive_files' });
    ctx.output({ updated }, () => {
      console.log(`已改归类：${updated.title}`);
      console.log(`   ${classifyLine(updated)}${pendingMark(updated)}`);
      if (flags.human) console.log('   已记为你的手动调整：之后 AI 归类会优先参照这次的口径');
    });
  }

  /* ---------- delete ---------- */
  async function remove(id, flags) {
    const row = await resolveFile(ctx, id);
    let targets = [{ id: row.id, version: row.version, file_name: row.file_name }];
    if (flags['all-versions']) {
      targets = await ctx.api('GET', `drive_files?select=id,version,file_name&version_key=eq.${enc(row.version_key)}&order=version.asc`);
    }
    if (!(await writeGuard(ctx, `从产物池删除「${row.file_name}」（${targets.length} 个版本，文件一并删除，不可恢复）`, flags))) return;
    const gw = openGateway();
    const out = await gw.call('POST', '/v1/drive/delete', { ids: targets.map((t) => t.id) });
    await ctx.logCli('cli_delete', 'drive', row.id, { title: row.title, content: `删除产物池文件 ${row.file_name}（${out.deleted} 个版本）`, type: '产物池删除', table: 'drive_files' });
    ctx.output({ deleted: out.deleted, id: row.id, file_name: row.file_name }, () => {
      console.log(`已从产物池删除「${row.file_name}」（${out.deleted} 个版本）`);
    });
  }

  /* ---------- taxonomy ---------- */
  async function taxonomy() {
    const gw = openGateway();
    const data = await gw.call('GET', '/v1/drive/taxonomy');
    const tax = data.taxonomy;
    const sectionCount = tax.topics.reduce((n, t) => n + t.sections.length, 0);
    ctx.output({ taxonomy: tax }, () => {
      console.log(`分类标准（现有 ${tax.topics.length} 个主题 / ${sectionCount} 个板块；待归类 ${tax.uncategorized} 个）\n`);
      if (!tax.topics.length) console.log('（池子里还没有已归类的文件——下次上传时的归类会成为标准的起点）');
      for (const t of tax.topics) {
        console.log(`- ${t.topic}（${t.count}）`);
        for (const s of t.sections) console.log(`    ${s.section}(${s.count})`);
        const sample = t.samples.find((x) => x.section);
        if (!t.sections.length && sample) console.log(`    例：${sample.file_name}`);
      }
      if (tax.tags.length) console.log(`\n常用标签：${tax.tags.map((t) => `${t.tag}(${t.count})`).join(' · ')}`);
      console.log(`\n工作台已有的板块/项目名（起板块名时优先用）：${tax.seeds.sections.join('、') || '（暂无）'}`);
      console.log('\n刘总手动调整过的归类（口径优先）：');
      if (!tax.humanExamples.length) console.log('（暂无）');
      for (const h of tax.humanExamples) console.log(`    「${h.file_name || '(无名)'}」→ ${h.topic}${h.section ? ` / ${h.section}` : ''}${h.tags && h.tags.length ? ` / ${h.tags.join('、')}` : ''}`);
      console.log(`\n规则：${tax.rules ? `\n${tax.rules.split('\n').map((l) => `    ${l}`).join('\n')}` : '（暂无；drive rule set <规则> 可添加）'}`);
    });
  }

  /* ---------- rule ---------- */
  async function rule(flags, rest) {
    const action = rest[0];
    // 查看现有规则走 drive taxonomy（rule 一族按写对待，过 confirm 门）
    if (action !== 'set' && action !== 'clear') {
      throw new Error('用法：drive rule set <规则原文> [--yes] | drive rule clear [--yes]（查看现有规则用 drive taxonomy）');
    }
    let text = '';
    if (action === 'set') {
      const input = await resolveRuleText(flags, rest.slice(1));
      if (!input) throw new Error('规则原文不能为空。用法：drive rule set <规则原文>（或 --content-file <md> / --stdin）');
      text = input;
    }
    if (!(await writeGuard(ctx, action === 'clear' ? '清空归类规则' : `写入归类规则：「${text.slice(0, 60)}${text.length > 60 ? '…' : ''}」`, flags))) return;
    const [saved] = await ctx.api('POST', 'drive_taxonomy', { key: 'rules', value: { text }, updated_at: new Date().toISOString(), updated_by: 'cli' }, { headers: { Prefer: 'resolution=merge-duplicates' } });
    await ctx.logCli(action === 'clear' ? 'cli_delete' : 'cli_add', 'drive', 'rules', { title: '产物池归类规则', content: text || '（清空）', type: '产物池规则', table: 'drive_taxonomy' });
    const current = Array.isArray(saved) ? saved[0] : saved;
    ctx.output({ rules: text, row: current || null }, () => {
      console.log(action === 'clear' ? '已清空归类规则' : `已写入归类规则：${text}`);
      console.log('   下次 AI 归类起生效');
    });
  }

  async function resolveRuleText(flags, pos) {
    if (isText(flags['content-file'])) {
      const p = resolve(flags['content-file']);
      if (!existsSync(p)) throw new Error(`--content-file 文件不存在：${p}`);
      const { readFileSync } = await import('node:fs');
      return readFileSync(p, 'utf8').trim();
    }
    if (flags.stdin) return (await import('node:fs')).readFileSync(0, 'utf8').trim();
    return pos.join(' ').trim();
  }

  /** 把一条规则追加进现有规则文本（已含同样一句则不动） */
  async function appendRule(line) {
    const [row] = await ctx.api('GET', 'drive_taxonomy?select=value&key=eq.rules&limit=1');
    const value = (row && row.value) || {};
    const text = String(value.text || '');
    if (text.includes(line)) return false;
    await ctx.api('POST', 'drive_taxonomy', {
      key: 'rules', value: { ...value, text: `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}` },
      updated_at: new Date().toISOString(), updated_by: 'cli',
    }, { headers: { Prefer: 'resolution=merge-duplicates' } });
    return true;
  }

  /* ---------- merge ---------- */
  async function merge(flags) {
    const into = oneLine(flags.into, 60);
    if (!isText(flags.into)) throw new Error('用法：drive merge --topic A --into B | drive merge --section A --into B [--topic T]');
    const byTopic = isText(flags.topic) && !isText(flags.section);
    const bySection = isText(flags.section);
    if (byTopic === bySection) throw new Error('用法：drive merge --topic A --into B | drive merge --section A --into B [--topic T]（二选一）');
    const from = oneLine(byTopic ? flags.topic : flags.section, 60);
    if (from === into) throw new Error('并入的名字与原名字相同');
    const scope = byTopic ? '主题' : '板块';
    const filter = byTopic ? `topic=eq.${enc(from)}` : `section=eq.${enc(from)}${isText(flags.topic) ? `&topic=eq.${enc(oneLine(flags.topic, 40))}` : ''}`;
    const hits = await ctx.api('GET', `drive_files?select=id&${filter}&limit=1001`);
    const where = byTopic ? '' : isText(flags.topic) ? `（主题「${oneLine(flags.topic, 40)}」下）` : '';
    if (!(await writeGuard(ctx, `合并${scope}：「${from}」→「${into}」${where}（${hits.length} 个文件版本随之改归类）`, flags))) return;
    await ctx.api('PATCH', `drive_files?${filter}`, { [byTopic ? 'topic' : 'section']: into, updated_at: new Date().toISOString() });
    // 记一条规则，防止被并入的分类日后被 AI 重新建出来
    const ruleLine = `「${from}」已并入「${into}」（${scope}），归到后者，不要再新建「${from}」。`;
    await appendRule(ruleLine).catch((e) => console.error(`⚠️ 规则未能记录（${e.message}），建议手动 drive rule set 补上`));
    await ctx.logCli('cli_edit', 'drive', null, { title: `合并${scope} ${from} → ${into}`, content: `批量改归类 ${hits.length} 个文件版本；已记规则`, type: '产物池合并分类', table: 'drive_files' });
    ctx.output({ merged: { from, into, scope, versions: hits.length }, rule: ruleLine }, () => {
      console.log(`已把${scope}「${from}」并入「${into}」：${hits.length} 个文件版本改了归类`);
      console.log(`   已记规则：${ruleLine}`);
    });
  }
}

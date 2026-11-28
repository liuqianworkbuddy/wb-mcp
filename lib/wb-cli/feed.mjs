/**
 * wb-cli · 记录流统一流水（2026-11-28，刘总：不是在记录流里做的 AI 判类，只要各渠道已经判过类的，
 * 也要在记录流里看到原话、判类结果，并且能点过去）
 * ------------------------------------------------
 * 命令行 / MCP 录入成功后，往 drafts 写一行「已归入」：
 *   content=用户原话、source=渠道（wb-mcp / wb-cli）、flow_state=filed、target_type / target_id=归到哪、
 *   proposal=判类结果快照（去掉 _raw）。
 * 主站记录流按「任何来源里 flow_state 非空」取数（lib/stream-entry.ts 的 STREAM_FEED_FILTER），
 * 显示原话、「已入 · 某板块 ›」可点、来源标签。与主站 lib/draft.ts 的 recordFiledEntry 是同一份契约；
 * 将来的 webhook 等新渠道照这个结构写一行即可。
 * 永不抛错：有的 key 带域级 scope 不让写 drafts，流水记不上不影响录入本身。
 */

/** 来源标识：MCP 壳调起来的（环境变量 WB_VIA=mcp）记 wb-mcp，终端里直接用的记 wb-cli */
export function feedSource(env = process.env) {
  return env.WB_VIA === 'mcp' ? 'wb-mcp' : 'wb-cli';
}

/** 命令行的类型名 → 记录流的板块类型（其余同名） */
const TARGET_TYPE = { idea: 'ai_idea', bug: 'dev_bug' };
export function feedTargetType(type) {
  return TARGET_TYPE[type] || String(type || '');
}

/** 判类结果快照：去掉 _raw（原话已在 content） */
export function feedProposal(decision) {
  if (!decision || typeof decision !== 'object') return null;
  const { _raw, ...rest } = decision;
  return rest;
}

/** 写一行已归入的流水。返回是否写上；任何失败都吞掉 */
export async function recordFeed(api, e) {
  try {
    const content = String(e.content || '').trim();
    if (!content) return false;
    await api('POST', 'drafts', {
      content,
      source: e.source || feedSource(),
      kind: 'text',
      status: 'processed',
      processed_at: new Date().toISOString(),
      flow_state: 'filed',
      target_type: feedTargetType(e.targetType),
      target_id: e.targetId || null,
      proposal: feedProposal(e.proposal),
      meta: e.meta || {},
    });
    return true;
  } catch {
    return false;
  }
}

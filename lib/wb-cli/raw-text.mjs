/**
 * wb-cli · 原文保留（2026-11-28，刘总：AI 提取信息可以，但用户原输入的原文字必须保留）
 * ------------------------------------------------
 * 与主站 lib/ai-raw.ts 同一套结构（【AI 概括】…\n【原始输入】…）。这里是纯 JS 版：
 * wb-cli 会被整体同步进独立的 wb-mcp 运行时，不能 import 主站的 TS 模块。
 * 两边的行为由主仓 tests/raw-preservation.test.mjs 用同一组样例对拍，改一边要同时改另一边。
 */

export const AI_SUMMARY_TAG = '【AI 概括】';
export const AI_RAW_TAG = '【原始输入】';

/** AI 概括 + 用户原文 → 叠加结构文本（概括与原文同文时不重复堆叠） */
export function mergeAiRaw(aiSummary, raw) {
  const s = String(aiSummary || '').trim();
  const r = String(raw || '').trim();
  if (!r) return s;
  if (!s || s === r) return r;
  return `${AI_SUMMARY_TAG}${s}\n${AI_RAW_TAG}${r}`;
}

/**
 * aiText 是前置修正 / AI 另行组织的文本、userRaw 才是用户原话时用
 * （文本里已经完整含有原话就不重复附加）。
 */
export function withUserRaw(aiText, userRaw) {
  const r = String(userRaw || '').trim();
  if (!r) return aiText;
  const a = String(aiText || '').trim();
  if (!a) return r;
  if (a === r || a.includes(r)) return a;
  return mergeAiRaw(a, r);
}

/**
 * 长文（日记 / 笔记）只有一列正文、没有第二列可放原话时用：
 * 正文用修正后的文本，原话接在末尾（带【原始输入】标记），两者相同就只有正文。
 */
export function bodyWithOriginalTail(body, userRaw) {
  const b = String(body || '');
  const r = String(userRaw || '').trim();
  if (!r || r === b.trim() || b.includes(r)) return b;
  return `${b.trim()}\n\n${AI_RAW_TAG}${r}`;
}

/** 文本去掉其中的链接之后，用户说的那几句话（收录文章时原话存进 articles_inbox.raw_input） */
export function wordsAroundUrl(text, url) {
  const t = String(text || '');
  const rest = url ? t.replace(url, '') : t;
  return rest.replace(/\s+/g, ' ').trim();
}

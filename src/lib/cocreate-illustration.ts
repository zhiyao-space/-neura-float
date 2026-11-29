// lib/cocreate-illustration.ts
// 共创场景插图：解析正文中的 [插图:desc] / [插图:desc|mediaRef] 标签，
// 调用统一生图入口（自动注入全局 NovelAI vibes 画风），并把 mediaRef 回写进正文持久化。

import { generateImageFromConfiguredApi } from "./image-generation-service";
import { COCREATE_APP_ID } from "./cocreate-types";
import { sendLLMRequest } from "./chat-engine";
import { resolveRuntime } from "./cocreate-engine";

/** 插图标签正则：[插图:描述] 或已回填引用的 [插图:描述|mediaRef]。 */
export const ILLUSTRATION_TAG_PATTERN = /\[插图[:：]\s*([^\]|]+?)(?:\|([^\]]+))?\]/g;

export type IllustrationBlock =
  | { type: "text"; content: string }
  | { type: "illustration"; desc: string; mediaRef: string | null };

/** 把带插图标签的正文拆为 文本/插图 块序列（渲染层复用，纯函数无副作用）。 */
export function splitIllustrationBlocks(content: string): IllustrationBlock[] {
  const blocks: IllustrationBlock[] = [];
  let last = 0;
  const pattern = new RegExp(ILLUSTRATION_TAG_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    if (match.index > last) {
      blocks.push({ type: "text", content: content.slice(last, match.index) });
    }
    blocks.push({ type: "illustration", desc: match[1].trim(), mediaRef: match[2]?.trim() || null });
    last = match.index + match[0].length;
  }
  if (last < content.length) blocks.push({ type: "text", content: content.slice(last) });
  return blocks;
}

/** 提取正文中尚未回填 mediaRef 的插图描述（用于触发生图）。 */
export function extractPendingIllustrations(content: string, limit = 2): string[] {
  const pending: string[] = [];
  const pattern = new RegExp(ILLUSTRATION_TAG_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    if (!match[2]?.trim() && match[1].trim() && !pending.includes(match[1].trim())) {
      pending.push(match[1].trim());
      if (pending.length >= limit) break;
    }
  }
  return pending;
}

/** 把正文中指定描述的标签回填 mediaRef（找不到时原样返回）。 */
export function applyIllustrationMediaRef(content: string, desc: string, mediaRef: string): string {
  return content.replace(
    new RegExp(`\\[插图[:：]\\s*(${escapeRegExp(desc)})(\\|[^[\\]]+)?\\]`),
    `[插图:${desc}|${mediaRef}]`,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CJK_PATTERN = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff]/;

/**
 * 旧标签的插图描述可能是中文，而 NovelAI 会把中文字符全部过滤掉导致提示词近乎为空。
 * 生图前检测到中文时，用当前共创配置的 LLM 把描述翻译成英文 danbooru 风格提示词；
 * 翻译失败则原样返回（OpenAI 兼容引擎本身支持中文，不受影响）。
 */
async function translateIllustrationDescToEnglish(description: string, characterId?: string): Promise<string> {
  if (!CJK_PATTERN.test(description)) return description;
  try {
    const runtime = resolveRuntime(characterId || "");
    if (!runtime?.apiConfig) return description;
    const translated = await sendLLMRequest(
      runtime.apiConfig,
      null,
      [
        { role: "system", content: "You convert a Chinese scene description into a concise English image-generation prompt in danbooru tag style (comma-separated English phrases). Output ONLY the English prompt, no explanation, no Chinese characters." },
        { role: "user", content: description },
      ],
      [],
      {},
      { skipOutputRegex: true, appId: COCREATE_APP_ID },
    );
    const text = (translated || "").trim().replace(/^["'“”]+|["'“”]+$/g, "");
    if (text && !CJK_PATTERN.test(text)) {
      console.info("[cocreate-illustration] 中文画面描述已翻译为英文提示词:", text);
      return text;
    }
  } catch (error) {
    console.warn("[cocreate-illustration] 画面描述英译失败，回退原文:", error);
  }
  return description;
}

/** 调用统一生图入口生成一张场景插图，返回 mediaRef；失败返回 null 并通过 onError 上报原因。 */
export async function generateIllustrationMediaRef(
  description: string,
  options?: { characterId?: string; signal?: AbortSignal; onError?: (message: string) => void },
): Promise<string | null> {
  const englishDescription = await translateIllustrationDescToEnglish(description, options?.characterId);
  const result = await generateImageFromConfiguredApi({
    description: englishDescription,
    appId: COCREATE_APP_ID,
    // 共创人物形象以小说正文描述为准，不注入生图设置里的角色/用户形象特征提示词
    skipAppearancePrompts: true,
    signal: options?.signal,
    onError: (message) => {
      console.warn("[cocreate-illustration] 生图不可用:", message);
      options?.onError?.(message);
    },
  });
  return result?.mediaRef || null;
}

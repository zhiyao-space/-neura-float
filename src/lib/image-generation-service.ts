import type { ImageGenerationSettings, NovelAiPreset } from "./settings-types";
import { loadBindingConfig, loadImageGenerationSettings, resolveBinding, saveImageGenerationSettings, DEFAULT_NOVELAI_PRESET } from "./settings-storage";
import { applyImageGenerationBinding } from "./image-generation-binding";
import JSZip from "jszip";
import { getChatImageFromIndexedDB } from "./chat-asset-storage";
import { storeMediaBlob } from "./media-cache-storage";
import { throwIfAborted } from "./abort-utils";
import {
  NOVELAI_COMMON_MODELS,
  NOVELAI_DEFAULT_BASE_URL,
  getNovelAiResolution,
  normalizeNovelAiModel,
  normalizeNovelAiNoiseSchedule,
  normalizeNovelAiSampler,
  normalizeNovelAiScale,
  normalizeNovelAiSteps,
} from "./novelai-image-config";

export type ImageGenerationResult = {
  mediaRef: string;
  dataUrl: string;
  blob: Blob;
  mimeType: string;
  prompt: string;
  usedReferenceImage: boolean;
  revisedPrompt?: string;
};

type ExtractedImage =
  | { kind: "b64"; b64: string; mimeType?: string; revisedPrompt?: string }
  | { kind: "url"; url: string; revisedPrompt?: string };

type ImageGenerationApiResponse = {
  b64: string;
  mimeType?: string;
  revisedPrompt?: string;
};

const IMAGE_MODEL_HINTS = [
  "image",
  "img",
  "dall",
  "flux",
  "stable",
  "sd",
  "midjourney",
  "mj",
  "ideogram",
  "imagen",
  "qwen-image",
  "kolors",
  "wan",
  "novel",
  "nai",
  "anime",
];

/** 判断生图描述中是否已包含服装/穿着信息（英文常见服饰词）。 */
function hasOutfitHint(description: string): boolean {
  return /\b(outfit|wearing|clothes|clothing|dress|uniform|hoodie|jacket|sweater|cardigan|shirt|t-?shirt|skirt|jeans|pants|trousers|shorts|suit|kimono|hanfu|qipao|bikini|swimsuit|pajamas|apron|coat|blazer|sneakers|boots|stockings|pantyhose)\b/i.test(description);
}

/**
 * 判断画面描述是否涉及"用户本人"或多人同框（英文提示词）。
 * 只有命中时才注入用户形象特征提示词，避免纯角色单人生图被用户形象污染（特征融合/交替）。
 */
function descriptionMentionsUser(description: string): boolean {
  return /\b(2girls|2boys|3girls|3boys|1girl\s*,\s*1boy|1boy\s*,\s*1girl|multiple\s+(girls|boys|people|characters)|two\s+(girls|boys|people|characters)|both\s+(girls|boys|people|characters)|couple|group|duo|me\s+and|and\s+me|with\s+me|selfie\s+with)\b/i
    .test(description)
    || /\bmy\b|\bi\s+am\b|\bme\b/i.test(description);
}

/** 移除 NovelAI 不支持的中文/CJK 字符与中文标点，压缩多余空白。 */
function sanitizeNovelAiPrompt(prompt: string): string {
  return prompt
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff]/g, " ")
    .replace(/[，、。！？：；“‘（）【】《》——…·]/g, ", ")
    .replace(/\s*,\s*(,\s*)*/g, ", ")
    .replace(/,\s*$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function mergePrompt(description: string, extraPrompt: string): string {
  const main = description.trim();
  const extra = extraPrompt.trim();
  return extra ? `${main}\n\n${extra}` : main;
}

function base64ToBlob(b64: string, mimeType: string): Blob {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

function dataUrlMimeType(dataUrl: string): string {
  const match = /^data:([^;]+);base64,/.exec(dataUrl);
  return match?.[1]?.toLowerCase() || "";
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; mimeType: string } | null {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(dataUrl);
  if (!match) return null;
  return { blob: base64ToBlob(match[2], match[1] || "image/png"), mimeType: match[1] || "image/png" };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(blob);
  });
}

function loadDataUrlImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("参考图解码失败"));
    image.src = dataUrl;
  });
}

async function normalizeReferenceImageForEdit(
  dataUrl: string,
  crop?: { x: number; y: number; size: number },
): Promise<string> {
  if (!crop && dataUrlMimeType(dataUrl) === "image/png") return dataUrl;
  if (typeof document === "undefined") return dataUrl;

  try {
    const image = await loadDataUrlImage(dataUrl);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) return dataUrl;

    const canvas = document.createElement("canvas");
    const normalizedSize = crop ? Math.max(0.18, Math.min(1, crop.size)) : 1;
    const sourceSize = Math.max(1, Math.round(Math.min(width, height) * normalizedSize));
    const sourceX = crop
      ? Math.round(Math.max(0, Math.min(width - sourceSize, crop.x * width)))
      : 0;
    const sourceY = crop
      ? Math.round(Math.max(0, Math.min(height - sourceSize, crop.y * height)))
      : 0;
    canvas.width = crop ? sourceSize : width;
    canvas.height = crop ? sourceSize : height;
    const context = canvas.getContext("2d");
    if (!context) return dataUrl;
    if (crop) {
      context.drawImage(image, sourceX, sourceY, sourceSize, sourceSize, 0, 0, sourceSize, sourceSize);
    } else {
      context.drawImage(image, 0, 0, width, height);
    }
    return canvas.toDataURL("image/png");
  } catch {
    return dataUrl;
  }
}

function imageExtension(mimeType: string): string {
  const subtype = mimeType.split("/")[1] || "png";
  return subtype.replace("jpeg", "jpg");
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/images\/(?:generations|edits)$/i, "")
    .replace(/\/images$/i, "");
}

function buildImageUrl(baseUrl: string, mode: "generations" | "edits"): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/images\/(?:generations|edits)$/i.test(trimmed)) {
    return trimmed.replace(/\/images\/(?:generations|edits)$/i, `/images/${mode}`);
  }
  if (/\/images$/i.test(trimmed)) return `${trimmed}/${mode}`;
  return `${normalizeBaseUrl(trimmed)}/images/${mode}`;
}

function buildModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/models$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/models`;
}

function cleanBase64(value: string): { b64: string; mimeType?: string } {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(value.trim());
  if (match) return { mimeType: match[1], b64: match[2] };
  return { b64: value.trim() };
}

function extractFromObject(data: unknown): ExtractedImage | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const revisedPrompt = typeof record.revised_prompt === "string" ? record.revised_prompt : undefined;

  for (const key of ["b64_json", "base64", "b64", "image", "result"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      if (/^https?:\/\//i.test(value.trim())) return { kind: "url", url: value.trim(), revisedPrompt };
      const cleaned = cleanBase64(value);
      return { kind: "b64", ...cleaned, revisedPrompt };
    }
  }

  for (const key of ["url", "image_url"]) {
    const value = record[key];
    if (typeof value === "string" && /^https?:\/\//i.test(value.trim())) {
      return { kind: "url", url: value.trim(), revisedPrompt };
    }
    if (value && typeof value === "object") {
      const nested = (value as Record<string, unknown>).url;
      if (typeof nested === "string" && /^https?:\/\//i.test(nested.trim())) {
        return { kind: "url", url: nested.trim(), revisedPrompt };
      }
    }
  }

  for (const key of ["data", "images", "output", "content"]) {
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) {
          if (/^https?:\/\//i.test(item.trim())) return { kind: "url", url: item.trim(), revisedPrompt };
          const cleaned = cleanBase64(item);
          return { kind: "b64", ...cleaned, revisedPrompt };
        }
        const nested = extractFromObject(item);
        if (nested) return { ...nested, revisedPrompt: nested.revisedPrompt || revisedPrompt };
      }
    }
  }

  return null;
}

function extractModels(data: unknown): string[] {
  const results: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const normalized = value.replace(/^models\//, "").trim();
    if (normalized) results.push(normalized);
  };

  if (Array.isArray(data)) {
    data.forEach(item => {
      if (typeof item === "string") push(item);
      else if (item && typeof item === "object") {
        const row = item as Record<string, unknown>;
        push(row.id ?? row.name ?? row.model);
      }
    });
  } else if (data && typeof data === "object") {
    const row = data as Record<string, unknown>;
    for (const key of ["data", "models", "items"]) {
      const value = row[key];
      if (Array.isArray(value)) results.push(...extractModels(value));
    }
    push(row.id ?? row.name ?? row.model);
  }

  return Array.from(new Set(results));
}

async function fetchImageUrlAsBase64(url: string, signal?: AbortSignal): Promise<{ b64: string; mimeType: string }> {
  throwIfAborted(signal);
  const res = await fetch(url, { signal });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`图片 URL 下载失败 ${res.status}: ${text.slice(0, 160)}`);
  }
  const blob = await res.blob();
  const dataUrl = await blobToDataUrl(blob);
  const cleaned = cleanBase64(dataUrl);
  return { b64: cleaned.b64, mimeType: cleaned.mimeType || blob.type || "image/png" };
}

async function parseImageGenerationResponse(res: Response, signal?: AbortSignal): Promise<ImageGenerationApiResponse> {
  throwIfAborted(signal);
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`生图 API 错误 ${res.status}: ${text.slice(0, 600)}`);
  }

  if (contentType.startsWith("image/")) {
    const blob = await res.blob();
    throwIfAborted(signal);
    const dataUrl = await blobToDataUrl(blob);
    const cleaned = cleanBase64(dataUrl);
    return { b64: cleaned.b64, mimeType: cleaned.mimeType || contentType };
  }

  const json = await res.json();
  throwIfAborted(signal);
  const extracted = extractFromObject(json);
  if (!extracted) {
    throw new Error(`生图 API 返回中没有找到图片字段：${JSON.stringify(Object.keys(json || {})).slice(0, 200)}`);
  }

  if (extracted.kind === "url") {
    const downloaded = await fetchImageUrlAsBase64(extracted.url, signal);
    return { ...downloaded, revisedPrompt: extracted.revisedPrompt };
  }

  return {
    b64: extracted.b64,
    mimeType: extracted.mimeType || "image/png",
    revisedPrompt: extracted.revisedPrompt,
  };
}

export function filterLikelyImageModels(models: string[]): string[] {
  const filtered = models.filter(model => {
    const lower = model.toLowerCase();
    return IMAGE_MODEL_HINTS.some(hint => lower.includes(hint));
  });
  return filtered.length > 0 ? filtered : models;
}

export async function fetchImageGenerationModels(settings: Pick<ImageGenerationSettings, "apiKey" | "baseUrl">): Promise<string[]> {
  try {
    const res = await fetch(buildModelsUrl(settings.baseUrl), {
      method: "GET",
      headers: { Authorization: `Bearer ${settings.apiKey}` },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`模型列表 API 错误 ${res.status}: ${text.slice(0, 400)}`);
    }
    return extractModels(JSON.parse(text));
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error("浏览器直连失败：该 API 可能未允许跨域请求。");
    }
    throw error;
  }
}

// 通用生图代理(Cloudflare Worker)。配置后,「服务端中转」模式改为:
// 浏览器 → 本代理(带CORS、等待无时长限制) → 用户自己的生图API,
// 不再经过 Netlify 函数(其流式响应有 60s 硬上限,慢生图必死且中转站照样计费)。
// 留空 = 关闭,沿用 Netlify 心跳流式路由。自部署请配置自己的代理地址。
export const IMAGE_GEN_PROXY_URL = (process.env.NEXT_PUBLIC_IMAGE_GEN_PROXY_URL || "").trim().replace(/\/+$/, "");

async function generateImageDirect(params: {
  settings: ImageGenerationSettings;
  prompt: string;
  referenceImageDataUrl: string | null;
  signal?: AbortSignal;
  /** 走通用代理:请求发往代理地址,真实上游放进 x-upstream-base-url 头 */
  proxyBaseUrl?: string;
}): Promise<ImageGenerationApiResponse> {
  const { settings, prompt, referenceImageDataUrl, signal, proxyBaseUrl } = params;
  throwIfAborted(signal);
  const hasReference = Boolean(referenceImageDataUrl);
  const url = buildImageUrl(proxyBaseUrl || settings.baseUrl, hasReference ? "edits" : "generations");
  const headers: Record<string, string> = { Authorization: `Bearer ${settings.apiKey}` };
  if (proxyBaseUrl) headers["x-upstream-base-url"] = normalizeBaseUrl(settings.baseUrl);
  let body: BodyInit;

  if (hasReference) {
    const converted = dataUrlToBlob(referenceImageDataUrl || "");
    if (!converted) throw new Error("参考图格式无效");
    const form = new FormData();
    form.set("model", settings.model);
    form.set("prompt", prompt);
    if (settings.size && settings.size !== "auto") form.set("size", settings.size);
    if (settings.quality && settings.quality !== "auto") form.set("quality", settings.quality);
    form.append("image", converted.blob, `reference.${imageExtension(converted.mimeType)}`);
    body = form;
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify({
      model: settings.model,
      prompt,
      ...(settings.size && settings.size !== "auto" ? { size: settings.size } : {}),
      ...(settings.quality && settings.quality !== "auto" ? { quality: settings.quality } : {}),
    });
  }

  // 总超时 360s,外部 signal 联动;防止上游悬挂导致界面永久转圈。
  // 部分中转的按次生图（如 gpt-image 系）单张实测 3~5 分钟,180s 会在完成前掐断(钱照扣图丢失)。
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => controller.abort(), 360_000);
  try {
    return await parseImageGenerationResponse(await fetch(url, { method: "POST", headers, body, signal: controller.signal }), signal);
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) {
      throw new Error(proxyBaseUrl ? "生图代理超时（360 秒未返回）" : "生图请求超时（360 秒未返回）");
    }
    if (error instanceof TypeError) {
      throw new Error(proxyBaseUrl ? "生图代理连接失败" : "浏览器直连失败：该 API 可能未允许跨域请求。");
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

// 「代理中转」模式:配置了通用代理(CF Worker)就只走它——用户选择什么模式就走什么链路,
// 不做隐藏回落(不再兜底到 Netlify 函数,那会消耗站点额度且有 60s 上限)。
// 常量未配置时保留旧的 Netlify 心跳流式路由(自部署无 Worker 的场景)。
//
// Netlify 心跳路由是站点额度的最大计算开销之一(每张图占用函数 30~120s),而不少
// 选了「服务端转发」的用户,其生图 API 其实允许跨域。因此走 Netlify 前先试一次
// 浏览器直连:直连因 CORS 失败(预检被拒,真实请求未发出,上游不会计费)才回落
// 到服务端,并按 baseUrl 记住失败结果,本次会话内不再重复探测。
// 「代理中转」模式:配置了通用代理(CF Worker)就只走它；未配置时浏览器直连。
// 原「服务端转发」(/api/image-generation) 分支已移除——本项目无服务端运行时,统一浏览器直连。
async function generateImageViaServerOrProxy(params: {
  settings: ImageGenerationSettings;
  prompt: string;
  referenceImageDataUrl: string | null;
  signal?: AbortSignal;
}): Promise<ImageGenerationApiResponse> {
  if (IMAGE_GEN_PROXY_URL) {
    try {
      return await generateImageDirect({ ...params, proxyBaseUrl: IMAGE_GEN_PROXY_URL });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("生图代理连接失败")) {
        throw new Error("生图代理连接失败:当前网络可能无法访问代理服务器(部分地区需开启代理),或稍后重试。");
      }
      throw error;
    }
  }
  return generateImageDirect(params);
}

/** 懒编码：原图 -> encode-vibe 编码 base64（官方 /ai/encode-vibe，中转站兼容 /v1 前缀）。 */
async function encodeVibeImage(params: {
  apiKey: string;
  baseUrl: string;
  image: string;
  informationExtracted: number;
  model: string;
  signal?: AbortSignal;
}): Promise<string> {
  const base = normalizeBaseUrl(params.baseUrl || NOVELAI_DEFAULT_BASE_URL);
  const body = JSON.stringify({
    image: params.image,
    information_extracted: params.informationExtracted,
    model: params.model,
  });
  const headers: Record<string, string> = {
    Authorization: `Bearer ${params.apiKey}`,
    "Content-Type": "application/json",
  };
  const candidates = /novelai\.net/i.test(base)
    ? [`${base}/ai/encode-vibe`]
    : [`${base}/v1/ai/encode-vibe`, `${base}/ai/encode-vibe`];
  let lastError: Error | null = null;
  for (const url of candidates) {
    try {
      const res = await fetch(url, { method: "POST", headers, body, signal: params.signal });
      if (res.status === 404 || res.status === 405) { lastError = new Error(`encode-vibe 接口不存在（${url}）`); continue; }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`encode-vibe 编码失败 ${res.status}: ${text.slice(0, 160)}`);
      }
      const buf = await res.arrayBuffer();
      if (buf.byteLength === 0) throw new Error("encode-vibe 返回为空");
      let binary = "";
      const uint8 = new Uint8Array(buf);
      for (let i = 0; i < uint8.length; i++) binary += String.fromCharCode(uint8[i]);
      return btoa(binary);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("encode-vibe 接口不存在")) { lastError = error; continue; }
      throw error;
    }
  }
  throw lastError || new Error("encode-vibe 编码失败");
}

async function generateNovelAiDirect(params: {
  apiKey: string;
  baseUrl: string;
  preset: NovelAiPreset;
  prompt: string;
  /** 已启用的 Vibe 参考图（base64，不含 data: 前缀）。 */
  vibeImages?: { image: string; informationExtracted: number; referenceStrength: number }[];
  signal?: AbortSignal;
}): Promise<ImageGenerationApiResponse> {
  const { apiKey, preset, prompt, signal } = params;
  throwIfAborted(signal);

  const { width, height } = getNovelAiResolution(preset.resolution);
  const vibes = (params.vibeImages || []).slice(0, 4);

  // NovelAI 原生格式（官方 image.novelai.net 与兼容中转站通用）。
  const url = `${normalizeBaseUrl(params.baseUrl || NOVELAI_DEFAULT_BASE_URL)}/ai/generate-image`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  const body = JSON.stringify({
    input: prompt,
    model: normalizeNovelAiModel(preset.model),
    action: "generate",
    parameters: {
      width,
      height,
      scale: normalizeNovelAiScale(preset.scale),
      sampler: normalizeNovelAiSampler(preset.sampler),
      steps: normalizeNovelAiSteps(preset.steps),
      n_samples: 1,
      ucPreset: 0,
      qualityToggle: preset.qualityToggle !== false,
      sm: preset.smea === true,
      sm_dyn: preset.smeaDyn === true,
      dynamic_thresholding: false,
      ...(vibes.length > 0 && normalizeNovelAiModel(preset.model).includes("nai-diffusion-3") ? {
        // V3：单值字段
        reference_image: vibes[0].image,
        reference_information_extracted: vibes[0].informationExtracted,
        reference_strength: vibes[0].referenceStrength,
        normalize_reference_strength: true,
      } : {}),
      ...(vibes.length > 0 && !normalizeNovelAiModel(preset.model).includes("nai-diffusion-3") ? {
        // V4/V4.5：三个平行数组按下标一一对应，编码只认 encode-vibe 结果
        use_reference_image: true,
        reference_image_multiple: vibes.map(v => v.image),
        reference_information_extracted_multiple: vibes.map(v => v.informationExtracted),
        reference_strength_multiple: vibes.map(v => v.referenceStrength),
        normalize_reference_strength_multiple: true,
      } : {}),
      controlnet_strength: 1,
      legacy: false,
      add_original_image: false,
      uncond_scale: 1,
      cfg_rescale: 0,
      noise_schedule: normalizeNovelAiNoiseSchedule(preset.noiseSchedule),
      negative_prompt: preset.negativePrompt || "",
    },
  });

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => controller.abort(), 180_000);

  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`NovelAI 接口报错 ${res.status}: ${errText.slice(0, 200)}`);
    }

    const arrayBuf = await res.arrayBuffer();
    const uint8 = new Uint8Array(arrayBuf);
    const isZip = (uint8[0] === 0x50 && uint8[1] === 0x4b && uint8[2] === 0x03 && uint8[3] === 0x04)
      || (res.headers.get("content-type") || "").toLowerCase().includes("zip");

    if (isZip) {
      const zip = await JSZip.loadAsync(arrayBuf);
      const files = Object.keys(zip.files);
      const pngFile = files.find(f => f.endsWith(".png")) || files[0];
      if (!pngFile) throw new Error("NovelAI 返回的压缩包内未找到图片");
      const b64 = await zip.files[pngFile].async("base64");
      return { b64, mimeType: "image/png" };
    }

    let binary = "";
    for (let i = 0; i < uint8.length; i++) {
      binary += String.fromCharCode(uint8[i]);
    }
    return { b64: btoa(binary), mimeType: res.headers.get("content-type") || "image/png" };
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) {
      throw new Error("NovelAI 直连请求超时（180 秒未返回）");
    }
    if (error instanceof TypeError) {
      throw new Error("NovelAI 直连失败：接口可能未允许浏览器跨域 (CORS) 请求。");
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

export async function fetchNovelAiModels(apiKey: string, baseUrl?: string): Promise<string[]> {
  const token = apiKey.trim();
  if (!token) throw new Error("请先填写 NovelAI API Token。");
  const base = (baseUrl || NOVELAI_DEFAULT_BASE_URL).trim();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    // 官方通道：验证 Token 并返回内置常用模型列表。
    if (!base || /image\.novelai\.net/i.test(base)) {
      const res = await fetch("https://image.novelai.net/user/data", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        if (res.status === 401 || res.status === 403) {
          throw new Error("NovelAI API Token 无效或已失效，请重新获取后再试。");
        }
        throw new Error(`NovelAI Token 验证失败 ${res.status}${detail ? `: ${detail.slice(0, 160)}` : ""}`);
      }
      return [...NOVELAI_COMMON_MODELS];
    }

    // 中转站：拉取 /models 模型列表，优先展示 Novel 类模型。
    const res = await fetch(`${normalizeBaseUrl(base)}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new Error("API Key 无效或已失效，请重新填写后再试。");
      }
      throw new Error(`模型列表请求失败 ${res.status}: ${text.slice(0, 200)}`);
    }
    const models = extractModels(JSON.parse(text));
    if (models.length === 0) return [...NOVELAI_COMMON_MODELS];
    const novelModels = models.filter(m => /novel|nai|diffusion|v[345]/i.test(m));
    return novelModels.length > 0
      ? Array.from(new Set([...novelModels, ...NOVELAI_COMMON_MODELS]))
      : models;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("请求超时，请检查网络或接口地址后重试。");
    }
    if (error instanceof TypeError) {
      throw new Error("浏览器直连失败：该接口可能未允许跨域请求。");
    }
    if (error instanceof SyntaxError) {
      throw new Error("模型列表响应解析失败：该接口可能不是 OpenAI 兼容 /models 格式。");
    }
    if (error instanceof Error) throw error;
    throw new Error("验证失败，请检查网络后重试。");
  } finally {
    clearTimeout(timeout);
  }
}

/** 用户本人专属生图设定在 characterReferences 里的固定 key（复用角色设定结构）。 */
export const USER_IMAGE_REFERENCE_KEY = "__user__";

export async function generateImageFromConfiguredApi(params: {
  description: string;
  characterId?: string;
  /** 内容所属 APP；用于按“角色 > APP > 全局”解析生图方案。 */
  appId?: string;
  useReferenceImage?: boolean;
  settings?: ImageGenerationSettings;
  signal?: AbortSignal;
  /** 透传失败/不可用的具体原因（配置缺失、API 报错等），供 UI 展示 */
  onError?: (message: string) => void;
  /** 跳过角色/用户形象特征提示词注入（共创等以正文人物形象为准的场景） */
  skipAppearancePrompts?: boolean;
}): Promise<ImageGenerationResult | null> {
  const reportError = (message: string) => { try { params.onError?.(message); } catch { /* ignore */ } };
  const storedSettings = params.settings ?? loadImageGenerationSettings();
  // 显式传入 settings 的配置测试/工具调用保持原样；正常业务调用才读取绑定。
  const settings = params.settings
    ? storedSettings
    : applyImageGenerationBinding(
        storedSettings,
        resolveBinding(loadBindingConfig(), params.characterId, params.appId).imageConfigId,
      );
  if (!settings.enabled) { reportError("生图功能未启用（生图设置里的总开关已关闭）"); return null; }

  const description = params.description.trim();
  if (!description) { reportError("画面描述为空"); return null; }

  // NovelAI 模式
  if (settings.provider === "novelai") {
    const naiApiKey = settings.novelai?.apiKey?.trim();
    if (!naiApiKey) { reportError("未配置 NovelAI API Key"); return null; }

    const presets = settings.novelai?.presets && settings.novelai.presets.length > 0
      ? settings.novelai.presets
      : [DEFAULT_NOVELAI_PRESET];
    const activePreset = presets.find(p => p.id === settings.novelai?.activePresetId) || presets[0];

    const positiveParts: string[] = [];
    if (activePreset.positivePrompt?.trim()) positiveParts.push(activePreset.positivePrompt.trim());
    const novelAiCharacterReference = params.characterId
      ? settings.characterReferences?.[params.characterId]
      : undefined;
    const characterFeaturePrompt = !params.skipAppearancePrompts
      && novelAiCharacterReference?.novelAiFeaturePromptEnabled !== false
      ? novelAiCharacterReference?.featurePrompt?.trim()
      : "";
    if (characterFeaturePrompt) positiveParts.push(characterFeaturePrompt);
    // 用户本人专属特征：只在画面确实涉及用户本人/多人同框时注入（不依赖 characterId），
    // 受用户卡片上的 NAI 开关控制；纯角色单人生图不再混入用户形象，避免特征融合/交替；
    // skipAppearancePrompts 场景（共创等以正文人物形象为准）不注入
    const userReference = settings.characterReferences?.[USER_IMAGE_REFERENCE_KEY];
    const shouldInjectUserAppearance = !params.skipAppearancePrompts
      && userReference?.novelAiFeaturePromptEnabled !== false
      && (!params.characterId || descriptionMentionsUser(description));
    const userFeaturePrompt = shouldInjectUserAppearance
      ? userReference?.featurePrompt?.trim() || ""
      : "";
    if (userFeaturePrompt) {
      positiveParts.push(userFeaturePrompt);
      console.log("[image-generation] 注入用户形象提示词（画面涉及用户/多人同框）");
    } else if (params.characterId && !params.skipAppearancePrompts) {
      console.log("[image-generation] 跳过用户形象提示词（纯角色单人生图）");
    }
    if (description) positiveParts.push(description);
    if (characterFeaturePrompt && hasOutfitHint(description)) positiveParts.push("outfit as described in scene prompt");
    const rawJoined = positiveParts.join(", ");
    // NAI 提示词只认英文：含 CJK 时兜底清理（移除汉字/CJK标点），避免接口 400
    const fullPrompt = /[\u4e00-\u9fff\u3040-\u30ff\u3400-\u4dbf\uf900-\ufaff]/.test(rawJoined)
      ? sanitizeNovelAiPrompt(rawJoined)
      : rawJoined;

    // Vibe 编码解析：有 encoded 直接用（缓存命中）；纯原图条目懒编码并回填缓存。
    const normalizedNaiModel = normalizeNovelAiModel(activePreset.model);
    const vibeImages: { image: string; informationExtracted: number; referenceStrength: number }[] = [];
    const enabledVibes = (settings.novelai?.vibes || []).filter(v => v.enabled !== false).slice(0, 4);
    let vibesDirty = false;
    const nextVibes = [...(settings.novelai?.vibes || [])];
    for (const vibe of enabledVibes) {
      const info = Math.max(0, Math.min(1, vibe.informationExtracted ?? 1));
      const strength = Math.max(0, Math.min(1, vibe.referenceStrength ?? 0.6));
      let encoded: string | null = null;
      if (vibe.encoded && vibe.encodedModel === normalizedNaiModel && vibe.encodedInfo === info) {
        encoded = vibe.encoded;
      } else if (vibe.encoded && !vibe.encodedModel) {
        // 导入的官方编码：直接复用（无缓存键，视为通用）
        encoded = vibe.encoded;
      } else if (vibe.assetId) {
        const dataUrl = await getChatImageFromIndexedDB(vibe.assetId).catch(() => null);
        if (dataUrl) {
          const rawImage = dataUrl.replace(/^data:[^;]+;base64,/, "");
          encoded = await encodeVibeImage({
            apiKey: naiApiKey,
            baseUrl: settings.novelai?.baseUrl || "",
            image: rawImage,
            informationExtracted: info,
            model: normalizedNaiModel,
            signal: params.signal,
          });
          const idx = nextVibes.findIndex(x => x.id === vibe.id);
          if (idx >= 0) nextVibes[idx] = { ...nextVibes[idx], encoded, encodedModel: normalizedNaiModel, encodedInfo: info };
          vibesDirty = true;
        }
      }
      if (encoded) vibeImages.push({ image: encoded, informationExtracted: info, referenceStrength: strength });
    }
    if (vibesDirty && settings.novelai) {
      // 编码结果回写持久化，下次生成免重编（缓存键 = 图片 + 信息提取强度 + 模型）
      try {
        saveImageGenerationSettings({ ...settings, novelai: { ...settings.novelai, vibes: nextVibes } });
        settings.novelai.vibes = nextVibes;
      } catch {
        // 持久化失败不影响本次生成
      }
    }

    const data = await generateNovelAiDirect({
      apiKey: naiApiKey,
      baseUrl: settings.novelai?.baseUrl || "",
      preset: activePreset,
      prompt: fullPrompt,
      vibeImages,
      signal: params.signal,
    });

    throwIfAborted(params.signal);
    const mimeType = data.mimeType || "image/png";
    const blob = base64ToBlob(data.b64, mimeType);
    throwIfAborted(params.signal);
    const mediaRef = await storeMediaBlob(blob, mimeType, "image");
    throwIfAborted(params.signal);
    return {
      mediaRef,
      dataUrl: `data:${mimeType};base64,${data.b64}`,
      blob,
      mimeType,
      prompt: fullPrompt,
      usedReferenceImage: false,
      revisedPrompt: data.revisedPrompt,
    };
  }

  // OpenAI 兼容模式：使用当前激活预设（旧配置由存储层迁移后仍保持兼容）
  const openaiPreset = settings.openaiPresets?.find(preset => preset.id === settings.activeOpenAiPresetId)
    || settings.openaiPresets?.[0];
  const openaiSettings = openaiPreset ? { ...settings, ...openaiPreset } : settings;
  if (!openaiSettings.apiKey.trim() || !openaiSettings.baseUrl.trim() || !openaiSettings.model.trim()) {
    reportError("OpenAI 兼容生图未配置完整（API Key / Base URL / 模型）");
    return null;
  }

  const userReference = settings.characterReferences?.[USER_IMAGE_REFERENCE_KEY];
  const reference = params.characterId ? settings.characterReferences?.[params.characterId] : undefined;
  // 参考图来源：优先角色参考图；角色未上传时回退用户本人参考图
  const referenceSource = reference?.assetId ? reference : userReference;
  // 「非自拍不使用参考图」开关已从生图设置页删除：参考图启用后始终参与生成
  const shouldUseReference = Boolean(
    params.useReferenceImage
    && referenceSource?.assetId
    && referenceSource.enabled !== false,
  );
  const rawReferenceImageDataUrl = shouldUseReference && referenceSource?.assetId
    ? await getChatImageFromIndexedDB(referenceSource.assetId)
    : null;
  throwIfAborted(params.signal);
  const referenceImageDataUrl = rawReferenceImageDataUrl
    ? await normalizeReferenceImageForEdit(rawReferenceImageDataUrl, referenceSource?.faceCrop)
    : null;
  throwIfAborted(params.signal);
  const characterPrompt = !params.skipAppearancePrompts ? reference?.featurePrompt?.trim() || "" : "";
  // 用户固定外观只在画面确实涉及用户本人/多人同框时注入，避免纯角色生图被用户形象污染
  const shouldInjectUserAppearance = !params.skipAppearancePrompts
    && (!params.characterId || descriptionMentionsUser(description));
  const userPrompt = shouldInjectUserAppearance ? userReference?.featurePrompt?.trim() || "" : "";
  if (userPrompt) console.log("[image-generation] 注入用户固定外观（画面涉及用户/多人同框）");
  // 描述已明确服装时，固定外观仅约束长相，服饰以本次场景描述为准
  const appearanceSuffix = hasOutfitHint(description) ? "\n(服饰/服装以场景描述为准)" : "";
  const appearanceLines = [
    characterPrompt ? `【角色固定外观】${characterPrompt}` : "",
    userPrompt ? `【用户固定外观】${userPrompt}` : "",
  ].filter(Boolean).join("\n");
  const prompt = mergePrompt(
    appearanceLines ? `${description}\n\n${appearanceLines}${appearanceSuffix}` : description,
    openaiSettings.extraPrompt,
  );

  const data = await generateImageViaServerOrProxy({ settings: openaiSettings, prompt, referenceImageDataUrl, signal: params.signal });

  throwIfAborted(params.signal);
  const mimeType = data.mimeType || "image/png";
  const blob = base64ToBlob(data.b64, mimeType);
  throwIfAborted(params.signal);
  const mediaRef = await storeMediaBlob(blob, mimeType, "image");
  throwIfAborted(params.signal);
  return {
    mediaRef,
    dataUrl: `data:${mimeType};base64,${data.b64}`,
    blob,
    mimeType,
    prompt,
    usedReferenceImage: Boolean(referenceImageDataUrl),
    revisedPrompt: data.revisedPrompt,
  };
}

export function generatedImageFilename(description: string, mimeType = "image/png"): string {
  const safe = description
    .replace(/\s+/g, "-")
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9_-]+/g, "")
    .slice(0, 28) || "generated-image";
  return `${safe}.${imageExtension(mimeType)}`;
}

export function hasCharacterReferenceImage(characterId?: string): boolean {
  if (!characterId) return false;
  const settings = loadImageGenerationSettings();
  const ref = settings.characterReferences?.[characterId];
  return Boolean(ref?.assetId);
}

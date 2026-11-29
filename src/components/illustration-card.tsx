// 共享剧情/共创插图卡片：[插图:desc|mediaRef] 标签的可视化卡片。
// 三态渲染：成图 / 失败（含具体原因）+重新生成 / 未生成+生成按钮 / 生成中进度条。
import { useEffect, useState } from "react";
import { getChatImageFromIndexedDB } from "@/lib/chat-asset-storage";
import { loadMediaObjectUrl } from "@/lib/media-cache-storage";

async function resolveIllustrationImage(mediaRef: string): Promise<string | null> {
  // 统一生图入口返回的是 media-store://mc_xxx（AiPhoneMediaCacheDB），须走 media-cache 读取；
  // 兼容旧 asset:// 主题资产引用。
  if (mediaRef.startsWith("media-store://")) return loadMediaObjectUrl(mediaRef);
  return getChatImageFromIndexedDB(mediaRef);
}

export type IllustrationRetryFn = (
  desc: string,
  onError?: (message: string) => void,
) => boolean | Promise<boolean>;

export function IllustrationCard({
  desc,
  mediaRef,
  onRetry,
}: {
  desc: string;
  mediaRef: string | null;
  onRetry?: IllustrationRetryFn;
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [failReason, setFailReason] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    setFailed(false);
    setFailReason(null);
    setDataUrl(null);
    if (!mediaRef) return () => { alive = false; };
    resolveIllustrationImage(mediaRef)
      .then((url) => {
        if (!alive) {
          if (url && url.startsWith("blob:")) URL.revokeObjectURL(url);
          return;
        }
        if (url) {
          objectUrl = url.startsWith("blob:") ? url : null;
          setDataUrl(url);
        } else {
          console.warn("[illustration-card] mediaRef 无法读取（存储中不存在）:", mediaRef.slice(0, 32));
          setFailed(true);
        }
      })
      .catch((error) => {
        console.warn("[illustration-card] mediaRef 读取异常:", error);
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [mediaRef]);

  const startGenerate = () => {
    if (generating) return;
    setGenerating(true);
    setFailed(false);
    setFailReason(null);
    setProgress(8);
    // 进度条：前段快速爬升到 85%，等待真实生图返回；成功后由 mediaRef 变化触发图片加载。
    const timer = window.setInterval(() => {
      setProgress((value) => (value < 85 ? value + Math.max(1, Math.round((90 - value) / 12)) : value));
    }, 600);
    Promise.resolve(onRetry?.(desc, (message) => setFailReason(message || null)))
      .then((ok) => {
        if (!ok) setFailed(true);
      })
      .catch((error) => {
        setFailReason(error instanceof Error ? error.message : String(error));
        setFailed(true);
      })
      .finally(() => {
        window.clearInterval(timer);
        setProgress(100);
        window.setTimeout(() => {
          setGenerating(false);
          setProgress(0);
        }, 400);
      });
  };

  return (
    <figure className={`story-illustration-card${dataUrl ? " story-illustration-card-ready" : ""}`}>
      {dataUrl ? (
        <img src={dataUrl} alt={desc} loading="lazy" />
      ) : failed ? (
        <div className="story-illustration-fallback">
          <span className="story-illustration-fallback-label">配图生成失败</span>
          {failReason && <span className="story-illustration-fallback-reason">{failReason}</span>}
          <button
            type="button"
            className="story-illustration-retry"
            onClick={(event) => { event.stopPropagation(); startGenerate(); }}
          >
            重新生成
          </button>
        </div>
      ) : generating ? (
        <div className="story-illustration-skeleton">
          <span className="story-illustration-skeleton-label">配图生成中 {progress}%</span>
          <div className="story-illustration-progress">
            <div className="story-illustration-progress-bar" style={{ width: `${progress}%` }} />
          </div>
        </div>
      ) : (
        <div className="story-illustration-skeleton">
          <span className="story-illustration-skeleton-label">
            {mediaRef ? "配图加载中…" : "本条剧情暂无配图"}
          </span>
          {!mediaRef && onRetry && (
            <button
              type="button"
              className="story-illustration-retry"
              onClick={(event) => { event.stopPropagation(); startGenerate(); }}
            >
              生成配图
            </button>
          )}
        </div>
      )}
      <figcaption className="story-illustration-caption">{desc}</figcaption>
    </figure>
  );
}

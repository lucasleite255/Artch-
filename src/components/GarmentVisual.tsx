import React, { useState, useEffect, useRef } from 'react';
import { Play } from 'lucide-react';
import { Product } from '../types/catalog';
import { isUploadMediaUrl, useResolvedMediaUrl } from '../lib/mediaResolver';

interface GarmentVisualProps {
  product: Product;
  angleIndex?: number;
  forceImage?: boolean;
  showVideoControls?: boolean;
  className?: string;
}

export const GarmentVisual: React.FC<GarmentVisualProps> = ({
  product,
  angleIndex = 0,
  forceImage = false,
  showVideoControls = false,
  className = '',
}) => {
  const imageCandidates = React.useMemo(() => {
    const rawList =
      angleIndex === 0
        ? [product.cover, ...product.images]
        : [product.images[angleIndex], product.cover, ...product.images];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of rawList) {
      const clean = (item || '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      result.push(clean);
    }
    return result;
  }, [product.cover, product.images, angleIndex]);

  const candidatesKey = imageCandidates.join('|');
  const [candidateIndex, setCandidateIndex] = useState(0);
  const src = imageCandidates[candidateIndex] || '';

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const triedImageFallbackRef = useRef(false);
  const triedVideoFallbackRef = useRef(false);
  const [failed, setFailed] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);

  useEffect(() => {
    setCandidateIndex(0);
    setFailed(false);
    triedImageFallbackRef.current = false;
  }, [candidatesKey]);

  useEffect(() => {
    setFailed(false);
    triedImageFallbackRef.current = false;
  }, [src]);

  useEffect(() => {
    setVideoFailed(false);
    setIsPlaying(false);
    triedVideoFallbackRef.current = false;
  }, [product.videoUrl, product.coverType]);

  const trimmedVideoUrl = product.videoUrl?.trim() || '';
  const wantsVideoCover =
    !forceImage &&
    angleIndex === 0 &&
    product.coverType === 'video' &&
    Boolean(trimmedVideoUrl) &&
    !videoFailed;

  const {
    url: resolvedImageUrl,
    resolving: resolvingImage,
    failed: imageResolveFailed,
    fallbackFromFirestore: fallbackImage,
  } = useResolvedMediaUrl(src);

  useEffect(() => {
    if (imageResolveFailed && candidateIndex + 1 < imageCandidates.length) {
      setCandidateIndex((prev) => prev + 1);
    }
  }, [imageResolveFailed, candidateIndex, imageCandidates.length]);

  const {
    url: resolvedVideoUrl,
    failed: videoResolveFailed,
    fallbackFromFirestore: fallbackVideo,
  } = useResolvedMediaUrl(wantsVideoCover ? trimmedVideoUrl : '');

  const shouldRenderVideoElement = wantsVideoCover && Boolean(resolvedVideoUrl) && !videoResolveFailed;

  useEffect(() => {
    if (!shouldRenderVideoElement) return;
    const el = videoRef.current;
    if (!el) return;

    el.defaultMuted = true;
    el.muted = true;
    el.playsInline = true;
    el.setAttribute('muted', '');
    el.setAttribute('playsinline', '');
    el.setAttribute('webkit-playsinline', '');

    const attemptPlay = () => {
      if (!el.paused) {
        setIsPlaying(true);
        return;
      }
      el.muted = true;
      const promise = el.play();
      if (promise && typeof promise.catch === 'function') {
        promise.catch(() => {
          // Browser policy / low-power mode prevented immediate autoplay
        });
      }
    };

    attemptPlay();
    const timer = window.setTimeout(attemptPlay, 200);

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            attemptPlay();
          }
        },
        { threshold: 0.15 }
      );
      observer.observe(el);
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        attemptPlay();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [shouldRenderVideoElement, resolvedVideoUrl]);

  if (shouldRenderVideoElement && resolvedVideoUrl) {
    const tryManualPlay = (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const el = videoRef.current;
      if (!el) return;
      el.muted = true;
      void el.play().catch(() => {});
    };

    return (
      <div className="relative w-full h-full bg-[#0E2636]">
        <video
          ref={videoRef}
          key={resolvedVideoUrl}
          src={resolvedVideoUrl}
          poster={resolvedImageUrl || undefined}
          autoPlay
          muted
          loop
          playsInline
          preload="auto"
          controls={showVideoControls}
          aria-label={product.name}
          onLoadedMetadata={() => {
            const el = videoRef.current;
            if (el) {
              el.muted = true;
              void el.play().catch(() => {});
            }
          }}
          onCanPlay={() => {
            const el = videoRef.current;
            if (el && el.paused) {
              el.muted = true;
              void el.play().catch(() => {});
            }
          }}
          onPlaying={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          onError={() => {
            if (isUploadMediaUrl(trimmedVideoUrl) && !triedVideoFallbackRef.current) {
              triedVideoFallbackRef.current = true;
              fallbackVideo();
              return;
            }
            setVideoFailed(true);
          }}
          className={`w-full h-full object-cover ${className}`}
        />
        {!showVideoControls && !isPlaying && (
          <span
            role="button"
            tabIndex={0}
            onClick={tryManualPlay}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                const el = videoRef.current;
                if (el) {
                  el.muted = true;
                  void el.play().catch(() => {});
                }
              }
            }}
            aria-label={`Reproduzir vídeo de ${product.name}`}
            className="absolute bottom-2.5 right-2.5 w-8 h-8 bg-[#152F40]/85 text-white grid place-items-center border border-white/30 hover:bg-[#152F40] transition-colors cursor-pointer"
          >
            <Play className="w-3.5 h-3.5 fill-white" />
          </span>
        )}
      </div>
    );
  }

  const isEditorialPhoto = Boolean(product.blackFriday || src.includes('/black-friday/'));
  const isCustomOrUploaded = src.startsWith('https://') || src.startsWith('/uploads/');

  if (resolvingImage && src && !failed && !imageResolveFailed) {
    return (
      <div
        className={`w-full h-full bg-[#F1F4F6] animate-pulse ${className}`}
        aria-label={product.name}
      />
    );
  }

  if (!failed && !imageResolveFailed && resolvedImageUrl) {
    return (
      <img
        src={resolvedImageUrl}
        alt={product.name}
        width={480}
        height={600}
        loading={angleIndex === 0 ? 'lazy' : undefined}
        onError={() => {
          if (isUploadMediaUrl(src) && !triedImageFallbackRef.current) {
            triedImageFallbackRef.current = true;
            fallbackImage();
            return;
          }
          if (candidateIndex + 1 < imageCandidates.length) {
            setCandidateIndex((prev) => prev + 1);
            return;
          }
          setFailed(true);
        }}
        className={`w-full h-full object-cover ${
          isEditorialPhoto || isCustomOrUploaded ? 'object-[center_18%]' : 'object-center'
        } ${className}`}
      />
    );
  }

  return (
    <div
      className={`w-full h-full flex flex-col items-center justify-center p-4 text-center bg-[#F5F6F5] text-[#566773] ${className}`}
      role="img"
      aria-label={product.name}
    >
      <span className="text-[11px] uppercase tracking-wider">{product.brand || 'Artchê'}</span>
      <span className="text-xs text-[#152F40] mt-1 font-medium">{product.name}</span>
    </div>
  );
};

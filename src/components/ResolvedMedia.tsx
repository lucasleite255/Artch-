import React, { useEffect, useMemo, useRef, useState } from 'react';
import { isUploadMediaUrl, useResolvedMediaUrl } from '../lib/mediaResolver';

export interface ResolvedImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  src?: string;
  fallbackSrcs?: string[];
  onPrimaryError?: () => void;
}

export const ResolvedImage: React.FC<ResolvedImageProps> = ({
  src,
  fallbackSrcs,
  onPrimaryError,
  onError,
  className = '',
  alt = '',
  ...rest
}) => {
  const candidates = useMemo(() => {
    const list: string[] = [];
    const seen = new Set<string>();
    const add = (candidate?: string) => {
      const clean = (candidate || '').trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      list.push(clean);
    };
    add(src);
    if (fallbackSrcs) {
      for (const fb of fallbackSrcs) add(fb);
    }
    return list;
  }, [src, fallbackSrcs]);

  const candidatesKey = candidates.join('|');
  const [candidateIndex, setCandidateIndex] = useState(0);
  const triedFirestoreForIndexRef = useRef(-1);

  useEffect(() => {
    setCandidateIndex(0);
    triedFirestoreForIndexRef.current = -1;
  }, [candidatesKey]);

  const activeRawSrc = candidates[candidateIndex] || '';
  const { url, resolving, failed, fallbackFromFirestore } = useResolvedMediaUrl(activeRawSrc);

  useEffect(() => {
    if (!failed) return;
    if (candidateIndex === 0) {
      onPrimaryError?.();
    }
    if (candidateIndex + 1 < candidates.length) {
      setCandidateIndex((idx) => idx + 1);
      return;
    }
    if (onError) {
      onError({} as React.SyntheticEvent<HTMLImageElement, Event>);
    }
  }, [failed, candidateIndex, candidates.length, onPrimaryError, onError]);

  if (resolving || !url) {
    return (
      <div
        aria-hidden={alt ? undefined : true}
        aria-label={alt || undefined}
        className={`bg-[#F5F6F5] ${className}`}
      />
    );
  }

  return (
    <img
      {...rest}
      src={url}
      alt={alt}
      className={className}
      onError={(e) => {
        if (isUploadMediaUrl(activeRawSrc) && triedFirestoreForIndexRef.current !== candidateIndex) {
          triedFirestoreForIndexRef.current = candidateIndex;
          fallbackFromFirestore();
          return;
        }
        if (candidateIndex === 0) {
          onPrimaryError?.();
        }
        if (candidateIndex + 1 < candidates.length) {
          setCandidateIndex((idx) => idx + 1);
          return;
        }
        onError?.(e);
      }}
    />
  );
};

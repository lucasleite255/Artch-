import React, { useEffect, useRef } from 'react';
import { isUploadMediaUrl, useResolvedMediaUrl } from '../lib/mediaResolver';

export interface ResolvedImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  src?: string;
}

export const ResolvedImage: React.FC<ResolvedImageProps> = ({
  src,
  onError,
  className = '',
  alt = '',
  ...rest
}) => {
  const { url, resolving, failed, fallbackFromFirestore } = useResolvedMediaUrl(src);
  const triedFallbackRef = useRef(false);

  useEffect(() => {
    triedFallbackRef.current = false;
  }, [src]);

  useEffect(() => {
    if (failed && onError) {
      onError({} as React.SyntheticEvent<HTMLImageElement, Event>);
    }
  }, [failed, onError]);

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
        if (isUploadMediaUrl(src) && !triedFallbackRef.current) {
          triedFallbackRef.current = true;
          fallbackFromFirestore();
          return;
        }
        onError?.(e);
      }}
    />
  );
};

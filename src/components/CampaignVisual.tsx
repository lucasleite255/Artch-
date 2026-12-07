import React, { useEffect, useRef, useState } from 'react';
import { HeroSlide } from '../types/catalog';
import { isUploadMediaUrl, useResolvedMediaUrl } from '../lib/mediaResolver';

export type CampaignSlideVariant = 'black-friday' | 'casal' | 'moda' | 'mala' | 'loja';

const SLIDE_ASSETS: Record<
  CampaignSlideVariant,
  { src: string; alt: string; isStore?: boolean; positionClass?: string }
> = {
  'black-friday': {
    src: '/assets/black-friday/banner-black-friday.png',
    alt: 'Arte da campanha Black Friday Artchê, inspirada nas peças enviadas',
    positionClass: 'object-cover object-center',
  },
  casal: {
    src: '/assets/campaign/inverno-casal.png',
    alt: 'Campanha ilustrativa: casal com casaco de lã, jaqueta e botas em um destino de inverno',
    positionClass: 'object-cover object-[76%_22%] md:object-center',
  },
  moda: {
    src: '/assets/campaign/moda-inverno.png',
    alt: 'Campanha ilustrativa: look com casaco claro, cachecol e mala para viagem de inverno',
    positionClass: 'object-cover object-[82%_18%] md:object-[center_30%]',
  },
  mala: {
    src: '/assets/campaign/mala-inverno.png',
    alt: 'Campanha ilustrativa: mala com peças térmicas, tricô, jaqueta, luvas e botas de inverno',
    positionClass: 'object-cover object-[74%_40%] md:object-[center_32%]',
  },
  loja: {
    src: '/assets/campaign/loja-restaurada.png',
    alt: 'Fachada da loja Artchê na Asa Sul — fotografia restaurada',
    isStore: true,
  },
};

const ASSET_BY_URL = new Map(Object.values(SLIDE_ASSETS).map((item) => [item.src, item]));

export const CampaignHeroBackdrop: React.FC<{ variant: CampaignSlideVariant }> = ({ variant }) => {
  const asset = SLIDE_ASSETS[variant];
  const [failed, setFailed] = useState(false);

  if (failed) {
    return <div className="absolute inset-0 bg-[#152F40]" aria-hidden="true" />;
  }

  if (asset.isStore) {
    return (
      <div className="absolute inset-0 bg-[#152F40] overflow-hidden" aria-hidden="true">
        <img
          src={asset.src}
          alt={asset.alt}
          width={939}
          height={1675}
          onError={() => setFailed(true)}
          className="absolute inset-0 md:inset-auto md:right-[max(40px,calc((100vw-1240px)/2))] md:top-6 w-full md:w-[40%] h-full md:h-[calc(100%-48px)] object-cover md:object-contain object-[center_40%]"
        />
      </div>
    );
  }

  return (
    <img
      src={asset.src}
      alt={asset.alt}
      width={2172}
      height={724}
      onError={() => setFailed(true)}
      className={`absolute inset-0 w-full h-full ${asset.positionClass || 'object-cover'}`}
    />
  );
};

const FOCAL_POINT_CLASS: Record<NonNullable<HeroSlide['focalPoint']>, string> = {
  top: 'object-[center_18%]',
  center: 'object-center',
  bottom: 'object-[center_82%]',
  left: 'object-[20%_center]',
  right: 'object-[80%_center]',
};

export const HeroSlideMedia: React.FC<{
  slide: Pick<
    HeroSlide,
    'title' | 'mediaType' | 'imageUrl' | 'mobileImageUrl' | 'focalPoint' | 'imageFit' | 'videoUrl'
  >;
  isActive?: boolean;
  viewport?: 'auto' | 'desktop' | 'mobile';
}> = ({ slide, isActive = true, viewport = 'auto' }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const triedVideoFallbackRef = useRef(false);
  const triedImageFallbackRef = useRef(false);
  const [failedImage, setFailedImage] = useState(false);
  const [failedVideo, setFailedVideo] = useState(false);

  const mobileSrc = slide.mobileImageUrl?.trim() || '';
  const desktopSrc = slide.imageUrl?.trim() || '';
  const videoSrcRaw = slide.videoUrl?.trim() || '';
  const rawPrimarySrc =
    viewport === 'mobile' && mobileSrc ? mobileSrc : desktopSrc || mobileSrc;

  const {
    url: resolvedPrimarySrc,
    failed: primaryImgResolveFailed,
    fallbackFromFirestore: fallbackPrimaryImg,
  } = useResolvedMediaUrl(rawPrimarySrc);

  const { url: resolvedMobileSrc } = useResolvedMediaUrl(
    viewport === 'auto' && mobileSrc && desktopSrc && mobileSrc !== desktopSrc ? mobileSrc : ''
  );

  const {
    url: resolvedVideoSrc,
    failed: videoResolveFailed,
    fallbackFromFirestore: fallbackVideo,
  } = useResolvedMediaUrl(slide.mediaType === 'video' ? videoSrcRaw : '');

  useEffect(() => {
    setFailedImage(false);
    triedImageFallbackRef.current = false;
  }, [desktopSrc, mobileSrc, viewport]);

  useEffect(() => {
    setFailedVideo(false);
    triedVideoFallbackRef.current = false;
  }, [videoSrcRaw]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || slide.mediaType !== 'video' || !resolvedVideoSrc) return;
    el.defaultMuted = true;
    el.muted = true;
    el.playsInline = true;
    if (isActive) {
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, [isActive, slide.mediaType, resolvedVideoSrc]);

  const focalClass = slide.focalPoint ? FOCAL_POINT_CLASS[slide.focalPoint] : null;
  const fitMode = slide.imageFit === 'contain' ? 'contain' : 'cover';

  if (slide.mediaType === 'video' && resolvedVideoSrc && !failedVideo && !videoResolveFailed) {
    return (
      <video
        ref={videoRef}
        key={resolvedVideoSrc}
        src={resolvedVideoSrc}
        poster={resolvedPrimarySrc || undefined}
        muted
        loop
        playsInline
        autoPlay
        preload="auto"
        onCanPlay={() => {
          if (isActive) {
            videoRef.current?.play().catch(() => {});
          }
        }}
        onError={() => {
          if (isUploadMediaUrl(videoSrcRaw) && !triedVideoFallbackRef.current) {
            triedVideoFallbackRef.current = true;
            fallbackVideo();
            return;
          }
          setFailedVideo(true);
        }}
        className={`absolute inset-0 w-full h-full ${
          fitMode === 'contain' ? 'object-contain bg-[#152F40]' : 'object-cover'
        } ${focalClass || 'object-center'}`}
      />
    );
  }

  if (failedImage || primaryImgResolveFailed || !resolvedPrimarySrc) {
    return <div className="absolute inset-0 bg-[#152F40]" aria-hidden="true" />;
  }

  const preset = ASSET_BY_URL.get(rawPrimarySrc);
  const handleImgError = () => {
    if (isUploadMediaUrl(rawPrimarySrc) && !triedImageFallbackRef.current) {
      triedImageFallbackRef.current = true;
      fallbackPrimaryImg();
      return;
    }
    setFailedImage(true);
  };

  if (preset?.isStore && !slide.focalPoint && slide.imageFit !== 'contain') {
    return (
      <div className="absolute inset-0 bg-[#152F40] overflow-hidden" aria-hidden="true">
        <img
          src={resolvedPrimarySrc}
          alt={slide.title || preset.alt}
          width={939}
          height={1675}
          onError={handleImgError}
          className="absolute inset-0 md:inset-auto md:right-[max(40px,calc((100vw-1240px)/2))] md:top-6 w-full md:w-[40%] h-full md:h-[calc(100%-48px)] object-cover md:object-contain object-[center_40%]"
        />
      </div>
    );
  }

  const positionClass =
    focalClass ||
    (preset?.positionClass
      ? preset.positionClass.replace(/\bobject-cover\b/g, '').trim()
      : 'object-center');

  const renderResponsiveImg = (extraClassName: string, decorative = false) => {
    const imgEl = (
      <img
        src={resolvedPrimarySrc}
        alt={decorative ? '' : slide.title || preset?.alt || 'Banner Artchê'}
        aria-hidden={decorative ? true : undefined}
        width={2172}
        height={724}
        onError={decorative ? undefined : handleImgError}
        className={extraClassName}
      />
    );

    if (viewport === 'auto' && resolvedMobileSrc && desktopSrc && mobileSrc !== desktopSrc) {
      return (
        <picture>
          <source media="(max-width: 767px)" srcSet={resolvedMobileSrc} />
          {imgEl}
        </picture>
      );
    }
    return imgEl;
  };

  if (fitMode === 'contain') {
    return (
      <div className="absolute inset-0 bg-[#152F40] overflow-hidden">
        {renderResponsiveImg(
          'absolute inset-0 w-full h-full object-cover object-center opacity-35 blur-2xl scale-110 pointer-events-none',
          true
        )}
        {renderResponsiveImg(
          `relative z-[1] w-full h-full object-contain ${positionClass}`
        )}
      </div>
    );
  }

  return renderResponsiveImg(`absolute inset-0 w-full h-full object-cover ${positionClass}`);
};

export const StorefrontGraphic: React.FC<{ className?: string }> = ({ className = '' }) => (
  <img
    src="/assets/campaign/loja-restaurada.png"
    alt="Fachada da loja Artchê, na Asa Sul em Brasília — fotografia restaurada"
    width={480}
    height={600}
    loading="lazy"
    className={`w-full aspect-[4/5] object-cover object-[center_35%] block ${className}`}
  />
);

export const EditorialLayersGraphic: React.FC<{ className?: string }> = ({ className = '' }) => (
  <img
    src="/assets/campaign/mala-inverno.png"
    alt="Mala de inverno com roupas e acessórios — imagem ilustrativa"
    width={900}
    height={800}
    loading="lazy"
    className={`w-full h-full max-h-[440px] object-cover object-right ${className}`}
  />
);

const COLLECTION_IMAGES: Record<'feminino' | 'masculino' | 'infantil', { src: string; alt: string; w: number; h: number }> = {
  feminino: {
    src: '/assets/categories/feminino-artche.png',
    alt: 'Look feminino com casaco xadrez na loja Artchê',
    w: 400,
    h: 500,
  },
  masculino: {
    src: '/assets/categories/masculino-artche.png',
    alt: 'Look masculino com sobretudo marrom na loja Artchê',
    w: 400,
    h: 500,
  },
  infantil: {
    src: '/assets/categories/infantil-artche.png',
    alt: 'Look infantil com jaqueta Columbia rosa',
    w: 480,
    h: 600,
  },
};

export const CollectionCardBackdrop: React.FC<{
  slug: 'feminino' | 'masculino' | 'infantil';
}> = ({ slug }) => {
  const item = COLLECTION_IMAGES[slug];
  return (
    <img
      src={item.src}
      alt={item.alt}
      width={item.w}
      height={item.h}
      loading="lazy"
      className="w-full h-full object-cover object-top transition-transform duration-500 ease-out group-hover:scale-[1.035]"
    />
  );
};

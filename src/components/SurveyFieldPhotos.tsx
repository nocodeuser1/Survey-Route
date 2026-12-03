import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, ImageOff, Loader2, X } from 'lucide-react';
import ModalPortal from './ModalPortal';
import { getSurveyPhotoSrc } from '../lib/offlineSyncEngine';
import { surveyPhotoKey, type SurveyPhotoEntry } from '../lib/surveyDataMerge';

/**
 * Photos saved on a custom-survey field (Hands-Free captures). Stored photos
 * live in the private survey-photos bucket and need a signed URL; older ones
 * are inline base64. Thumbnails open a full-screen viewer.
 */
export default function SurveyFieldPhotos({ photos }: { photos: SurveyPhotoEntry[] }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  // Escape closes the viewer; arrow keys step through photos.
  useEffect(() => {
    if (openIndex === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenIndex(null);
      else if (e.key === 'ArrowRight') setOpenIndex(i => (i === null ? i : (i + 1) % photos.length));
      else if (e.key === 'ArrowLeft') setOpenIndex(i => (i === null ? i : (i - 1 + photos.length) % photos.length));
      else return;
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [openIndex === null, photos.length]);

  if (photos.length === 0) return null;

  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
        {photos.length} saved {photos.length === 1 ? 'photo' : 'photos'}
      </p>
      <div className="flex flex-wrap gap-2">
        {photos.map((photo, index) => (
          <button
            key={surveyPhotoKey(photo)}
            type="button"
            onClick={() => setOpenIndex(index)}
            className="h-16 w-16 overflow-hidden rounded-lg border border-gray-200 bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-gray-600 dark:bg-gray-700"
            aria-label={photo.caption ? `Open photo: ${photo.caption}` : `Open photo ${index + 1}`}
          >
            <SurveyPhotoImage photo={photo} className="h-full w-full object-cover" />
          </button>
        ))}
      </div>

      {openIndex !== null && photos[openIndex] && (
        <ModalPortal>
          <div
            className="fixed inset-0 flex flex-col bg-black/90 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
            // Opens over the survey sheet and facility details, which sit at
            // zIndex 999999 (same pattern as ManagementSignaturePagePickerModal).
            style={{ zIndex: 9999999 }}
            role="dialog"
            aria-modal="true"
            onClick={() => setOpenIndex(null)}
          >
            <div className="flex items-center justify-between px-4 py-3 text-white">
              <span className="text-sm">{openIndex + 1} / {photos.length}</span>
              <button
                type="button"
                onClick={() => setOpenIndex(null)}
                className="rounded-full p-2 hover:bg-white/10"
                aria-label="Close photo"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="relative flex min-h-0 flex-1 items-center justify-center px-12" onClick={e => e.stopPropagation()}>
              <SurveyPhotoImage
                photo={photos[openIndex]}
                className="max-h-full max-w-full rounded-lg object-contain"
              />
              {photos.length > 1 && (
                <>
                  <button
                    type="button"
                    onClick={() => setOpenIndex((openIndex - 1 + photos.length) % photos.length)}
                    className="absolute left-2 top-1/2 -translate-y-1/2 rounded-full bg-white/10 p-2 text-white hover:bg-white/20"
                    aria-label="Previous photo"
                  >
                    <ChevronLeft className="h-6 w-6" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenIndex((openIndex + 1) % photos.length)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full bg-white/10 p-2 text-white hover:bg-white/20"
                    aria-label="Next photo"
                  >
                    <ChevronRight className="h-6 w-6" />
                  </button>
                </>
              )}
            </div>
            {photos[openIndex].caption && (
              <p className="px-4 py-3 text-center text-sm text-white/90" onClick={e => e.stopPropagation()}>
                {photos[openIndex].caption}
              </p>
            )}
          </div>
        </ModalPortal>
      )}
    </div>
  );
}

function SurveyPhotoImage({ photo, className }: { photo: SurveyPhotoEntry; className: string }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    setSrc(undefined);
    void getSurveyPhotoSrc(photo).then(url => {
      if (!cancelled) setSrc(url);
    });
    return () => { cancelled = true; };
  }, [photo.path, photo.url]);

  if (src === undefined) {
    return (
      <span className="flex h-full w-full items-center justify-center text-gray-400">
        <Loader2 className="h-4 w-4 animate-spin" />
      </span>
    );
  }
  if (!src) {
    return (
      <span className="flex h-full w-full items-center justify-center text-gray-400" title="Photo unavailable offline">
        <ImageOff className="h-4 w-4" />
      </span>
    );
  }
  return <img src={src} alt={photo.caption || 'Survey photo'} className={className} />;
}

import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeftRight, ChevronDown, ChevronUp, X } from 'lucide-react';
import type { Facility } from '../lib/supabase';
import type { CoordinateDiagnostic, CoordinateIssueKind } from '../utils/coordinates';

export interface InvalidCoordFacilityItem {
  facility: Facility;
  diagnostic: CoordinateDiagnostic;
}

export interface MapInvalidCoordsBannerProps {
  items: InvalidCoordFacilityItem[];
  onSaveCoordinates: (
    facilityId: string,
    latitude: number,
    longitude: number,
  ) => Promise<void> | void;
  onOpenFacility?: (facility: Facility) => void;
}

function stopMapEvent(e: React.SyntheticEvent): void {
  e.stopPropagation();
}

function getDiagnosticBadge(kind: CoordinateIssueKind): {
  label: string;
  className: string;
} {
  switch (kind) {
    case 'missing':
      return {
        label: 'Missing',
        className:
          'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200',
      };
    case 'zero_sentinel':
      return {
        label: '0, 0',
        className:
          'bg-orange-100 text-orange-800 dark:bg-orange-900/50 dark:text-orange-200',
      };
    case 'likely_swapped_us':
      return {
        label: 'Swapped Lat/Lng',
        className:
          'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200',
      };
    case 'out_of_range':
    default:
      return {
        label: 'Out of Range',
        className:
          'bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-200',
      };
  }
}

interface InvalidCoordRowProps {
  item: InvalidCoordFacilityItem;
  onSaveCoordinates: (
    facilityId: string,
    latitude: number,
    longitude: number,
  ) => Promise<void> | void;
  onOpenFacility?: (facility: Facility) => void;
}

function InvalidCoordRow({
  item,
  onSaveCoordinates,
  onOpenFacility,
}: InvalidCoordRowProps) {
  const { facility, diagnostic } = item;
  const [latInput, setLatInput] = useState(() =>
    facility.latitude !== null && facility.latitude !== undefined
      ? String(facility.latitude)
      : '',
  );
  const [lngInput, setLngInput] = useState(() =>
    facility.longitude !== null && facility.longitude !== undefined
      ? String(facility.longitude)
      : '',
  );
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLatInput(
      facility.latitude !== null && facility.latitude !== undefined
        ? String(facility.latitude)
        : '',
    );
    setLngInput(
      facility.longitude !== null && facility.longitude !== undefined
        ? String(facility.longitude)
        : '',
    );
    setError(null);
  }, [facility.id, facility.latitude, facility.longitude]);

  const badge = getDiagnosticBadge(diagnostic.kind);

  const savePair = async (lat: number, lng: number) => {
    setIsSaving(true);
    setError(null);
    try {
      await onSaveCoordinates(facility.id, lat, lng);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to save coordinates';
      setError(message);
    } finally {
      setIsSaving(false);
    }
  };

  const handleManualSave = async () => {
    const trimmedLat = latInput.trim();
    const trimmedLng = lngInput.trim();
    if (!trimmedLat || !trimmedLng) {
      setError('Enter both latitude and longitude.');
      return;
    }

    const lat = Number(trimmedLat);
    const lng = Number(trimmedLng);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      setError('Coordinates must be valid numbers.');
      return;
    }

    if (lat === 0 && lng === 0) {
      setError('Coordinates cannot be 0, 0.');
      return;
    }

    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      setError('Lat must be -90..90 and Lng -180..180.');
      return;
    }

    await savePair(lat, lng);
  };

  return (
    <div className="rounded-lg border border-gray-200 bg-gray-50/70 p-2.5 dark:border-gray-700/80 dark:bg-gray-800/60 space-y-2">
      <div className="flex items-start justify-between gap-2">
        {onOpenFacility ? (
          <button
            type="button"
            onClick={() => onOpenFacility(facility)}
            className="min-w-0 truncate text-left text-xs font-semibold text-blue-600 hover:underline dark:text-blue-400"
            title={facility.name}
          >
            {facility.name}
          </button>
        ) : (
          <span
            className="min-w-0 truncate text-xs font-semibold text-gray-900 dark:text-white"
            title={facility.name}
          >
            {facility.name}
          </span>
        )}
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
        >
          {badge.label}
        </span>
      </div>

      {diagnostic.suggestedSwap && (
        <button
          type="button"
          disabled={isSaving}
          onClick={() =>
            void savePair(
              diagnostic.suggestedSwap!.lat,
              diagnostic.suggestedSwap!.lng,
            )
          }
          className="flex w-full min-h-9 max-sm:min-h-11 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
          <span>
            Swap → {diagnostic.suggestedSwap.lat.toFixed(5)},{' '}
            {diagnostic.suggestedSwap.lng.toFixed(5)}
          </span>
        </button>
      )}

      <div className="flex items-center gap-1.5">
        <input
          type="text"
          inputMode="decimal"
          value={latInput}
          onChange={e => {
            setLatInput(e.target.value);
            if (error) setError(null);
          }}
          placeholder="Lat"
          aria-label={`Latitude for ${facility.name}`}
          className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2 py-1.5 text-xs text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none dark:border-gray-600 dark:bg-gray-900 dark:text-white dark:placeholder:text-gray-500"
        />
        <input
          type="text"
          inputMode="decimal"
          value={lngInput}
          onChange={e => {
            setLngInput(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleManualSave();
            }
          }}
          placeholder="Lng"
          aria-label={`Longitude for ${facility.name}`}
          className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2 py-1.5 text-xs text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none dark:border-gray-600 dark:bg-gray-900 dark:text-white dark:placeholder:text-gray-500"
        />
        <button
          type="button"
          disabled={isSaving}
          onClick={() => void handleManualSave()}
          className="shrink-0 min-h-8 max-sm:min-h-11 rounded-md bg-blue-600 px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isSaving ? 'Saving...' : 'Save'}
        </button>
      </div>

      {error && (
        <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}

export function MapInvalidCoordsBanner({
  items,
  onSaveCoordinates,
  onOpenFacility,
}: MapInvalidCoordsBannerProps) {
  const [isDismissed, setIsDismissed] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const prevCountRef = useRef(items.length);

  useEffect(() => {
    if (items.length > prevCountRef.current) {
      setIsDismissed(false);
    }
    prevCountRef.current = items.length;
  }, [items.length]);

  if (items.length === 0 || isDismissed) {
    return null;
  }

  return (
    <div
      onWheel={stopMapEvent}
      onMouseDown={stopMapEvent}
      onDoubleClick={stopMapEvent}
      onClick={stopMapEvent}
      className="absolute right-3 top-3 z-[530] w-[calc(100%-4.5rem)] max-w-[420px]"
    >
      <div className="rounded-xl border border-amber-300/90 bg-amber-50/95 px-3.5 py-2.5 text-amber-950 shadow-lg backdrop-blur-md dark:border-amber-700/70 dark:bg-amber-950/90 dark:text-amber-100">
        <div className="flex items-start gap-2.5">
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-xs leading-relaxed">
              There{' '}
              {items.length === 1
                ? 'is 1 facility'
                : `are ${items.length} facilities`}{' '}
              with missing or invalid map coordinates. Only facilities with
              valid coordinates are displayed.
            </p>
            <button
              type="button"
              onClick={() => setIsExpanded(prev => !prev)}
              aria-expanded={isExpanded}
              className="inline-flex min-h-7 max-sm:min-h-11 items-center gap-1 text-xs font-semibold text-amber-900 underline decoration-amber-600/60 underline-offset-2 hover:text-amber-700 dark:text-amber-200 dark:hover:text-white"
            >
              <span>View &amp; Fix ({items.length})</span>
              {isExpanded ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
          <button
            type="button"
            onClick={() => setIsDismissed(true)}
            aria-label="Dismiss invalid coordinates banner"
            className="flex h-7 w-7 max-sm:h-11 max-sm:w-11 shrink-0 items-center justify-center rounded-md text-amber-700 hover:bg-amber-200/60 hover:text-amber-950 dark:text-amber-300 dark:hover:bg-amber-900/60 dark:hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {isExpanded && (
        <div className="mt-2 max-h-64 overflow-y-auto space-y-2.5 rounded-xl border border-gray-200 bg-white p-3 shadow-2xl dark:border-gray-700 dark:bg-gray-900">
          {items.map(item => (
            <InvalidCoordRow
              key={item.facility.id}
              item={item}
              onSaveCoordinates={onSaveCoordinates}
              onOpenFacility={onOpenFacility}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default MapInvalidCoordsBanner;

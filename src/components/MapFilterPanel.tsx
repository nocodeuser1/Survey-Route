import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { SlidersHorizontal, X } from 'lucide-react';
import {
  isMapFilterActive,
  MAP_BUCKET_META,
  type MapColorMode,
  type MapComplianceBucket,
  type MapEffectiveSurveyKind,
  type MapFilterState,
  type MapRegionDimension,
  type MapStatusLens,
} from '../utils/mapStatusEngine';

export interface RegionOptionCount {
  label: string;
  count: number;
}

export interface MapFilterPanelProps {
  isOpen: boolean;
  onToggleOpen: () => void;
  filter: MapFilterState;
  onChange: (next: MapFilterState) => void;
  effectiveKind: MapEffectiveSurveyKind;
  canAccessLdar: boolean;
  hasActiveRoute: boolean;
  focusedLabel?: string | null;
  bucketCounts: Record<MapComplianceBucket, number>;
  regionOptions: RegionOptionCount[];
  filteredFacilitiesCount: number;
  totalMappedFacilitiesCount: number;
  onRouteFilteredFacilities?: () => void;
  /** How many filtered facilities are not on the route yet; defaults to filteredFacilitiesCount. */
  routeableFilteredCount?: number;
  /** Disables "Add Filtered to Route" (e.g. while a route change is saving). */
  routeActionsDisabled?: boolean;
  isFullScreen?: boolean;
  /** Leaflet control container to render the toggle into, so it stacks with the map controls. */
  toggleContainer?: HTMLElement | null;
}

const BUCKET_ORDER: MapComplianceBucket[] = [
  'overdue',
  'due_soon',
  'upcoming',
  'no_deadline',
];

const DUE_SOON_PRESETS = [5, 14, 30, 60] as const;

const REGION_DIMENSION_OPTIONS: Array<{ value: MapRegionDimension; label: string }> = [
  { value: 'region_basin', label: 'Region / State' },
  { value: 'state', label: 'State' },
  { value: 'county', label: 'County' },
  { value: 'facility_group', label: 'Group' },
];

function stopMapEvent(e: React.SyntheticEvent): void {
  e.stopPropagation();
}

export function MapFilterPanel({
  isOpen,
  onToggleOpen,
  filter,
  onChange,
  effectiveKind,
  canAccessLdar,
  hasActiveRoute,
  focusedLabel,
  bucketCounts,
  regionOptions,
  filteredFacilitiesCount,
  totalMappedFacilitiesCount,
  onRouteFilteredFacilities,
  routeableFilteredCount,
  routeActionsDisabled = false,
  isFullScreen = false,
  toggleContainer = null,
}: MapFilterPanelProps) {
  const addableCount = routeableFilteredCount ?? filteredFacilitiesCount;
  const [isEditingDueSoon, setIsEditingDueSoon] = useState(false);
  const [dueSoonDraft, setDueSoonDraft] = useState(String(filter.dueSoonDays));
  const [regionSearch, setRegionSearch] = useState('');

  useEffect(() => {
    setDueSoonDraft(String(filter.dueSoonDays));
  }, [filter.dueSoonDays]);

  const filterActive = isMapFilterActive(filter);

  const lensOptions = useMemo<Array<{ value: MapStatusLens; label: string }>>(() => {
    if (effectiveKind === 'ldar') {
      return [
        { value: 'surveys', label: 'Surveys' },
        { value: 'leaks', label: 'Leaks' },
        { value: 'both', label: 'Both' },
      ];
    }
    if (effectiveKind === 'all' || effectiveKind === 'custom') {
      const options: Array<{ value: MapStatusLens; label: string }> = [
        { value: 'inspections', label: 'Inspections' },
        { value: 'plans', label: 'Plans' },
      ];
      if (canAccessLdar) {
        options.push({ value: 'leaks', label: 'Leaks' });
      }
      options.push({ value: 'both', label: 'Both' });
      return options;
    }
    return [];
  }, [effectiveKind, canAccessLdar]);

  const filteredRegions = useMemo(() => {
    const query = regionSearch.trim().toLowerCase();
    if (!query) return regionOptions;
    return regionOptions.filter(option =>
      option.label.toLowerCase().includes(query),
    );
  }, [regionOptions, regionSearch]);

  const handleReset = () => {
    onChange({
      ...filter,
      statusLens: 'both',
      enabledBuckets: {
        overdue: true,
        due_soon: true,
        upcoming: true,
        no_deadline: true,
      },
      selectedRegions: null,
    });
  };

  const handleColorModeChange = (colorMode: MapColorMode) => {
    if (filter.colorMode === colorMode) return;
    onChange({ ...filter, colorMode });
  };

  const handleLensChange = (statusLens: MapStatusLens) => {
    if (filter.statusLens === statusLens) return;
    onChange({ ...filter, statusLens });
  };

  const handleToggleBucket = (bucket: MapComplianceBucket) => {
    onChange({
      ...filter,
      enabledBuckets: {
        ...filter.enabledBuckets,
        [bucket]: !filter.enabledBuckets[bucket],
      },
    });
  };

  const handleApplyDueSoon = () => {
    const parsed = Number(dueSoonDraft.trim());
    if (!Number.isFinite(parsed)) {
      setDueSoonDraft(String(filter.dueSoonDays));
      setIsEditingDueSoon(false);
      return;
    }
    const clamped = Math.max(1, Math.min(365, Math.round(parsed)));
    setDueSoonDraft(String(clamped));
    onChange({ ...filter, dueSoonDays: clamped });
    setIsEditingDueSoon(false);
  };

  const handleSelectDueSoonPreset = (days: number) => {
    setDueSoonDraft(String(days));
    onChange({ ...filter, dueSoonDays: days });
    setIsEditingDueSoon(false);
  };

  const handleRegionDimensionChange = (regionDimension: MapRegionDimension) => {
    if (filter.regionDimension === regionDimension) return;
    setRegionSearch('');
    onChange({
      ...filter,
      regionDimension,
      selectedRegions: null,
    });
  };

  const handleSelectAllRegions = () => {
    if (regionOptions.length === 0) return;
    onChange({
      ...filter,
      selectedRegions: regionOptions.map(option => option.label),
    });
  };

  const handleClearRegions = () => {
    onChange({
      ...filter,
      selectedRegions: null,
    });
  };

  const handleToggleRegion = (label: string) => {
    if (filter.selectedRegions === null) {
      onChange({
        ...filter,
        selectedRegions: [label],
      });
      return;
    }
    const exists = filter.selectedRegions.includes(label);
    const nextSelected = exists
      ? filter.selectedRegions.filter(item => item !== label)
      : [...filter.selectedRegions, label];

    onChange({
      ...filter,
      selectedRegions: nextSelected.length === 0 ? null : nextSelected,
    });
  };

  const renderBucketLabel = (bucket: MapComplianceBucket): React.ReactNode => {
    switch (bucket) {
      case 'overdue':
        return 'Overdue';
      case 'due_soon':
        return (
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>Due in {filter.dueSoonDays} days or less</span>
            <button
              type="button"
              onClick={e => {
                e.preventDefault();
                e.stopPropagation();
                setIsEditingDueSoon(prev => !prev);
              }}
              className="text-[11px] font-semibold text-blue-600 hover:underline dark:text-blue-400"
            >
              Update
            </button>
          </span>
        );
      case 'upcoming':
        return `Due in more than ${filter.dueSoonDays} days`;
      case 'no_deadline':
        return 'No deadline set';
    }
  };

  const toggleButton = (
      <button
        type="button"
        onClick={e => {
          stopMapEvent(e);
          onToggleOpen();
        }}
        onWheel={stopMapEvent}
        onMouseDown={stopMapEvent}
        onDoubleClick={stopMapEvent}
        aria-label="Toggle map filters"
        aria-expanded={isOpen}
        title="Map Filters"
        className={`${toggleContainer ? 'relative' : 'absolute left-2.5 top-[9.5rem] z-[520]'} flex h-11 w-11 items-center justify-center rounded-lg border shadow-md transition-colors ${
          isOpen || filterActive
            ? 'border-blue-600 bg-blue-600 text-white hover:border-blue-500 hover:bg-blue-500 dark:border-blue-500 dark:bg-blue-600 dark:text-white dark:hover:bg-blue-500'
            : 'border-gray-300 bg-white text-gray-700 hover:border-blue-500 hover:text-blue-600 dark:border-gray-600 dark:bg-gray-800 dark:text-white dark:hover:border-blue-400 dark:hover:text-blue-400'
        }`}
      >
        <SlidersHorizontal className="h-4 w-4" />
        {filterActive && (
          <span
            className="absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-amber-400 ring-2 ring-white dark:ring-gray-900"
            aria-hidden="true"
          />
        )}
      </button>
  );

  return (
    <>
      {toggleContainer ? createPortal(toggleButton, toggleContainer) : toggleButton}

      {isOpen && (
        <div
          onWheel={stopMapEvent}
          onMouseDown={stopMapEvent}
          onDoubleClick={stopMapEvent}
          onClick={stopMapEvent}
          role="region"
          aria-label="Map filters"
          // Fullscreen: the route stats bar and the floating exit / drive /
          // follow row sit over the bottom of the map, so the sheet stops above
          // them (5.5rem + a 44px button row + a gap) instead of hiding its
          // footer under them.
          className={`absolute left-16 top-3 z-[525] w-[284px] overflow-y-auto rounded-xl border border-gray-200/90 bg-white/95 p-3.5 shadow-2xl backdrop-blur-md dark:border-gray-700 dark:bg-gray-900/95 max-sm:left-2.5 max-sm:right-2.5 max-sm:top-auto max-sm:w-auto ${
            isFullScreen
              ? 'max-h-[calc(100%-5.5rem-env(safe-area-inset-bottom))] max-sm:bottom-[calc(8.75rem+env(safe-area-inset-bottom))] max-sm:max-h-[calc(100%-9.5rem-env(safe-area-inset-bottom))]'
              : 'max-h-[calc(100%-1.5rem)] max-sm:bottom-3 max-sm:max-h-[62%]'
          }`}
        >
          {/* 1. Header */}
          {focusedLabel && (
            <div
              className="mb-1 truncate border-b border-gray-100 pb-1 text-[11px] font-medium text-gray-500 dark:border-gray-800 dark:text-gray-400"
              title={focusedLabel}
            >
              {focusedLabel}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-gray-100 dark:border-gray-800">
            <h3 className="text-xs font-bold text-gray-900 dark:text-white">
              Filters
            </h3>
            <div className="flex items-center gap-1.5">
              {filterActive && (
                <button
                  type="button"
                  onClick={handleReset}
                  className="min-h-8 max-sm:min-h-11 rounded-md px-2 text-[11px] font-semibold text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/50"
                >
                  Reset
                </button>
              )}
              <button
                type="button"
                onClick={onToggleOpen}
                aria-label="Close filters"
                className="flex h-8 w-8 max-sm:h-11 max-sm:w-11 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 hover:text-gray-800 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="space-y-3.5 pt-3">
            {/* 2. Color Pins By Toggle */}
            {hasActiveRoute && (
              <div>
                <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                  Color Pins By
                </div>
                <div className="grid grid-cols-2 rounded-lg border border-gray-200 bg-gray-100 p-0.5 dark:border-gray-700 dark:bg-gray-800">
                  <button
                    type="button"
                    onClick={() => handleColorModeChange('status')}
                    className={`min-h-8 max-sm:min-h-11 rounded-md px-2 text-[11px] font-semibold transition-colors ${
                      filter.colorMode === 'status'
                        ? 'bg-blue-600 text-white shadow-sm'
                        : 'text-gray-700 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white'
                    }`}
                  >
                    Status Colors
                  </button>
                  <button
                    type="button"
                    onClick={() => handleColorModeChange('route_day')}
                    className={`min-h-8 max-sm:min-h-11 rounded-md px-2 text-[11px] font-semibold transition-colors ${
                      filter.colorMode === 'route_day'
                        ? 'bg-blue-600 text-white shadow-sm'
                        : 'text-gray-700 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white'
                    }`}
                  >
                    Route Days
                  </button>
                </div>
              </div>
            )}

            {/* 3. STATUS Section */}
            <div>
              <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                STATUS
              </div>

              {lensOptions.length > 0 && (
                <div className="mb-2.5 flex overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700">
                  {lensOptions.map((option, index) => {
                    const active = filter.statusLens === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => handleLensChange(option.value)}
                        className={`flex-1 min-h-8 max-sm:min-h-11 px-1.5 text-[11px] font-semibold transition-colors ${
                          index > 0
                            ? 'border-l border-gray-200 dark:border-gray-700'
                            : ''
                        } ${
                          active
                            ? 'bg-blue-600 text-white'
                            : 'bg-white text-gray-700 hover:bg-gray-50 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700'
                        }`}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="space-y-1.5">
                {BUCKET_ORDER.map(bucket => {
                  const checked = Boolean(filter.enabledBuckets[bucket]);
                  const count = bucketCounts[bucket] ?? 0;
                  const ringStyle =
                    bucket === 'no_deadline'
                      ? undefined
                      : { borderColor: MAP_BUCKET_META[bucket].ringColor };
                  const ringClass =
                    bucket === 'no_deadline'
                      ? 'border-[#1F2937] dark:border-[#9CA3AF]'
                      : '';

                  return (
                    <div key={bucket}>
                      <label className="flex min-h-8 max-sm:min-h-11 cursor-pointer items-center justify-between gap-2 rounded-md px-1 py-0.5 hover:bg-gray-50 dark:hover:bg-gray-800/70">
                        <span className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleBucket(bucket)}
                            className="h-3.5 w-3.5 shrink-0 rounded border-gray-300 text-blue-600 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-800"
                          />
                          <span
                            className={`h-3.5 w-3.5 shrink-0 rounded-full border-[3.5px] bg-transparent ${ringClass}`}
                            style={ringStyle}
                            aria-hidden="true"
                          />
                          <span className="text-xs text-gray-800 dark:text-gray-200 leading-snug">
                            {renderBucketLabel(bucket)}
                          </span>
                        </span>
                        <span className="shrink-0 rounded-full bg-gray-100 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-gray-600 dark:bg-gray-800 dark:text-gray-300">
                          {count}
                        </span>
                      </label>

                      {bucket === 'due_soon' && isEditingDueSoon && (
                        <div className="mt-1.5 ml-5 rounded-lg border border-blue-200 bg-blue-50/70 p-2 dark:border-blue-800/70 dark:bg-blue-950/40">
                          <div className="mb-1.5 flex flex-wrap gap-1">
                            {DUE_SOON_PRESETS.map(days => (
                              <button
                                key={days}
                                type="button"
                                onClick={() => handleSelectDueSoonPreset(days)}
                                className={`rounded px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                                  filter.dueSoonDays === days
                                    ? 'bg-blue-600 text-white'
                                    : 'bg-white text-gray-700 border border-gray-200 hover:border-blue-400 dark:bg-gray-800 dark:text-gray-200 dark:border-gray-700'
                                }`}
                              >
                                {days}d
                              </button>
                            ))}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="number"
                              min={1}
                              max={365}
                              value={dueSoonDraft}
                              onChange={e => setDueSoonDraft(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleApplyDueSoon();
                                }
                              }}
                              aria-label="Due soon threshold in days"
                              className="w-16 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-900 focus:border-blue-500 focus:outline-none dark:border-gray-600 dark:bg-gray-800 dark:text-white"
                            />
                            <span className="text-[11px] text-gray-500 dark:text-gray-400">
                              days
                            </span>
                            <button
                              type="button"
                              onClick={handleApplyDueSoon}
                              className="ml-auto rounded bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-500"
                            >
                              Apply
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 4. REGION Section */}
            <div className="border-t border-gray-100 pt-3 dark:border-gray-800">
              <div className="mb-2 flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">
                    REGION
                  </span>
                  <select
                    aria-label="Region dimension"
                    value={filter.regionDimension}
                    onChange={e =>
                      handleRegionDimensionChange(e.target.value as MapRegionDimension)
                    }
                    className="max-w-[118px] truncate rounded border border-gray-200 bg-white px-1.5 py-0.5 text-[11px] font-medium text-gray-700 focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200"
                  >
                    {REGION_DIMENSION_OPTIONS.map(opt => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {filter.selectedRegions === null ? (
                  <button
                    type="button"
                    onClick={handleSelectAllRegions}
                    disabled={regionOptions.length === 0}
                    className="shrink-0 text-[11px] font-semibold text-blue-600 hover:underline disabled:cursor-not-allowed disabled:opacity-40 dark:text-blue-400"
                  >
                    Select all
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleClearRegions}
                    className="shrink-0 text-[11px] font-semibold text-blue-600 hover:underline dark:text-blue-400"
                  >
                    Clear
                  </button>
                )}
              </div>

              <input
                type="text"
                value={regionSearch}
                onChange={e => setRegionSearch(e.target.value)}
                placeholder={`Search ${regionOptions.length} Regions...`}
                aria-label="Search regions"
                className="mb-2 w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-white dark:placeholder:text-gray-500"
              />

              <div className="max-h-36 overflow-y-auto space-y-1 pr-0.5">
                {filteredRegions.length === 0 ? (
                  <div className="py-2 text-center text-[11px] text-gray-400 dark:text-gray-500">
                    No matching regions
                  </div>
                ) : (
                  filteredRegions.map(option => {
                    const isChecked =
                      filter.selectedRegions !== null &&
                      filter.selectedRegions.includes(option.label);

                    return (
                      <label
                        key={option.label}
                        className="flex min-h-7 max-sm:min-h-11 cursor-pointer items-center justify-between gap-2 rounded-md px-1 py-0.5 hover:bg-gray-50 dark:hover:bg-gray-800/70"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => handleToggleRegion(option.label)}
                            className="h-3.5 w-3.5 shrink-0 rounded border-gray-300 text-blue-600 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-800"
                          />
                          <span
                            className="truncate text-xs text-gray-800 dark:text-gray-200"
                            title={option.label}
                          >
                            {option.label}
                          </span>
                        </span>
                        <span className="shrink-0 text-[11px] font-medium tabular-nums text-gray-500 dark:text-gray-400">
                          {option.count}
                        </span>
                      </label>
                    );
                  })
                )}
              </div>
            </div>

            {/* 5. Footer Summary & Action */}
            <div className="border-t border-gray-100 pt-2.5 dark:border-gray-800 space-y-2">
              <div className="text-[11px] font-medium text-gray-600 dark:text-gray-400">
                Showing {filteredFacilitiesCount} of {totalMappedFacilitiesCount} mapped
              </div>
              {onRouteFilteredFacilities &&
                filterActive &&
                addableCount > 0 && (
                  <button
                    type="button"
                    onClick={onRouteFilteredFacilities}
                    disabled={routeActionsDisabled}
                    className="w-full min-h-[34px] max-sm:min-h-11 rounded-lg bg-teal-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-teal-600"
                  >
                    Add Filtered to Route ({addableCount})
                  </button>
                )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export default MapFilterPanel;

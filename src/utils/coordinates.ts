// Single source of truth for "does this record have usable coordinates?".
//
// Two things can mean "no coordinates" in this data set:
//   1. NULL latitude/longitude — the modern representation, written when a
//      user clears the coordinates on a facility.
//   2. The 0,0 sentinel — left behind by older CSV imports that had no
//      coordinate columns. 0,0 is in the Gulf of Guinea, so no real facility
//      lives there and treating it as "missing" is safe.
//
// Anything that maps, navigates to, or measures distance between facilities
// should go through these helpers rather than reading .latitude directly.

export interface MaybeCoords {
  latitude?: number | null;
  longitude?: number | null;
}

export interface Coords {
  lat: number;
  lng: number;
}

export type CoordinateIssueKind =
  | 'valid'
  | 'missing'
  | 'zero_sentinel'
  | 'out_of_range'
  | 'likely_swapped_us';

export interface CoordinateDiagnostic {
  kind: CoordinateIssueKind;
  isValid: boolean;
  coords: Coords | null;
  suggestedSwap: Coords | null;
  message: string;
}

function parseCoordValue(value: unknown): { isBlank: boolean; num: number } {
  if (value === null || value === undefined) {
    return { isBlank: true, num: NaN };
  }
  if (typeof value === 'string' && value.trim() === '') {
    return { isBlank: true, num: NaN };
  }
  return { isBlank: false, num: Number(value) };
}

/** Parsed lat/lng, or null when the record has no usable coordinates. */
export function getCoords(record: MaybeCoords | null | undefined): Coords | null {
  if (!record) return null;
  const latParsed = parseCoordValue(record.latitude);
  const lngParsed = parseCoordValue(record.longitude);
  const lat = latParsed.num;
  const lng = lngParsed.num;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

export function hasCoords(record: MaybeCoords | null | undefined): boolean {
  return getCoords(record) !== null;
}

/** Inspect a coordinate pair for missing, sentinel, out-of-range, or swapped US coords. */
export function diagnoseCoordinates(
  record: MaybeCoords | null | undefined,
): CoordinateDiagnostic {
  if (!record || (record.latitude == null && record.longitude == null)) {
    return {
      kind: 'missing',
      isValid: false,
      coords: null,
      suggestedSwap: null,
      message: 'Missing coordinates',
    };
  }

  const latParsed = parseCoordValue(record.latitude);
  const lngParsed = parseCoordValue(record.longitude);

  if (latParsed.isBlank && lngParsed.isBlank) {
    return {
      kind: 'missing',
      isValid: false,
      coords: null,
      suggestedSwap: null,
      message: 'Missing coordinates',
    };
  }

  const lat = latParsed.num;
  const lng = lngParsed.num;

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return {
      kind: 'out_of_range',
      isValid: false,
      coords: null,
      suggestedSwap: null,
      message: 'Incomplete or non-numeric coordinates',
    };
  }

  if (lat === 0 && lng === 0) {
    return {
      kind: 'zero_sentinel',
      isValid: false,
      coords: null,
      suggestedSwap: null,
      message: 'Coordinates are set to 0, 0',
    };
  }

  // Check swapped US mainland/basin coordinates before generic bounds check.
  if (lat >= -130 && lat <= -65 && lng >= 24 && lng <= 50) {
    const valid = Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    return {
      kind: 'likely_swapped_us',
      isValid: valid,
      coords: valid ? { lat, lng } : null,
      suggestedSwap: { lat: lng, lng: lat },
      message: 'Latitude and longitude appear swapped',
    };
  }

  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    const canSwap =
      Math.abs(lng) <= 90 &&
      Math.abs(lat) <= 180 &&
      !(lat === 0 && lng === 0);
    return {
      kind: 'out_of_range',
      isValid: false,
      coords: null,
      suggestedSwap: canSwap ? { lat: lng, lng: lat } : null,
      message: canSwap
        ? 'Latitude out of range (-90..90) — looks swapped with longitude'
        : 'Coordinates out of valid range (Lat -90..90, Lng -180..180)',
    };
  }

  return {
    kind: 'valid',
    isValid: true,
    coords: { lat, lng },
    suggestedSwap: null,
    message: 'Valid coordinates',
  };
}

/** Format coordinates with cardinal hemispheres, e.g. `41.299440° N, 105.611313° W`. */
export function formatCardinalCoords(
  lat: number,
  lng: number,
  decimals = 6,
): string {
  const latHem = lat >= 0 ? 'N' : 'S';
  const lngHem = lng >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(decimals)}° ${latHem}, ${Math.abs(lng).toFixed(decimals)}° ${lngHem}`;
}

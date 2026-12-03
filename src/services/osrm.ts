export interface Location {
  latitude: number;
  longitude: number;
}

export interface DistanceMatrix {
  distances: number[][];
  durations: number[][];
}

const OSRM_SERVER = 'https://router.project-osrm.org';
const MAX_LOCATIONS_PER_REQUEST = 100;
const MAX_ATTEMPTS = 3;

// The public OSRM and Nominatim servers sometimes accept a connection and
// then never answer. Without a limit, a phone on one bar of signal (where
// navigator.onLine still says "online") sat on the route spinner for the
// WebView's own 60-second-plus timeout on every retry. A request that hits
// these limits falls back to the local road estimate instead of retrying.
const TABLE_TIMEOUT_MS = 20000;
const ROUTE_TIMEOUT_MS = 15000;
const GEOCODE_TIMEOUT_MS = 15000;

// Straight-line miles × this ≈ road miles; trips are clocked at 45 mph.
// Used wherever OSRM can't give a real figure.
const ROAD_DETOUR_FACTOR = 1.3;
const ESTIMATED_SPEED_MPH = 45;

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError';
}

/**
 * GET a JSON document, giving up after `timeoutMs` (covering the body as well
 * as the headers). Non-2xx responses come back with `data: null` rather than
 * throwing, so callers can tell a 429 from a broken connection.
 */
async function fetchJson(
  url: string,
  timeoutMs: number,
  init: RequestInit = {},
  outerSignal?: AbortSignal
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const forwardAbort = () => controller?.abort();
  if (outerSignal) {
    if (outerSignal.aborted) forwardAbort();
    else outerSignal.addEventListener('abort', forwardAbort, { once: true });
  }
  try {
    const response = await fetch(url, controller ? { ...init, signal: controller.signal } : init);
    if (!response.ok) {
      return { ok: false, status: response.status, data: null };
    }
    return { ok: true, status: response.status, data: await response.json() };
  } finally {
    if (timer) clearTimeout(timer);
    outerSignal?.removeEventListener('abort', forwardAbort);
  }
}

/** "lng,lat;lng,lat" at ~10 cm precision, which keeps 100-stop URLs short. */
function toCoordinatePath(locations: Location[]): string {
  return locations
    .map(loc => `${Number(loc.longitude).toFixed(6)},${Number(loc.latitude).toFixed(6)}`)
    .join(';');
}

function estimateRoadMiles(from: Location, to: Location): number {
  return haversineDistance(from, to) * ROAD_DETOUR_FACTOR;
}

function estimateDriveMinutes(roadMiles: number): number {
  return Math.round((roadMiles / ESTIMATED_SPEED_MPH) * 60);
}

export async function calculateDistanceMatrix(
  locations: Location[]
): Promise<DistanceMatrix> {
  if (locations.length === 0) {
    return { distances: [], durations: [] };
  }

  // Offline fast-path: compute road-estimated matrix locally without waiting on network timeouts.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return buildHaversineDistanceMatrix(locations);
  }

  // If under the limit, process normally
  if (locations.length <= MAX_LOCATIONS_PER_REQUEST) {
    return calculateDistanceMatrixBatch(locations);
  }

  // For large sets, use batched approach with approximation
  console.log(`Processing ${locations.length} locations using batched distance matrix calculation`);
  return calculateLargeDistanceMatrix(locations);
}

function buildHaversineDistanceMatrix(locations: Location[]): DistanceMatrix {
  const n = locations.length;
  const distances: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  const durations: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const roadMiles = estimateRoadMiles(locations[i], locations[j]);
      distances[i][j] = roadMiles;
      durations[i][j] = estimateDriveMinutes(roadMiles);
    }
  }
  return { distances, durations };
}

/**
 * OSRM answers `null` for any pair it can't route between — typically a site
 * that snaps onto a lease road the map doesn't connect to the network. That
 * null used to become 0 (null / 1609.34), so the optimizer saw a free,
 * zero-minute trip between that site and everything else: it got dropped into
 * whatever day was convenient and its legs showed "0 mi · 0 min". Those pairs
 * now get the same road estimate the offline path uses.
 */
function toDistanceMatrix(
  locations: Location[],
  rawDistances: unknown,
  rawDurations: unknown
): DistanceMatrix {
  const n = locations.length;
  const distanceRows = Array.isArray(rawDistances) ? rawDistances : [];
  const durationRows = Array.isArray(rawDurations) ? rawDurations : [];
  const distances: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  const durations: number[][] = Array.from({ length: n }, () => Array(n).fill(0));

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const meters = distanceRows[i]?.[j];
      const seconds = durationRows[i]?.[j];
      if (
        typeof meters === 'number' && Number.isFinite(meters) &&
        typeof seconds === 'number' && Number.isFinite(seconds)
      ) {
        distances[i][j] = meters / 1609.34;
        durations[i][j] = Math.round(seconds / 60);
      } else {
        const roadMiles = estimateRoadMiles(locations[i], locations[j]);
        distances[i][j] = roadMiles;
        durations[i][j] = estimateDriveMinutes(roadMiles);
      }
    }
  }

  return { distances, durations };
}

async function calculateDistanceMatrixBatch(
  locations: Location[]
): Promise<DistanceMatrix> {
  return (await fetchDistanceTable(locations)) ?? buildHaversineDistanceMatrix(locations);
}

/** One OSRM table request; null when the server couldn't be used. */
async function fetchDistanceTable(
  locations: Location[]
): Promise<DistanceMatrix | null> {
  if (locations.length === 0) {
    return { distances: [], durations: [] };
  }

  const url = `${OSRM_SERVER}/table/v1/driving/${toCoordinatePath(locations)}?annotations=distance,duration`;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const { ok, status, data } = await fetchJson(url, TABLE_TIMEOUT_MS);

      if (status === 429) {
        if (attempt < MAX_ATTEMPTS) {
          await sleep(2000);
          continue;
        }
        break;
      }

      if (!ok) {
        // A 4xx won't get better by asking again (bad coordinate, too many
        // points); only server-side failures are worth a retry.
        if (status >= 400 && status < 500) {
          console.warn(`[OSRM] Distance matrix request rejected (${status}); using local road estimate.`);
          break;
        }
        throw new Error(`OSRM request failed: ${status}`);
      }

      const body = data as { code?: string; message?: string; distances?: unknown; durations?: unknown } | null;
      if (!body || body.code !== 'Ok') {
        throw new Error(`OSRM error: ${body?.message || body?.code || 'Unknown error'}`);
      }

      return toDistanceMatrix(locations, body.distances, body.durations);
    } catch (error) {
      if (isAbortError(error) || attempt === MAX_ATTEMPTS) {
        console.warn('[OSRM] Distance matrix unreachable; falling back to local road estimate:', error);
        break;
      }
      await sleep(1000);
    }
  }

  return null;
}

export interface RouteGeometry {
  coordinates: [number, number][];
}

export async function getRouteGeometry(
  locations: Location[],
  options: { signal?: AbortSignal } = {}
): Promise<RouteGeometry | null> {
  const { signal } = options;
  if (locations.length < 2) {
    return null;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return null;
  }

  const url = `${OSRM_SERVER}/route/v1/driving/${toCoordinatePath(locations)}?overview=full&geometries=geojson`;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) return null;
    try {
      const { ok, status, data } = await fetchJson(url, ROUTE_TIMEOUT_MS, {}, signal);

      if (status === 429) {
        if (attempt < MAX_ATTEMPTS) {
          await sleep(2000, signal);
          continue;
        }
        return null;
      }

      if (!ok) {
        return null;
      }

      const body = data as {
        code?: string;
        routes?: Array<{ geometry?: { coordinates?: number[][] } }>;
      } | null;
      const coordinates = body?.code === 'Ok' ? body.routes?.[0]?.geometry?.coordinates : undefined;
      if (!Array.isArray(coordinates) || coordinates.length === 0) {
        return null;
      }

      return {
        coordinates: coordinates.map(coord => [coord[1], coord[0]] as [number, number])
      };
    } catch (error) {
      if (isAbortError(error) || attempt === MAX_ATTEMPTS) {
        if (!signal?.aborted) console.warn('[OSRM] Route geometry unavailable:', error);
        return null;
      }
      await sleep(1000, signal);
    }
  }

  return null;
}

// Haversine formula to calculate distance between two coordinates
function haversineDistance(loc1: Location, loc2: Location): number {
  const R = 3958.8; // Earth's radius in miles
  const dLat = (loc2.latitude - loc1.latitude) * Math.PI / 180;
  const dLon = (loc2.longitude - loc1.longitude) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(loc1.latitude * Math.PI / 180) * Math.cos(loc2.latitude * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Splits `indices` into the fewest groups of at most `maxSize`, each made of
 * stops that sit near one another: cut along the wider of the north-south /
 * east-west spans at the point that leaves whole groups on each side, and
 * recurse. Batching stops that are neighbours on the map is what makes the
 * legs a day actually drives come back from the road network.
 */
function spatialGroups(indices: number[], locations: Location[], maxSize: number): number[][] {
  if (indices.length <= maxSize) return [indices];

  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const index of indices) {
    const { latitude, longitude } = locations[index];
    minLat = Math.min(minLat, latitude);
    maxLat = Math.max(maxLat, latitude);
    minLng = Math.min(minLng, longitude);
    maxLng = Math.max(maxLng, longitude);
  }
  const midLatRadians = ((minLat + maxLat) / 2) * Math.PI / 180;
  const latSpan = maxLat - minLat;
  const lngSpan = (maxLng - minLng) * Math.cos(midLatRadians);
  const axis: keyof Location = latSpan >= lngSpan ? 'latitude' : 'longitude';
  const sorted = [...indices].sort((a, b) => locations[a][axis] - locations[b][axis]);

  const groupCount = Math.ceil(sorted.length / maxSize);
  const leftGroups = Math.ceil(groupCount / 2);
  const leftSize = Math.ceil((sorted.length * leftGroups) / groupCount);

  return [
    ...spatialGroups(sorted.slice(0, leftSize), locations, maxSize),
    ...spatialGroups(sorted.slice(leftSize), locations, maxSize),
  ];
}

/**
 * More points than one OSRM request takes. Every caller puts home base at
 * index 0, so it rides along in every request: each stop's drive from and
 * back to home base is a real road figure, and so is every leg between stops
 * that landed in the same group of neighbours. Only pairs in different
 * groups (far apart, so rarely consecutive stops) use the road estimate.
 */
async function calculateLargeDistanceMatrix(
  locations: Location[]
): Promise<DistanceMatrix> {
  const n = locations.length;
  const { distances, durations } = buildHaversineDistanceMatrix(locations);

  const anchor = 0;
  const others = Array.from({ length: n - 1 }, (_, k) => k + 1);
  const groups = spatialGroups(others, locations, MAX_LOCATIONS_PER_REQUEST - 1);

  console.log(`Calculating distance matrix for ${n} locations in ${groups.length} batches...`);

  for (let g = 0; g < groups.length; g++) {
    const members = [anchor, ...groups[g]];
    const batchMatrix = await fetchDistanceTable(members.map(index => locations[index]));

    if (!batchMatrix) {
      // The server is down or the connection is too poor; the remaining
      // batches would only fail the same way, one timeout at a time.
      console.warn(`[OSRM] Batch ${g + 1}/${groups.length} failed; using the road estimate for the rest.`);
      break;
    }

    for (let row = 0; row < members.length; row++) {
      for (let col = 0; col < members.length; col++) {
        distances[members[row]][members[col]] = batchMatrix.distances[row][col];
        durations[members[row]][members[col]] = batchMatrix.durations[row][col];
      }
    }

    // Add delay to avoid rate limiting
    if (g < groups.length - 1) {
      await sleep(1000);
    }
  }

  console.log(`Distance matrix calculation complete for ${n} locations`);
  return { distances, durations };
}

export async function geocodeAddress(address: string): Promise<Location | null> {
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(
      address
    )}&format=json&limit=1`;

    const { ok, data } = await fetchJson(url, GEOCODE_TIMEOUT_MS, {
      headers: {
        'User-Agent': 'Route-Optimization-App',
      },
    });

    if (!ok || !Array.isArray(data) || data.length === 0) {
      return null;
    }

    const latitude = parseFloat(data[0]?.lat);
    const longitude = parseFloat(data[0]?.lon);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return null;
    }

    return { latitude, longitude };
  } catch (error) {
    console.error('Geocoding error:', error);
    return null;
  }
}

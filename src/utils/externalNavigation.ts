export type ExternalNavigator = (url: string) => void;

const coordinates = (latitude: number, longitude: number) =>
  encodeURIComponent(`${latitude},${longitude}`);

export const googleMapsUrl = (latitude: number, longitude: number) =>
  `https://www.google.com/maps/search/?api=1&query=${coordinates(latitude, longitude)}`;

export const appleMapsUrl = (latitude: number, longitude: number) =>
  `https://maps.apple.com/?daddr=${coordinates(latitude, longitude)}`;

export const googleEarthUrl = (latitude: number, longitude: number) =>
  `https://earth.google.com/web/search/${coordinates(latitude, longitude)}`;

export interface NavigationPlatform {
  isNative: boolean;
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  coarsePointer: boolean;
}

/**
 * True only for a desktop browser. Phones, tablets (including iPadOS, which
 * reports itself as a Mac) and the Capacitor app keep the same-window hand-off:
 * iOS leaves an empty Safari sheet behind when a `_blank` window launches a
 * maps app, and Android Chrome can leave an empty tab behind.
 */
export function shouldOpenInNewTab({ isNative, userAgent, platform, maxTouchPoints, coarsePointer }: NavigationPlatform): boolean {
  if (isNative) return false;
  if (/iPad|iPhone|iPod/i.test(userAgent)) return false;
  if (platform === 'MacIntel' && maxTouchPoints > 1) return false;
  if (/Android/i.test(userAgent)) return false;
  if (coarsePointer) return false;
  return true;
}

// Read lazily: this module is also imported by node tests with no window.
function currentNavigationPlatform(): NavigationPlatform {
  const w = window as Window & { Capacitor?: { isNativePlatform?: () => boolean } };
  let isNative = false;
  try {
    isNative = !!w.Capacitor?.isNativePlatform?.();
  } catch {
    isNative = false;
  }
  let coarsePointer = false;
  try {
    coarsePointer = typeof w.matchMedia === 'function' && w.matchMedia('(pointer: coarse)').matches;
  } catch {
    coarsePointer = false;
  }
  return {
    isNative,
    userAgent: navigator.userAgent || '',
    platform: navigator.platform || '',
    maxTouchPoints: navigator.maxTouchPoints || 0,
    coarsePointer,
  };
}

/** Desktop: open a new tab so the app stays loaded. Everywhere else: same window. */
export const defaultExternalNavigator: ExternalNavigator = (nextUrl) => {
  if (shouldOpenInNewTab(currentNavigationPlatform())) {
    // No 'noopener' feature: with it window.open always returns null, so a
    // blocked popup could not be told apart from success.
    const opened = window.open(nextUrl, '_blank');
    if (opened) {
      opened.opener = null;
      return;
    }
  }
  window.location.assign(nextUrl);
};

/**
 * Close the app overlay before handing off to the external maps app. On
 * phones and in the native app this uses the current window on purpose:
 * iOS leaves an empty Safari sheet behind when a `_blank` window launches
 * Google Maps, which appears as a white page with a corner close button when
 * the user returns to Survey Route. Desktop browsers get a new tab.
 */
export function launchExternalNavigation(
  url: string,
  onClose: () => void,
  navigate: ExternalNavigator = defaultExternalNavigator,
) {
  onClose();
  navigate(url);
}

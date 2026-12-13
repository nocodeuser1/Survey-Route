/**
 * Presentation ("walkthrough") mode flag.
 *
 * While a guided walkthrough is running the whole app is read-only: the
 * Supabase client in ./supabase.ts refuses table writes, write RPCs, storage
 * writes and edge-function calls, so nothing a presenter clicks during a demo
 * (Save, Complete, Import, Build Route...) can change a client's real data.
 * The example records the tour shows live only in memory (see
 * src/utils/ldarWalkthroughDemo.ts).
 *
 * The flag mirrors into sessionStorage so a page reload mid-demo stays
 * read-only and the tour can resume on the same step.
 */

const STORAGE_KEY = 'sr_walkthrough_active';
export const WALKTHROUGH_BLOCKED_MESSAGE =
  'Walkthrough mode: this is a guided demo, so changes are not saved.';

type Listener = (active: boolean) => void;
const listeners = new Set<Listener>();

let active = (() => {
  try {
    return window.sessionStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
})();

export function isWalkthroughActive(): boolean {
  return active;
}

export function setWalkthroughActive(next: boolean): void {
  if (next === active) return;
  active = next;
  try {
    if (next) window.sessionStorage.setItem(STORAGE_KEY, '1');
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* Private browsing can block storage; the in-memory flag still works. */
  }
  listeners.forEach(fn => fn(next));
}

export function subscribeWalkthrough(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

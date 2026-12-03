/**
 * Supabase (PostgREST) returns at most 1,000 rows per request, silently.
 * An account with a few years of imported LDAR history has more surveys
 * than that, so screens and reports that load "all" rows must page.
 *
 * `build` must return a fresh query (filters + a stable order) each call;
 * this adds `.range()` and keeps going until a short page comes back.
 * Returns `{ data, error }` like a normal Supabase call.
 */
const PAGE_SIZE = 1000;

interface RangeableQuery<T> {
  range(from: number, to: number): PromiseLike<{ data: T[] | null; error: unknown }>;
}

export async function fetchAllPages<T>(
  build: () => RangeableQuery<T>,
): Promise<{ data: T[] | null; error: unknown }> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1);
    if (error) return { data: all.length ? all : null, error };
    const rows = data || [];
    all.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return { data: all, error: null };
}

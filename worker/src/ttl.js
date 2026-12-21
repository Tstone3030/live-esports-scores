// How long an answer from GRID may be shared, by query type. Used by the Stats Durable Object's shared copy.
export function ttlFor(body, json) {
  if (/query\s+Titles\b/.test(body)) return 3600; // title list barely changes
  if (json.data?.seriesState?.finished) return 3600; // finished series never change
  if (/query\s+SeriesStates\b/.test(body)) { // several series in one request: cache long only if all are finished
    const vals = Object.values(json.data ?? {});
    return vals.length && vals.every((v) => v?.finished) ? 3600 : 60;
  }
  if (/query\s+SeriesList\b/.test(body)) return 60; // schedule
  if (/query\s+SeriesDetail\b/.test(body)) return 30; // open match view
  return 60; // live series state (list cards)
}


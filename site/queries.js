// GraphQL queries. IMPORTANT: field names below are written from memory of GRID's
// schema and were NOT verified (GRID docs were unreachable when this was scaffolded).
// Open explorer.html to run introspection through the proxy and correct them.

window.QUERIES = {
  // Central Data: upcoming/recent series. Filtered to Dota 2 / CS2 client-side by title name.
  seriesList: `
    query SeriesList($from: String!, $to: String!) {
      allSeries(
        filter: { startTimeScheduled: { gte: $from, lte: $to } }
        orderBy: StartTimeScheduled
        first: 50
      ) {
        edges { node {
          id
          startTimeScheduled
          title { name nameShortened }
          tournament { name }
          teams { baseInfo { name } }
        } }
      }
    }`,

  // Series State: live state for one series.
  seriesState: `
    query SeriesState($id: ID!) {
      seriesState(id: $id) {
        id
        valid
        updatedAt
        started
        finished
        teams { name score won }
        games { sequenceNumber started finished teams { name score } }
      }
    }`,

  introspection: `
    query { __schema { queryType { fields { name args { name type { name kind ofType { name } } } } } } }`,
};

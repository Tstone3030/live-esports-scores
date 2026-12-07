// GraphQL queries. Field names verified against GRID's Central Data and
// Series State schema docs.

window.QUERIES = {
  // Central Data: all titles visible to the API key (used to find Dota 2 / CS2 IDs).
  titles: `query Titles { titles { id name nameShortened } }`,

  // Central Data: series in a time window for one title.
  seriesList: `
    query SeriesList($titleId: ID!, $from: String!, $to: String!) {
      allSeries(
        filter: {
          titleIds: { in: [$titleId] }
          startTimeScheduled: { gte: $from, lte: $to }
        }
        orderBy: StartTimeScheduled
        orderDirection: ASC
        first: 40
      ) {
        edges { node {
          id
          startTimeScheduled
          title { nameShortened }
          tournament { nameShortened }
          format { nameShortened }
          teams { baseInfo { name nameShortened } }
        } }
      }
    }`,

  // Series State: state of one series (live snapshot or final result).
  seriesState: `
    query SeriesState($id: ID!) {
      seriesState(id: $id) {
        id
        valid
        started
        finished
        updatedAt
        format
        teams { id name score won }
        games {
          id
          started
          finished
          map { name }
          teams { id name score won }
        }
      }
    }`,

  introspection: `
    query { __schema { queryType { fields { name args { name type { name kind ofType { name } } } } } } }`,
};

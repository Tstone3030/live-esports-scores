// GraphQL queries. Field names verified against GRID's Central Data and
// Series State schema docs.

window.QUERIES = {
  // GRID's series state says when a series was forfeited. Asked for everywhere except Valorant, whose Riot endpoint
  // hasn't been checked for the field (an unknown field would fail the whole query).
  withForfeit: (q, game) => (game === "valorant" ? q : q.replace(/\bfinished(\s+)updatedAt\b/g, "finished$1forfeited$1updatedAt")),

  // Central Data: all titles visible to the API key (used to find Dota 2 / CS2 IDs).
  titles: `query Titles { titles { id name nameShortened } }`,

  // Central Data: series in a time window for one title.
  seriesList: `
    query SeriesList($titleId: ID!, $from: String!, $to: String!) {
      allSeries(
        filter: {
          titleIds: { in: [$titleId] }
          types: [ESPORTS]
          startTimeScheduled: { gte: $from, lte: $to }
        }
        orderBy: StartTimeScheduled
        orderDirection: ASC
        first: 50
      ) {
        edges { node {
          id
          type
          startTimeScheduled
          title { nameShortened }
          tournament { name nameShortened parent { name nameShortened } }
          format { nameShortened }
          teams { baseInfo { id name nameShortened logoUrl } }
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

  // Several series in one request: aliased seriesState fields s0, s1, ... (ids must be numeric).
  seriesStates: (ids) => `
    query SeriesStates {
${ids.map((id, i) => `      s${i}: seriesState(id: "${id}") { id valid started finished updatedAt format teams { id name score won } games { id started finished map { name } teams { id name score won } } }`).join("\n")}
    }`,

  // Series State with per-player stats: series totals (teams[].players) and per-game
  // stats (games[].teams[].players). Title-specific fields use inline fragments;
  // type names and fields are from GRID's Series State schema docs.
  seriesDetail: `
    query SeriesDetail($id: ID!) {
      seriesState(id: $id) {
        id
        valid
        started
        finished
        updatedAt
        format
        teams {
          id
          name
          score
          won
          players {
            id
            name
            kills
            deaths
            killAssistsGiven
            firstKill
            ... on SeriesPlayerStateCs2 { headshots }
          }
        }
        games {
          id
          started
          finished
          map { name }
          clock { currentSeconds ticking ticksBackwards }
          segments { id type sequenceNumber started finished startedAt teams { id name won players { id firstKill } } }
          teams {
            id
            name
            score
            won
            side
            kills
            players {
              id
              name
              kills
              deaths
              killAssistsGiven
              money
              netWorth
              character { name }
              ... on GamePlayerStateCs2 {
                alive
                currentHealth
                currentArmor
                damageDealt
                headshots
                weaponKills { weaponName count }
              }
              ... on GamePlayerStateValorant {
                alive
                currentHealth
                currentArmor
                damageDealt
                loadoutValue
                weaponKills { weaponName count }
              }
              ... on GamePlayerStateDota {
                alive
                currentHealth
                maxHealth
                experiencePoints
              }
            }
          }
        }
      }
    }`,

  introspection: `
    query { __schema { queryType { fields { name args { name type { name kind ofType { name } } } } } } }`,
};

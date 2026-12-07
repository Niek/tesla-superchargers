const { writeFile, readFile } = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { parseArgs } = require('node:util')
const { renderFile } = require('ejs')

const domain = 'https://apigateway-charging-bff.tesla.com'
const RETRYABLE_STATUS_CODES = new Set([408, 413, 429, 500, 502, 503, 504, 521, 522, 524])
const MAX_RETRIES = 3
const SITE_LIST_CAP_THRESHOLD = 75
const MIN_TILE_SIZE_DEG = 0.5

const GET_SITE_LIST_QUERY = `query getSiteList($siteFilter: SiteFilterInput!) {
  chargingNetwork {
    siteList(siteFilter: $siteFilter) {
      ... on SiteBase {
        name
        localizedSiteName
        locationGUID
        trtId
        maxPowerKw
        totalStalls
        siteType
        accessType
        address {
          country
          countryCode
        }
        centroid {
          latitude
          longitude
        }
      }
    }
  }
}`

const GET_SITE_BY_ID_QUERY = `query getSiteById($siteId: SiteIdInput!, $vehicleMakeType: VehicleMakeType!) {
  chargingNetwork {
    site(siteId: $siteId) {
      pricing(vehicleMakeType: $vehicleMakeType) {
        userRates {
          ...ChargingActiveRateFragment
        }
        memberRates {
          ...ChargingActiveRateFragment
        }
        hasMembershipPricing
        hasMSPPricing
      }
    }
  }
}

fragment ChargingActiveRateFragment on ChargingActiveRate {
  activePricebook {
    charging {
      currencyCode
      rates
      uom
      touRates {
        enabled
        activeRatesByTime {
          startTime
          endTime
          rates
        }
      }
    }
  }
}`

const reportError = (message) => {
  if (process.env.GITHUB_ACTIONS) {
    console.error(`::error::${message}`)
  } else {
    console.error(message)
  }
}

// To use a proxy, run with NODE_USE_ENV_PROXY=1 (or --use-env-proxy) and set HTTP_PROXY / HTTPS_PROXY, e.g.:
// NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://user:password@host:port node tesla-superchargers.js ...
const apiCall = async (url, json, token) => {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const requestId = randomUUID()

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'User-Agent': 'TeslaV4/4542 CFNetwork/3860.100.1 Darwin/25.0.0',
          'X-Tesla-User-Agent': 'TeslaApp/4.60.0/07b1bbdf9/ios/26.0',
          'Content-Type': 'application/json',
          Accept: '*/*',
          'Accept-Language': 'en',
          'X-Request-Id': requestId,
          'X-Txid': requestId,
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(json),
        signal: AbortSignal.timeout(30000)
      })

      if (!response.ok) {
        if (attempt < MAX_RETRIES && RETRYABLE_STATUS_CODES.has(response.status)) {
          const retryAfterSeconds = Number(response.headers.get('retry-after'))
          const waitMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
            ? Math.min(retryAfterSeconds * 1000, 30000)
            : Math.min(1000 * (2 ** attempt), 10000)
          await delay(waitMs)
          continue
        }

        const err = new Error(`HTTP ${response.status} (${response.statusText}): POST ${url}`)
        err.statusCode = response.status
        throw err
      }

      const data = await response.json()

      if (Array.isArray(data?.errors) && data.errors.length > 0 && !data.data) {
        const errorMessages = data.errors.map(err => err.message || JSON.stringify(err)).join('; ')
        const err = new Error(`GraphQL error: ${errorMessages}`)
        err.graphqlErrors = data.errors
        throw err
      }

      return data
    } catch (e) {
      if (e.statusCode || e.graphqlErrors) {
        throw e
      }

      if (attempt < MAX_RETRIES) {
        await delay(Math.min(1000 * (2 ** attempt), 10000))
        continue
      }

      const detail = e.cause?.message ? `${e.message} (${e.cause.message})` : e.message
      throw new Error(detail, { cause: e })
    }
  }
}

const extractRate = (rateGroup) => {
  const charging = rateGroup?.activePricebook?.charging
  if (!charging) return null

  let rates = Array.isArray(charging.rates)
    ? charging.rates.filter(rate => typeof rate === 'number' && !Number.isNaN(rate))
    : []

  let tou
  if (charging.touRates?.enabled && Array.isArray(charging.touRates.activeRatesByTime)) {
    const windows = charging.touRates.activeRatesByTime
      .map(slot => ({
        start: slot.startTime,
        end: slot.endTime,
        rates: Array.isArray(slot.rates)
          ? slot.rates.filter(rate => typeof rate === 'number' && !Number.isNaN(rate))
          : []
      }))
      .filter(slot => slot.start && slot.end && slot.rates.length > 0)

    if (windows.length > 0) {
      tou = windows
      if (rates.length === 0) {
        rates = windows.flatMap(slot => slot.rates)
      }
    }
  }

  if (rates.length === 0 || !charging.currencyCode) return null

  return {
    rates,
    currency: charging.currencyCode,
    metric: charging.uom || 'kwh',
    ...(tou ? { tou } : {})
  }
}

const extractPricing = (pricing) => {
  if (!pricing) return null

  const user = extractRate(pricing.userRates)
  const member = extractRate(pricing.memberRates) || user

  if (!user || !member) return null

  return { user, member }
}

// Render the JSON file to a HTML page
const renderPage = async (filename) => {
  // Load the JSON file
  const superchargers = Object.values(JSON.parse(await readFile('superchargers-with-pricing.json')))
    // Filter out the superchargers without prices
    .filter(charger => charger.prices?.user?.rates?.length > 0 && charger.prices?.member?.rates?.length > 0)
    // Sort by name
    .toSorted((a, b) => a.name.localeCompare(b.name))

  if (superchargers.length === 0) {
    const message = 'No superchargers with valid pricing found in superchargers-with-pricing.json; refusing to render an empty page.'
    reportError(message)
    throw new Error(message)
  }

  // Get all prices per currency
  const pricesPerCurrency = superchargers.reduce((acc, supercharger) => {
    const userCurrency = supercharger.prices.user.currency
    const memberCurrency = supercharger.prices.member.currency
    const ratesUser = supercharger.prices.user.rates
    const ratesMember = supercharger.prices.member.rates

    if (!acc.user[userCurrency]) acc.user[userCurrency] = []
    if (!acc.member[memberCurrency]) acc.member[memberCurrency] = []

    // Add the rates
    acc.user[userCurrency].push(...ratesUser)
    acc.member[memberCurrency].push(...ratesMember)

    return acc
  }, { user: {}, member: {} })

  // Calculate the average price per currency
  const averagePrices = Object.entries(pricesPerCurrency).reduce((byType, [type, currencies]) => {
    byType[type] = Object.entries(currencies).reduce((byCurrency, [currency, rates]) => {
      byCurrency[currency] = rates.reduce((sum, rate) => sum + rate, 0) / rates.length
      return byCurrency
    }, {})
    return byType
  }, {})

  // Calculate current date and time
  const rendered = new Date().toLocaleString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', timeZoneName: 'short' })

  // Render the page and write the content to the file
  const page = await renderFile('page.ejs', { superchargers, averagePrices, rendered }, { async: true })
  await writeFile(filename, page)

  console.log(`Rendered ${filename} with ${superchargers.length} superchargers`)
}

const getSuperchargers = async (token, options = {}) => {
  const superchargers = {}
  let totalCalls = 0
  let failedCalls = 0
  let firstError = null
  let authError = null

  // Adaptive quadtree scan across all of Europe (35°N–71°N, 11°W–31°E).
  // Coarse 6°×6° tiles skip sparse areas quickly and subdivide automatically
  // whenever a tile approaches Tesla's 80-site response cap.
  let queue = []
  const initialStep = 6
  for (let latMin = 35; latMin < 71; latMin += initialStep) {
    for (let lngMin = -11; lngMin < 31; lngMin += initialStep) {
      queue.push({
        latMin,
        latMax: Math.min(latMin + initialStep, 71),
        lngMin,
        lngMax: Math.min(lngMin + initialStep, 31)
      })
    }
  }

  let level = 0
  while (queue.length > 0) {
    if (authError) break
    const nextQueue = []
    console.log(`Quadtree level ${level}: querying ${queue.length} tiles...`)

    const tasks = queue.map((tile) => async () => {
      if (authError) return
      totalCalls += 1
      const latMid = (tile.latMin + tile.latMax) / 2
      const lngMid = (tile.lngMin + tile.lngMax) / 2

      try {
        const response = await apiCall(
          `${domain}/api/graphql?deviceLanguage=en&deviceCountry=US&ttpLocale=en_US&operationName=getSiteList&screen=charging_nt_site_selection_screen`,
          {
            operationName: 'getSiteList',
            query: GET_SITE_LIST_QUERY,
            variables: {
              siteFilter: {
                userLocation: { latitude: latMid, longitude: lngMid },
                northwestCorner: { latitude: tile.latMax, longitude: tile.lngMin },
                southeastCorner: { latitude: tile.latMin, longitude: tile.lngMax },
                filters: [
                  {
                    name: 'siteType',
                    type: 'CHECKBOX',
                    value: {
                      '3rdPartyDestinationChargers': false,
                      privateDestinationChargers: false,
                      superchargerTeslaOnly: false,
                      teslaDestinationChargers: false
                    }
                  }
                ],
                experience: 'NTSLA'
              }
            }
          },
          token
        )

        const sites = response?.data?.chargingNetwork?.siteList
        if (Array.isArray(sites)) {
          for (const entry of sites) {
            if (!entry?.locationGUID || entry.siteType !== 'SITE_TYPE_SUPERCHARGER') continue
            superchargers[entry.locationGUID] = {
              location: entry.centroid,
              locationGUID: entry.locationGUID,
              ...(entry.trtId !== undefined && entry.trtId !== null ? { trtId: entry.trtId } : {}),
              ...(entry.address?.country ? { country: entry.address.country } : {}),
              ...(entry.address?.countryCode ? { countryCode: entry.address.countryCode } : {}),
              name: entry.localizedSiteName || entry.name,
              power: entry.maxPowerKw,
              stalls: entry.totalStalls,
              type: entry.siteType,
              access: entry.accessType
            }
          }

          const latSpan = tile.latMax - tile.latMin
          const lngSpan = tile.lngMax - tile.lngMin
          if (sites.length >= SITE_LIST_CAP_THRESHOLD && (latSpan > MIN_TILE_SIZE_DEG || lngSpan > MIN_TILE_SIZE_DEG)) {
            nextQueue.push(
              { latMin: tile.latMin, latMax: latMid, lngMin: tile.lngMin, lngMax: lngMid },
              { latMin: tile.latMin, latMax: latMid, lngMin: lngMid, lngMax: tile.lngMax },
              { latMin: latMid, latMax: tile.latMax, lngMin: tile.lngMin, lngMax: lngMid },
              { latMin: latMid, latMax: tile.latMax, lngMin: lngMid, lngMax: tile.lngMax }
            )
          }
        }
      } catch (e) {
        failedCalls += 1
        if (!firstError) firstError = e
        if (e.statusCode === 401 || (e.statusCode === 403 && Object.keys(superchargers).length === 0)) {
          authError = e
        }
        console.error(`Error calling getSiteList (${tile.latMin}..${tile.latMax}, ${tile.lngMin}..${tile.lngMax}): ${e.message}`)
      }
    })

    await executeInChunk(tasks, 5, 150, () => Boolean(authError))
    queue = nextQueue
    level += 1
  }

  if (authError) {
    const message = `Aborting charger update due to authentication/authorization error: ${authError.message}`
    reportError(message)
    throw authError
  }

  const foundCount = Object.keys(superchargers).length
  console.log(`Found ${foundCount} superchargers in ${totalCalls} API calls (${failedCalls} failed)`)

  if (foundCount === 0) {
    const message = `Found 0 superchargers (${failedCalls}/${totalCalls} calls failed${firstError ? `; first error: ${firstError.message}` : ''}). Refusing to overwrite superchargers.json.`
    reportError(message)
    throw new Error(message)
  }

  if (!options.dryRun) {
    await writeFile('superchargers.json', JSON.stringify(superchargers, replacer, 2))
    console.log(`Wrote superchargers.json (${foundCount} superchargers)`)
  }
}

const getPrices = async (token, options = {}) => {
  const superchargers = JSON.parse(await readFile('superchargers.json'))
  const allIds = Object.keys(superchargers)
  const limit = options.limit ? Math.min(Number(options.limit), allIds.length) : allIds.length
  const ids = allIds.slice(0, limit)
  const minSuccessRate = options.minSuccessRate !== undefined ? Number(options.minSuccessRate) : 0.5

  let updatedCount = 0
  let emptyCount = 0
  let failedCount = 0
  let firstError = null
  let firstEmptySample = null
  let authError = null

  const tasks = ids.map((id) => async () => {
    if (authError) return
    const charger = superchargers[id]
    const locationGUID = charger.locationGUID || id

    try {
      const response = await apiCall(
        `${domain}/api/graphql?deviceLanguage=en&deviceCountry=US&ttpLocale=en_US&operationName=getSiteById&screen=supercharging_nt_site_details_screen`,
        {
          operationName: 'getSiteById',
          query: GET_SITE_BY_ID_QUERY,
          variables: {
            siteId: {
              byLocationGUID: {
                locationGUID,
                programType: 'PTSCH'
              }
            },
            vehicleMakeType: 'NTSLA'
          }
        },
        token
      )

      const extracted = extractPricing(response?.data?.chargingNetwork?.site?.pricing)
      if (extracted) {
        superchargers[id].prices = extracted
        superchargers[id].updatedAt = new Date().toISOString()
        updatedCount += 1
      } else {
        emptyCount += 1
        if (!firstEmptySample) {
          firstEmptySample = { id, locationGUID, response }
        }
      }
    } catch (e) {
      failedCount += 1
      if (!firstError) firstError = e
      if (e.statusCode === 401 || (e.statusCode === 403 && updatedCount === 0)) {
        authError = e
      }
      console.error(`Error fetching pricing for ${id} (${charger.name}): ${e.message}`)
    }
  })

  console.log(`Calling the pricing API ${tasks.length} times...`)

  await executeInChunk(tasks, 6, 150, () => Boolean(authError))

  if (authError) {
    const message = `Pricing update failed with authentication/authorization error: ${authError.message}. Refusing to overwrite superchargers-with-pricing.json.`
    reportError(message)
    throw authError
  }

  const successRate = ids.length > 0 ? updatedCount / ids.length : 0
  console.log(`Pricing summary: ${updatedCount}/${ids.length} updated (${(successRate * 100).toFixed(1)}%), ${emptyCount} empty, ${failedCount} failed`)

  if (firstEmptySample && updatedCount === 0) {
    console.error(`Sample empty response for ${firstEmptySample.id}: ${JSON.stringify(firstEmptySample.response).slice(0, 500)}`)
  }

  if (updatedCount === 0 || successRate < minSuccessRate) {
    const details = [
      `only ${updatedCount}/${ids.length} (${(successRate * 100).toFixed(1)}%) superchargers received pricing`,
      `minimum required is ${(minSuccessRate * 100).toFixed(0)}%`,
      `${emptyCount} returned empty pricing`,
      `${failedCount} failed with errors`
    ]
    if (firstError) details.push(`first error: ${firstError.message}`)
    const message = `Pricing update failed: ${details.join('; ')}. Refusing to overwrite superchargers-with-pricing.json.`
    reportError(message)
    throw new Error(message)
  }

  if (!options.dryRun) {
    await writeFile('superchargers-with-pricing.json', JSON.stringify(superchargers, replacer, 2))
    console.log(`Wrote superchargers-with-pricing.json (${updatedCount} superchargers with pricing)`)
  } else {
    console.log(`Dry run complete (${updatedCount} superchargers with pricing; file not written)`)
  }
}

// Execute a list of promise-returning tasks in batches of chunkSize
const executeInChunk = async (tasks, chunkSize, delayMs = 0, shouldStop = () => false) => {
  for (let i = 0; i < tasks.length; i += chunkSize) {
    if (shouldStop()) break
    const chunk = tasks.slice(i, i + chunkSize)
    console.log(`Calls ${i}-${i + chunk.length}...`)
    await Promise.all(chunk.map(f => f()))
    if (delayMs > 0 && i + chunkSize < tasks.length && !shouldStop()) {
      await delay(delayMs)
    }
  }
}

// For ordering object on keys, see https://gist.github.com/davidfurlong/463a83a33b70a3b6618e97ec9679e490
const replacer = (_key, value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value)
      .toSorted()
      .reduce((sorted, k) => {
        sorted[k] = value[k]
        return sorted
      }, {})
    : value

const USAGE = `Usage: tesla-superchargers <command> [options]

Commands:
  update-chargers <api-token> [--dry-run]
  update-prices <api-token> [--limit <count>] [--min-success-rate <ratio>] [--dry-run]
  render-page <filename>

Options:
  --dry-run                   Fetch without writing output JSON
  --limit <count>             Only query the first N superchargers (for testing)
  --min-success-rate <ratio>  Minimum fraction of chargers that must receive pricing (default: 0.5)
  -h, --help                  Show help`

const runCli = async (argv = process.argv.slice(2)) => {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean', default: false },
      limit: { type: 'string' },
      'min-success-rate': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false }
    }
  })

  const [command, arg] = positionals

  if (values.help || !command) {
    console.log(USAGE)
    if (!values.help) process.exitCode = 1
    return
  }

  switch (command) {
    case 'update-chargers':
      if (!arg) throw new Error('Missing required argument: <api-token>')
      await getSuperchargers(arg, { dryRun: values['dry-run'] })
      break
    case 'update-prices':
      if (!arg) throw new Error('Missing required argument: <api-token>')
      await getPrices(arg, {
        dryRun: values['dry-run'],
        limit: values.limit,
        minSuccessRate: values['min-success-rate']
      })
      break
    case 'render-page':
      if (!arg) throw new Error('Missing required argument: <filename>')
      await renderPage(arg)
      break
    default:
      throw new Error(`Unknown command: ${command}\n\n${USAGE}`)
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error(err.message)
    process.exit(1)
  })
}

module.exports = {
  extractRate,
  extractPricing,
  renderPage,
  getSuperchargers,
  getPrices,
  runCli
}

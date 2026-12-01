/**
 * The ways to pay an invoice from the wallet's network, best first, as
 * `RouteFinder` in cassis-wallet v0.7.0 finds them: the direct one when the
 * invoice accepts the wallet's network, then routes through the routers
 * announced on nostr to the other networks it accepts. Fees and expected wait
 * both count (see `RouteSearch` in cassis-core).
 *
 * Announcements are fetched the first time a route past the direct one is
 * asked for, and kept for the routes after it.
 */
import type { CassisModule, FoundRoute, Invoice, RouteAnnouncement, RoutePlan, RouteSearch } from './wasm'

/** A way to pay an invoice. */
export interface PayRoute {
  /** The hops to the payee's network: none when it is paid directly. */
  hops: RouteAnnouncement[]
  /** The network of the invoice the route ends at. */
  network: string
  /** The amounts and expiries of its legs, planned when it was found. */
  plan: RoutePlan
}

/** What paying over `route` costs, fees included, in msat. */
export const routeCostMsat = (route: PayRoute): number => route.plan.amounts[0]

/** Seconds the route's hops are expected to add, zero when direct. */
export const routeWaitSecs = (cassis: Pick<CassisModule, 'expectedHopWait'>, route: PayRoute): number =>
  route.hops.reduce((total, hop) => total + cassis.expectedHopWait(hop.to), 0)

/** The receiver's minimum safety margin when `invoice` is paid on `network`. */
export const incomingDeltaFor = (
  cassis: Pick<CassisModule, 'defaultIncomingDelta'>,
  invoice: Invoice,
  network: string,
): number =>
  invoice.networks.find((entry) => entry.network === network)?.incoming_delta_secs ??
  cassis.defaultIncomingDelta(network)

/** Whether `route` pays `invoice` from `from`. Throws why not. */
export const checkRoute = (route: PayRoute, invoice: Invoice, from: string) => {
  if (!invoice.networks.some((entry) => entry.network === route.network)) {
    throw new Error(`the invoice does not accept ${route.network}`)
  }
  let at = from
  for (const hop of route.hops) {
    if (hop.from !== at) throw new Error(`the route does not lead from ${from} to ${route.network}`)
    at = hop.to
  }
  if (at !== route.network) throw new Error(`the route does not lead from ${from} to ${route.network}`)
  // A router can only hold one hop per payment hash.
  if (new Set(route.hops.map((hop) => hop.node_pubkey)).size !== route.hops.length) {
    throw new Error('the route passes the same router twice')
  }
}

export const planRoute = (
  cassis: Pick<CassisModule, 'planRoute' | 'defaultIncomingDelta'>,
  invoice: Invoice,
  hops: RouteAnnouncement[],
  network: string,
  now: number,
): RoutePlan =>
  JSON.parse(
    cassis.planRoute(JSON.stringify(hops), invoice.amount_msat, incomingDeltaFor(cassis, invoice, network), now),
  ) as RoutePlan

export interface HopRef {
  node: string
  from: string
  to: string
}

export class RouteFinder {
  private direct = true
  private search: RouteSearch | undefined
  private readonly skipHops: HopRef[] = []
  private readonly skipRouters = new Set<string>()
  /** Why routes the search found could not be planned. */
  private readonly errors: string[] = []

  constructor(
    private readonly cassis: CassisModule,
    private readonly invoice: Invoice,
    private readonly from: string,
    private readonly relays: string[],
    private readonly now: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  /** Leaves out routes over `hop` from now on. */
  skipHop(hop: HopRef) {
    this.skipHops.push(hop)
    this.search?.skipHop(hop.node, hop.from, hop.to)
  }

  /** Leaves out routes over any hop of the router `node` from now on. */
  skipRouter(node: string) {
    this.skipRouters.add(node)
    this.search?.skipRouter(node)
  }

  /**
   * The next best way to pay the invoice. Rejects when there is no other,
   * saying why, or when the announcements could not be fetched: asking again
   * then fetches them again.
   */
  async next(): Promise<PayRoute> {
    const { cassis, invoice, from } = this
    if (this.direct) {
      this.direct = false
      if (invoice.networks.some((entry) => entry.network === from)) {
        return { hops: [], network: from, plan: planRoute(cassis, invoice, [], from, this.now()) }
      }
    }
    if (!this.search) {
      const destinations = [
        ...new Set(invoice.networks.map((entry) => entry.network).filter((network) => network !== from)),
      ]
      if (destinations.length === 0) throw new Error(`the invoice accepts no network but ${from}`)
      const announcements = await cassis.fetchAnnouncements(this.relays)
      const search = new cassis.RouteSearch(announcements, from, destinations, invoice.amount_msat)
      for (const hop of this.skipHops) search.skipHop(hop.node, hop.from, hop.to)
      for (const node of this.skipRouters) search.skipRouter(node)
      this.search = search
    }
    for (;;) {
      const found = this.search.next()
      if (found === undefined) break
      const { network, hops } = JSON.parse(found) as FoundRoute
      try {
        return { hops, network, plan: planRoute(cassis, invoice, hops, network, this.now()) }
      } catch (err) {
        this.errors.push(`route to ${network}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    throw new Error(this.errors.length === 1 ? this.errors[0] : this.search.noneLeft())
  }
}

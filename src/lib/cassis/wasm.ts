/**
 * Lazy loader for the Cassis bindings (`vendor/cassis-wasm`, built from
 * `cassis-wasm/` by `scripts/build-cassis-wasm.sh`): the iroh transport,
 * invoice signing, the wire types checked by `cassis-core`, and route finding.
 * About 2.6MB gzipped, so it is only fetched once a Cassis flow starts or an
 * endpoint of the wallet comes up.
 */
import type * as CassisWasm from '../../../vendor/cassis-wasm/cassis_wasm'

export type {
  ArkadeDescriptor,
  CassisEndpoint,
  Commit,
  Execute,
  FoundRoute,
  HtlcDescriptor,
  Invoice,
  InvoiceNetwork,
  InvoiceTarget,
  OrderStream,
  Prepare,
  PreparePayee,
  Response,
  RouteAnnouncement,
  RoutePlan,
  RouteSearch,
} from '../../../vendor/cassis-wasm/cassis_wasm'

export type CassisModule = typeof CassisWasm

let loading: Promise<CassisModule> | undefined

export const loadCassis = (): Promise<CassisModule> => {
  loading ??= import('../../../vendor/cassis-wasm/cassis_wasm.js')
    .then(async (module) => {
      await module.default()
      return module
    })
    .catch((err) => {
      // A failed fetch (offline, say) must not poison every later attempt.
      loading = undefined
      throw err
    })
  return loading
}

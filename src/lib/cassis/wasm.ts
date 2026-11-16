/**
 * Lazy loader for the Cassis bindings (`vendor/cassis-wasm`, built from the
 * cassis repository by `scripts/build-cassis-wasm.sh`): the iroh transport,
 * invoice signing and the wire types, checked by `cassis-core`. About 1.3MB
 * gzipped, so it is only fetched once a Cassis flow starts or the payee
 * endpoint comes up.
 */
import type * as CassisWasm from '../../../vendor/cassis-wasm/cassis_wasm'

export type {
  CassisEndpoint,
  Commit,
  HtlcDescriptor,
  HtlcTarget,
  Invoice,
  InvoiceNetwork,
  OrderStream,
  PreparePayee,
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

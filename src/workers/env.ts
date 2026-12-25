export interface Env {
  REPO: DurableObjectNamespace
  OBJECTS: R2Bucket
  TOKENS: string
  LEASE_MS?: string
  MAX_BORROW_MS?: string
  GC_GRACE_MS?: string
}

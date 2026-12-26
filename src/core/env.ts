// The bindings in wrangler.jsonc. On a VM, workerd fills TOKENS and the vars from its environment
// variables; a variable that is not set arrives as null.
export interface Env {
  REPO: DurableObjectNamespace
  OBJECTS: R2Bucket
  TOKENS?: string | null
  LEASE_MS?: string | null
  MAX_BORROW_MS?: string | null
  GC_GRACE_MS?: string | null
  MAX_OBJECT_BYTES?: string | null
}

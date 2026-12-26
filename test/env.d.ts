declare namespace Cloudflare {
  interface Env {
    REPO: DurableObjectNamespace
    OBJECTS: R2Bucket
  }
  interface Exports {
    default: Fetcher
  }
}

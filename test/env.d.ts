declare namespace Cloudflare {
  interface Env {
    REPO: DurableObjectNamespace
    OBJECTS: R2Bucket
    TOKENS: string
  }
  interface Exports {
    default: Fetcher
  }
}

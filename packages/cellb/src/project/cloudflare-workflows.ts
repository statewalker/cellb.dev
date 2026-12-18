/**
 * The `cloudflare:workflows` module for Worker code run by cellb: workerd's `NonRetryableError`
 * (src/cloudflare/internal/workflows-api.ts), which a step throws to fail without its retries.
 * workerd's engine (vendor/workerd-workflows) recognises it by its name.
 */
export class NonRetryableError extends Error {
  constructor(message: string, name = "NonRetryableError") {
    super(message);
    this.name = name;
  }
}

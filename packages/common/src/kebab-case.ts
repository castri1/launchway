/**
 * Turns a name such as `OrdersApi` or `invoice_worker` into `orders-api` / `invoice-worker`.
 * Used to derive resource and stack names from project names.
 */
export function toKebabCase(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

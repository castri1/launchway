/**
 * The environment variable `ProjectApi.addRoute()` sets on a Lambda handler: the environment's
 * allowed origins, comma-separated, such as `https://backoffice.example.com`. Empty when the
 * environment allows none.
 */
export const ALLOWED_ORIGINS_VARIABLE = "ALLOWED_ORIGINS";

/** The allowed origins from `ALLOWED_ORIGINS`, or none when it is unset or empty. */
export function allowedOrigins(env: Record<string, string | undefined> = process.env): string[] {
  return (env[ALLOWED_ORIGINS_VARIABLE] ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin !== "");
}

/**
 * The CORS headers for a handler's response: always `Vary: Origin`, since the response depends
 * on the request's origin (a cache must not give one site's response to another), and
 * `Access-Control-Allow-Origin` with the request's origin only when that origin is allowed.
 * Without it the browser blocks the response for that site.
 *
 * @param origin the request's `Origin` header, such as `event.headers.origin`.
 * @param allowed the allowed origins. Default: those in `ALLOWED_ORIGINS`.
 *
 * @example
 * return { statusCode: 200, headers: { ...corsHeaders(event.headers.origin), "content-type": "application/json" }, body };
 */
export function corsHeaders(
  origin: string | undefined,
  allowed: readonly string[] = allowedOrigins(),
): Record<string, string> {
  if (origin === undefined || !allowed.includes(origin)) return { Vary: "Origin" };
  return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
}

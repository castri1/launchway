# @launchway/common

Part of Launchway, which deploys TypeScript and Python projects to AWS: small helpers for Lambda code. CORS headers that allow
only the account's own sites (`corsHeaders`, `allowedOrigins`) and `toKebabCase`.

```ts
import { corsHeaders } from "@launchway/common";

return { statusCode: 200, headers: corsHeaders(event.headers.origin), body };
```

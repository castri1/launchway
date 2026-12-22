/**
 * The process registry.ts starts: Verdaccio, through its programmatic API, listening on
 * 127.0.0.1 and a port the OS chooses (0). It sends the port to its parent over the IPC channel
 * once it is listening, so the parent talks only to the port this process holds: no other
 * program can take the port in between. It exits when the parent goes away.
 *
 *   node dev/e2e/verdaccio-server.ts <config.yaml>     (with an IPC channel)
 */
import type { AddressInfo } from "node:net";
import { runServer } from "verdaccio";

const config = process.argv[2];
if (config === undefined || process.send === undefined) {
  console.error("Usage: started by dev/e2e/registry.ts with an IPC channel and a config path.");
  process.exit(2);
}

const server = await runServer(config);
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  process.send?.({ port });
});
// The parent stopped or died: nothing else may use this registry.
process.on("disconnect", () => process.exit(0));

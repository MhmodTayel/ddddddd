// Usage: pnpm --filter @flowgate/protocol keygen <purpose> [kid]
// Prints a FLOWGATE_KEYS_<PURPOSE> value with one new active key. Keep the output secret.
import { newKeyringEntry } from "../src/node/keyring.ts";

const purpose = process.argv[2] ?? "ticket";
const kid = process.argv[3] ?? `${purpose.slice(0, 3)}-${new Date().toISOString().slice(0, 10)}`;
console.log(`FLOWGATE_KEYS_${purpose.toUpperCase()}='${JSON.stringify([newKeyringEntry(kid)])}'`);

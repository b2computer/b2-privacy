import { Buffer } from "buffer";

// b2-core and the pool SDK use Node's Buffer as a global.
(globalThis as { Buffer?: typeof Buffer }).Buffer ??= Buffer;

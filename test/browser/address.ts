/**
 * Where the server of the browser tests listens (`serve.ts`): the address of
 * this machine alone, since the portal calls its own origin and nothing else.
 * One port, so that an agent that looks at the portal by hand opens the address
 * the tests open.
 */
export const PORT = 4318
export const ORIGIN = `http://127.0.0.1:${PORT}`

import pkg from '../../package.json'

/**
 * Name of the service. It appears in logs, the OpenAPI document, problem types
 * and MCP resources, so a rename starts here.
 */
export const SERVICE_NAME = 'blueprint'

/** Base of the stable `type` URI of every problem the API returns (RFC 9457). */
export const PROBLEM_TYPE_BASE = `https://${SERVICE_NAME}.example/problems/`

/** Version of the running code, read from package.json. */
export const SERVICE_VERSION: string = pkg.version

/** When this process started, as a Unix timestamp in milliseconds. */
export const PROCESS_STARTED_AT = Date.now()

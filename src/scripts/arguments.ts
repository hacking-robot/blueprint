/**
 * Reads the options of a script from its command line. The parser throws on an
 * option without its value and on one the script does not read: the script then
 * ends with its usage and the reason, as a script should, and not with a stack
 * trace.
 *
 * The options are read inside the function, so that their types are the ones
 * the parser gives them.
 */
export function parseScriptArgs<T>(read: () => T, usage: string): T {
  try {
    return read()
  } catch (error) {
    console.error(`${usage}\n${error instanceof Error ? error.message : String(error)}`)
    return process.exit(1)
  }
}

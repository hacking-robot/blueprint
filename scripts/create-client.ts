import { userInfo } from 'node:os'
import { parseArgs } from 'node:util'
import pino from 'pino'
import { type Config, ConfigError, loadConfig } from '../src/config'
import { CLIENT_NAME, CLIENT_NAME_MESSAGE, type Principal } from '../src/domain/auth/principal'
import { isScope } from '../src/domain/auth/scopes'
import { newId } from '../src/domain/ids'
import { Problem } from '../src/domain/problems'
import { parseScriptArgs } from '../src/scripts/arguments'
import { createAuthService } from '../src/services/auth/service'
import { createDatabase } from '../src/storage/db'

// `bun run create-client --name ci --scopes docs:write,search`
//
// Creates a service client straight in the database and prints its token, once.
// It is how the first token comes into being: creating a client over the API
// needs a token or an account already.

const USAGE = 'Usage: bun run create-client --name <name> --scopes <scope,scope,...>'

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function loadConfigOrExit(): Config {
  try {
    return loadConfig()
  } catch (error) {
    if (error instanceof ConfigError) fail(error.message)
    throw error
  }
}

const { values } = parseScriptArgs(
  () =>
    parseArgs({ options: { name: { type: 'string' }, scopes: { type: 'string' } }, strict: true }),
  USAGE,
)

if (values.name === undefined || values.scopes === undefined) fail(USAGE)
if (!CLIENT_NAME.test(values.name)) {
  fail(`Invalid client name "${values.name}": ${CLIENT_NAME_MESSAGE}`)
}
const scopes = values.scopes.split(',').map((scope) => scope.trim())
const unknown = scopes.filter((scope) => !isScope(scope))
if (unknown.length > 0) fail(`Not scopes of this API: ${unknown.join(', ')}`)

const config = loadConfigOrExit()
// The audit event names the person at the keyboard, as the account of the operating system.
const actor: Principal = { kind: 'human', name: `cli:${userInfo().username}` }
const logger = pino({ level: 'silent' })
const database = createDatabase(config.databaseUrl, logger)

try {
  const auth = createAuthService({ database, logger })
  const created = await auth.createClient(
    { name: values.name, scopes: scopes.filter(isScope) },
    actor,
    newId(),
  )
  console.log(JSON.stringify(created, null, 2))
} catch (error) {
  // A problem's title is its kind; what happened is in its detail.
  const message =
    error instanceof Problem
      ? (error.detail ?? error.message)
      : error instanceof Error
        ? error.message
        : String(error)
  fail(message)
} finally {
  await database.close()
}

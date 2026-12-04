import { parseArgs } from 'node:util'
import { DEFAULT_SCRYPT_COST, hashPassword, type ScryptCost } from '../src/domain/auth/passwords'
import { parseScriptArgs } from '../src/scripts/arguments'

// `bun run hash-password --name alice` prints an entry for AUTH_BASIC_USERS.
// The password is read from the keyboard, or from the standard input when it is
// piped. It is never taken from an argument, so that it stays out of the shell's history.

const USAGE =
  'Usage: bun run hash-password [--name <name>] [--cost <the power of two scrypt works with, 10 to 22>]'

const { values } = parseScriptArgs(
  () =>
    parseArgs({
      options: {
        name: { type: 'string', short: 'n' },
        cost: { type: 'string', short: 'c', default: String(Math.log2(DEFAULT_SCRYPT_COST.N)) },
      },
    }),
  USAGE,
)

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const exponent = Number(values.cost)
if (!Number.isInteger(exponent) || exponent < 10 || exponent > 22) {
  fail('--cost is the power of two scrypt works with, from 10 to 22. The default is 16.')
}

const password = await readPassword('Password: ')
if (password === '') fail('The password is empty.')

const cost: ScryptCost = { N: 1 << exponent, r: 8, p: 1 }
const hash = hashPassword(password, cost)
console.log(values.name === undefined ? hash : `${values.name}:${hash}`)

/** The password, without echo when it is typed and without the trailing newline when it is piped. */
async function readPassword(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return (await Bun.stdin.text()).replace(/\r?\n$/, '')
  }
  process.stdout.write(prompt)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  try {
    return await new Promise<string>((resolve, reject) => {
      let typed = ''
      const onData = (chunk: Buffer) => {
        for (const character of chunk.toString('utf8')) {
          if (character === '\r' || character === '\n') {
            process.stdin.off('data', onData)
            resolve(typed)
            return
          }
          if (character === '\u0003' || character === '\u0004') {
            process.stdin.off('data', onData)
            reject(new Error('Interrupted'))
            return
          }
          // Backspace: the last character typed is dropped.
          if (character === '\u007f' || character === '\b') typed = typed.slice(0, -1)
          else typed += character
        }
      }
      process.stdin.on('data', onData)
    })
  } finally {
    process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stdout.write('\n')
  }
}

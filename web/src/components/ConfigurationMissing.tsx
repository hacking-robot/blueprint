/**
 * The portal cannot start: it found no `config.json` where its files are
 * served from, or none it could read (ui.md, section 8). It says so with the
 * address it looked at. Drawn without the components of Mantine, so that it
 * shows whatever is wrong with the rest.
 */
import type { ConfigRead } from '../config'

export interface ConfigurationMissingProps {
  readonly read: Extract<ConfigRead, { ok: false }>
}

const SAID: Record<ConfigurationMissingProps['read']['problem'], string> = {
  missing: 'It found no configuration file where its files are served from.',
  unreachable: 'It could not ask for its configuration file.',
  invalid: 'Its configuration file is not one it can read.',
}

export function ConfigurationMissing({ read }: ConfigurationMissingProps) {
  return (
    <main className="bp-unstyled">
      <h1>Blueprint cannot start</h1>
      <p>{SAID[read.problem]}</p>
      <p>
        It looked at <code>{read.lookedAt}</code>. {read.said}.
      </p>
    </main>
  )
}

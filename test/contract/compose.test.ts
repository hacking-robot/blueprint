import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { DEV_PROFILES } from '../../src/scripts/dev-stack'

/** A service of the Compose file, as far as these tests read it. */
interface ComposeService {
  image?: string
  build?: unknown
  command?: string[]
  profiles?: string[]
  depends_on?: Record<string, { condition?: string }>
  environment?: Record<string, string>
  ports?: string[]
  volumes?: string[]
}

/** The services of `compose.yaml`, by name. */
async function services(): Promise<Record<string, ComposeService>> {
  const file = parse(await Bun.file('compose.yaml').text()) as {
    services?: Record<string, ComposeService>
  }
  return file.services ?? {}
}

/**
 * The images of the Compose file with the services that build them. A service without an
 * image of its own builds under the name Compose gives it.
 */
async function buildersOf(): Promise<Map<string, string[]>> {
  const builders = new Map<string, string[]>()
  for (const [name, service] of Object.entries(await services())) {
    if (service.build === undefined) continue
    const image = service.image ?? ''
    builders.set(image, [...(builders.get(image) ?? []), name])
  }
  return builders
}

// CI runs `docker compose config --quiet` on the file and nothing else, and the check of the
// guide never runs `bun run dev`, which does not end: what the first command of the quick
// start starts is held here, by what the file says (the fourth review of R1.D3).
describe('the Compose file of the local stack', () => {
  test('an image is built by one service, and every image of the repository is built by one', async () => {
    // `up --build` builds every service that has a build section, all at once, and each
    // exports under its tag. Two that build one image under one tag race at the export, and
    // on a machine without the image one fails with "already exists": there the first
    // `bun run dev` of a checkout stopped, before any container started (2 of 4 runs on
    // 2026-12-04, 3 of 3 on 2026-11-30).
    const builders = await buildersOf()
    expect([...builders].filter(([, names]) => names.length > 1)).toEqual([])
    // `blueprint:local` is on no registry: a service that runs it needs one that builds it.
    for (const service of Object.values(await services())) {
      if (service.image?.startsWith('blueprint:')) expect(builders.has(service.image)).toBe(true)
    }
  })

  test('the app profile adds the migrations and the API, and the API waits for both one-shot jobs', async () => {
    const all = await services()
    const names = (wanted: (service: ComposeService) => boolean) =>
      Object.entries(all)
        .filter(([, service]) => wanted(service))
        .map(([name]) => name)
        .sort()
    // `bun run dev` starts every service: the stores and the bucket without a profile, the rest under `app`.
    expect(names((service) => (service.profiles ?? []).length === 0)).toEqual([
      'postgres',
      's3',
      's3-init',
    ])
    expect(names((service) => service.profiles?.includes('app') ?? false)).toEqual([
      'api',
      'migrate',
    ])
    const waits = all.api?.depends_on ?? {}
    expect(Object.keys(waits).sort()).toEqual(['migrate', 's3-init'])
    for (const job of Object.values(waits))
      expect(job.condition).toBe('service_completed_successfully')
  })

  test('the portal is switched on by the environment alone, and nothing of it is in the app profile', async () => {
    // `bun run dev` reads PORTAL_ENABLED and names the profile `portal` when it is on
    // (src/scripts/dev-stack.ts). The API takes the switch from the same variable, and is off by default.
    const all = await services()
    // What the file says, as text: the switch comes from the environment, and is off by default.
    expect(all.api?.environment?.PORTAL_ENABLED).toBe(`\${PORTAL_ENABLED:-false}`)
    expect(all['s3-init']?.environment?.PORTAL_ENABLED).toBe(all.api?.environment?.PORTAL_ENABLED)
    expect(all.web?.profiles).toEqual([DEV_PROFILES.portal])
    expect(DEV_PROFILES.stack).toBe('app')
  })

  test('the backend the portal calls reaches the API of the stack from the environment, as the switch does', async () => {
    // Given in the shell or in a `.env` file, as `.env.example` shows, PORTAL_API_BASE_URL reached
    // no container until the second review of P2: the API of the stack answered config.json with
    // an empty address, whatever was given. Left out, it is empty, and the answer names the API's
    // own origin.
    const all = await services()
    expect(all.api?.environment?.PORTAL_API_BASE_URL).toBe(`\${PORTAL_API_BASE_URL:-}`)
    expect(all['s3-init']?.environment?.PORTAL_API_BASE_URL).toBe(
      all.api?.environment?.PORTAL_API_BASE_URL,
    )
  })

  test('the dev server of the portal waits for a healthy API, and sends the paths of the API to it', async () => {
    // The server forwards what is not a file of the portal (D-17): it needs an API to send to.
    const all = await services()
    expect(all.web?.depends_on).toEqual({ api: { condition: 'service_healthy' } })
    // The port `api` listens on in the stack, which is the one its service says.
    const apiPort = all.api?.ports?.[0]?.split(':')?.at(-1)
    expect(all.web?.environment?.PORTAL_DEV_API_URL).toBe(`http://api:${apiPort}`)
  })

  test('the dev server serves the files of the portal as they are on the host, and listens where Compose publishes it', async () => {
    // "On the sources mounted from `web/`" (architecture.md, D-17): the directory is a bind mount, as the sources of the API are.
    const web = (await services()).web
    expect(web?.volumes).toContain('./web:/app/web')
    expect(web?.environment?.PORTAL_DEV_DIRECTORY).toBe('/app/web')
    // Its port in the container is the one it is told to listen on, and the one published on the host.
    const [host, container] = web?.ports?.[0]?.split(':') ?? []
    expect(web?.ports).toHaveLength(1)
    expect(web?.environment?.PORT).toBe(container)
    expect(host).toBe('5173')
  })

  test('the dev server of the portal runs on an image of its own, which it builds and which holds every dependency', async () => {
    // `scripts/portal-dev.ts` reads `src/config.ts`, and so `zod`, and its server is Vite's, a
    // devDependency of the portal. Only sources are mounted into the container: on the plain image of
    // Bun there was no dependency to read, and Bun fetched zod from the registry at each start, under
    // whatever version was the latest, and as root; with no network it did not start (the review of P2).
    // The image of the service holds no devDependency (it is built with `--production`), so the dev
    // server has an image of its own, which it builds: one builder per image.
    // The command is a source, which is mounted: the image holds dependencies alone. The shared schemas are
    // mounted as the portal's sources are (P4): it reads the anchor of a heading and the scan of the front matter
    // from the package, which the image holds by its manifest alone.
    const all = await services()
    expect(all.web?.image).toBe('blueprint:portal-dev')
    expect(all.web?.image).not.toBe(all.api?.image)
    expect(all.web?.build).toEqual({ context: '.', target: 'portal-dev' })
    expect(all.web?.command).toEqual(['bun', 'scripts/portal-dev.ts'])
    expect(all.web?.volumes?.map((volume) => volume.split(':')[0])).toEqual([
      './web',
      './scripts',
      './src',
      './packages/schemas/src',
    ])
    // The stage is in the Dockerfile, on the dependencies of the service, and runs as the service does.
    const dockerfile = await Bun.file('Dockerfile').text()
    expect(dockerfile).toContain('FROM deps AS portal-dev')
    expect(dockerfile).toMatch(
      /AS portal-dev\n(?:.*\n)*?USER bun\nCMD \["bun", "scripts\/portal-dev.ts"\]/,
    )
    // The files the service serves are built in the image, from `web/` and from the shared schemas the portal reads.
    expect(dockerfile).toMatch(/AS portal\n(?:.*\n)*?RUN bun run --cwd web build/)
    expect(dockerfile).toMatch(
      /AS portal\n(?:.*\n)*?COPY packages\/schemas \.\/packages\/schemas\n(?:.*\n)*?RUN bun run --cwd web build/,
    )
  })

  test('reads an account entry of a .env file as written in single quotes, or in double quotes with a backslash', async () => {
    // The quick start asks for an account entry in a `.env` file of the repository. An
    // entry Compose has expanded makes the account take another password, as a shell
    // would. No container is started: `config` only resolves the file.
    const where = mkdtempSync(join(tmpdir(), 'blueprint-compose-env-'))
    // Each variable of the file, as the service is given it.
    const given = ['SINGLE', 'DOLLARS', 'BACKSLASH', 'DOUBLE'].map(
      (name) => `      ${name}: \${${name}:-}`,
    )
    await Bun.write(
      join(where, 'compose.yaml'),
      ['services:', '  probe:', '    image: alpine:3.20', '    environment:', ...given, ''].join(
        '\n',
      ),
    )
    await Bun.write(
      join(where, '.env'),
      [
        "SINGLE='scrypt$65536$8$1$salt$hash'",
        'DOLLARS=scrypt$$65536$$8$$1$$salt$$hash',
        'BACKSLASH="scrypt\\$65536\\$8\\$1\\$salt\\$hash"',
        'DOUBLE="scrypt$65536$8$1$salt$hash"',
        '',
      ].join('\n'),
    )
    const resolved = Bun.spawn(
      ['docker', 'compose', '--project-name', 'blueprint-env', 'config', '--format', 'json'],
      { cwd: where, stdout: 'pipe', stderr: 'pipe' },
    )
    const [exitCode, stdout, stderr] = await Promise.all([
      resolved.exited,
      new Response(resolved.stdout).text(),
      new Response(resolved.stderr).text(),
    ])
    if (exitCode !== 0) throw new Error(`docker compose config ended with ${exitCode}: ${stderr}`)
    const environment = (
      JSON.parse(stdout) as { services: { probe: { environment: Record<string, string> } } }
    ).services.probe?.environment
    // `config` writes the file it resolved, where a literal `$` is written `$$`.
    const resolvedValue = (name: string) => environment[name]?.replaceAll('$$', '$')
    const written = 'scrypt$65536$8$1$salt$hash'
    expect(resolvedValue('SINGLE')).toBe(written)
    expect(resolvedValue('DOLLARS')).toBe(written)
    expect(resolvedValue('BACKSLASH')).toBe(written)
    // In double quotes, and without the backslash, each `$` begins a variable.
    expect(resolvedValue('DOUBLE')).not.toBe(written)
  })
})

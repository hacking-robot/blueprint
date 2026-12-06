/**
 * The colour of code, with Shiki (ui.md, section 13.2), loaded when the first
 * block of code is drawn, a language at a time: each is a file of its own,
 * asked for when a document first names it.
 *
 * The engine is the one of the regular expressions of JavaScript, and not the
 * one of Oniguruma: that one is WebAssembly, which the policy of the pages
 * refuses to compile, as it allows no `wasm-unsafe-eval` (measured in Chrome
 * 158 on 2026-12-05: the engine of JavaScript draws under the policy, with no
 * refusal). Two themes are given at once, one for each scheme, and the page
 * chooses by a rule of its style sheet.
 *
 * The languages are those a document of research and development is written
 * in, with the names a fence gives them. Two tables: a language is added or
 * taken out here, and nowhere else. A language named by an alias was left
 * plain until the unit tests of P4 found it: Shiki resolves an alias only
 * among the languages it has loaded, and each is loaded when first asked for.
 */
import { createBundledHighlighter, createSingletonShorthands } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

/** The other names of a language, as Shiki's own bundle gives them (`bundledLanguagesInfo`, read on 2026-12-05 in 4.6.0). A test holds this table against it. */
const ALIASES: Readonly<Record<string, string>> = {
  bash: 'shellscript',
  sh: 'shellscript',
  shell: 'shellscript',
  zsh: 'shellscript',
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  dockerfile: 'docker',
  erl: 'erlang',
  gql: 'graphql',
  properties: 'ini',
  js: 'javascript',
  cjs: 'javascript',
  mjs: 'javascript',
  kt: 'kotlin',
  kts: 'kotlin',
  makefile: 'make',
  md: 'markdown',
  objc: 'objective-c',
  protobuf: 'proto',
  ps: 'powershell',
  ps1: 'powershell',
  pwsh: 'powershell',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  tf: 'terraform',
  tfvars: 'terraform',
  ts: 'typescript',
  cts: 'typescript',
  mts: 'typescript',
  yml: 'yaml',
}

/** The languages the portal colours, by the name Shiki knows them by (`bash` is `shellscript` there, and `protobuf` is `proto`). */

const LANGUAGES = {
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  csv: () => import('shiki/langs/csv.mjs'),
  dart: () => import('shiki/langs/dart.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  docker: () => import('shiki/langs/docker.mjs'),
  elixir: () => import('shiki/langs/elixir.mjs'),
  erlang: () => import('shiki/langs/erlang.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  graphql: () => import('shiki/langs/graphql.mjs'),
  hcl: () => import('shiki/langs/hcl.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsonc: () => import('shiki/langs/jsonc.mjs'),
  kotlin: () => import('shiki/langs/kotlin.mjs'),
  lua: () => import('shiki/langs/lua.mjs'),
  make: () => import('shiki/langs/make.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  matlab: () => import('shiki/langs/matlab.mjs'),
  nginx: () => import('shiki/langs/nginx.mjs'),
  'objective-c': () => import('shiki/langs/objective-c.mjs'),
  perl: () => import('shiki/langs/perl.mjs'),
  php: () => import('shiki/langs/php.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  proto: () => import('shiki/langs/proto.mjs'),
  r: () => import('shiki/langs/r.mjs'),
  ruby: () => import('shiki/langs/ruby.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  scala: () => import('shiki/langs/scala.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  terraform: () => import('shiki/langs/terraform.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  zig: () => import('shiki/langs/zig.mjs'),
} as const

/** The names the portal colours a fence by, aliases among them: for a test that holds them to files that exist and to Shiki's own bundle. */
export const COLOURED: Readonly<Record<string, string>> = {
  ...ALIASES,
  ...Object.fromEntries(Object.keys(LANGUAGES).map((name) => [name, name])),
}

/**
 * The two themes, by the names they carry once loaded. The bundle knows them
 * as `light` and `dark`, which are the keys of its table, and answers `Theme
 * \`light\` not found` when a block is coloured by one of those: a theme is
 * asked for by its own name (measured on 2026-12-05, in the unit tests of P4).
 */
const THEMES = { light: 'github-light', dark: 'github-dark' } as const

const createHighlighter = createBundledHighlighter({
  themes: {
    light: () => import('shiki/themes/github-light.mjs'),
    dark: () => import('shiki/themes/github-dark.mjs'),
  },
  langs: LANGUAGES,
  engine: () => createJavaScriptRegexEngine(),
})

const { getSingletonHighlighter } = createSingletonShorthands(createHighlighter)

/** The names of a fence that ask for no colour: text, as Shiki knows it, and a diagram, which is drawn. */
const PLAIN = new Set(['text', 'txt', 'plaintext', 'ansi', 'mermaid', ''])

/**
 * The HTML of a block of code, to go inside its `<code>`: one `<span>` a
 * token, coloured for the light scheme, with the colour of the dark one in a
 * variable of its style. Nothing for a language the portal does not colour:
 * the block stays as it was drawn.
 */
export async function highlight(code: string, language: string): Promise<string | undefined> {
  const name = language.toLowerCase()
  // An alias is Shiki's name for the language, or the name as it was written; and one the bundle holds alone is coloured.
  const full = Object.hasOwn(ALIASES, name) ? (ALIASES[name] ?? name) : name
  if (PLAIN.has(name) || !Object.hasOwn(LANGUAGES, full)) return undefined
  try {
    const shiki = await getSingletonHighlighter({
      langs: [full as keyof typeof LANGUAGES],
      themes: ['light', 'dark'],
    })
    const whole = await shiki.codeToHtml(code, {
      lang: full as keyof typeof LANGUAGES,
      themes: THEMES,
    })
    const coloured = new DOMParser().parseFromString(whole, 'text/html').querySelector('code')
    return coloured === null ? undefined : coloured.innerHTML
  } catch {
    // A language Shiki does not know: said by name, and left plain.
    return undefined
  }
}

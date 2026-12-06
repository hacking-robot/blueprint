import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import type { Composed } from '../src/components/Article'
import type { LinkTarget } from '../src/markdown/links'
import type { Ways } from '../src/markdown/services'
import { registerDom } from './helpers/dom'
import { type FakeFetch, fakeFetch } from './helpers/fake-fetch'
import { IDs } from './helpers/fixtures'
import { takeThePageDown, theServices } from './helpers/services'

// The DOM, then what draws and what reads the window.
registerDom()
const { cleanup, createEvent, fireEvent, render, screen, waitFor } = await import(
  '@testing-library/react'
)
const { Article, compose } = await import('../src/components/Article')
const { createApiClient } = await import('../src/api/client')

afterAll(takeThePageDown)
afterEach(() => {
  cleanup()
})

const ORIGIN = 'https://api.example'
const PATH = 'applications/checkout/prd/checkout-v2.md'
const ALICE = 'Basic YWxpY2U6d29uZGVybGFuZA=='
const ASSET = `/v1/documents/${IDs.prd}/assets/flow.svg`
const FILE = [
  '# Title',
  '',
  `Text with a [document](${ORIGIN}/v1/documents/${IDs.adr}#decision), a [part](#title), an [outside](https://example.com) and a [file](${ORIGIN}${ASSET}).`,
  `A [reference](./missing.md) and [a file](${ORIGIN}/v1/documents/${IDs.adr}/assets/other.png).`,
  '',
  '```ts',
  'const a = 1',
  '```',
  '',
  '```text',
  'plain',
  '```',
  '',
  '```brainfuck',
  'not coloured',
  '```',
  '',
  '```mermaid',
  'flowchart LR',
  '  a --> b',
  '```',
  '',
  '```mermaid',
  'broken',
  '```',
  '',
  `![a flow](${ORIGIN}${ASSET}) and ![gone](${ORIGIN}/v1/documents/${IDs.prd}/assets/gone.png)`,
  '',
  'Raw: <script>x()</script><b>bold</b>',
  '',
].join('\n')

/** The code as a colouring writes it into HTML: with its markup escaped, as Shiki does. */
const escaped = (code: string): string =>
  code.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** Ways of a test, which write down what they are asked and answer what they are told. */
function recording(
  answers: {
    highlight?: (code: string, language: string) => string | undefined
    draw?: (id: string, text: string, dark: boolean) => string | undefined
  } = {},
) {
  const asked = { coloured: [] as [string, string][], drawn: [] as [string, string, boolean][] }
  const ways: Ways = {
    highlight: (code, language) => {
      asked.coloured.push([code, language])
      return Promise.resolve().then(() => answers.highlight?.(code, language))
    },
    draw: (id, text, dark) => {
      asked.drawn.push([id, text, dark])
      return Promise.resolve().then(() => answers.draw?.(id, text, dark))
    },
  }
  return { ways, asked }
}

/** Draws an article over given ways and a wire, and gives what was opened. */
function drawn(
  file = FILE,
  options: {
    recording?: ReturnType<typeof recording>
    wire?: FakeFetch
    dark?: boolean
    /** What the page does when the API no longer knows the credentials, and when the article changed its height. */
    onSignedOut?: () => void
    onGrew?: () => void
  } = {},
) {
  const { ways, asked } = options.recording ?? recording()
  const made = theServices(ways)
  // What the drawings went through: the sanitiser of a drawing, as the services make it.
  const through: string[] = []
  const services = {
    ...made,
    sanitizeDrawing: (html: string) => {
      through.push(html)
      return made.sanitizeDrawing(html)
    },
  }
  const composed = compose(file, PATH, services)
  const wire = options.wire ?? fakeFetch(() => new Response('not found', { status: 404 }))
  const api = createApiClient({ apiOrigin: ORIGIN, authorization: () => ALICE, fetch: wire.fetch })
  const opened: LinkTarget[] = []
  const props = {
    composed,
    api,
    services,
    onOpen: (target: LinkTarget) => opened.push(target),
    ...(options.onSignedOut === undefined ? {} : { onSignedOut: options.onSignedOut }),
    ...(options.onGrew === undefined ? {} : { onGrew: options.onGrew }),
  }
  const view = render(<Article {...props} dark={options.dark ?? false} />)
  return {
    composed,
    asked,
    opened,
    wire,
    through,
    /** Draws the same article again for the other scheme of the page. */
    again: (dark: boolean) => view.rerender(<Article {...props} dark={dark} />),
  }
}

const article = () => document.querySelector<HTMLElement>('article.bp-article') as HTMLElement
const blocks = () => [...article().querySelectorAll<HTMLElement>('pre code')]
const figures = () => [...article().querySelectorAll<HTMLElement>('figure.bp-diagram')]

describe('the article', () => {
  test('is the document as it was composed, drawn as it is, with the notice of HTML the author wrote', () => {
    const { composed } = drawn()
    expect(article().innerHTML).toBe(composed.html)
    expect(screen.getByText(/This document contains HTML written by its author/)).toBeTruthy()
    expect(article().querySelector('script')).toBeNull()
    expect(article().querySelector('b')?.textContent).toBe('bold')
  })

  test('has no notice for a document whose author wrote no HTML', () => {
    drawn('# Title\n\nText, and `code`.')
    expect(document.querySelector('.bp-raw-html')).toBeNull()
    expect(article().textContent).toContain('Text, and code.')
  })

  test('is empty for an empty document, and says nothing', () => {
    drawn('')
    expect(article().innerHTML).toBe('')
    expect(document.querySelector('.bp-raw-html')).toBeNull()
  })
})

describe('the colour of code in the article', () => {
  test('asks for the colour of each block with the language its fence named, and puts it inside the code', async () => {
    const marks = recording({
      highlight: (code, language) => `<i>${language}: ${escaped(code)}</i>`,
    })
    drawn(FILE, { recording: marks })
    expect(marks.asked.coloured).toEqual([
      ['const a = 1\n', 'ts'],
      ['plain\n', 'text'],
      ['not coloured\n', 'brainfuck'],
      ['flowchart LR\n  a --> b\n', 'mermaid'],
      ['broken\n', 'mermaid'],
    ])
    await waitFor(() => {
      expect(article().querySelector('pre[data-bp-coloured="ts"] i')?.textContent).toBe(
        'ts: const a = 1\n',
      )
    })
    // Every block is coloured as the test's way answers, and marked with its language.
    expect(
      [...article().querySelectorAll('pre')].map((pre) => pre.getAttribute('data-bp-coloured')),
    ).toEqual(['ts', 'text', 'brainfuck', 'mermaid', 'mermaid'])
    expect(blocks().map((code) => code.innerHTML)).toEqual([
      '<i>ts: const a = 1\n</i>',
      '<i>text: plain\n</i>',
      '<i>brainfuck: not coloured\n</i>',
      '<i>mermaid: flowchart LR\n  a --&gt; b\n</i>',
      '<i>mermaid: broken\n</i>',
    ])
  })

  test('leaves a block as it was drawn where no colour comes back, and where colouring fails', async () => {
    drawn(FILE, {
      recording: recording({
        highlight: (code, language) => {
          if (language === 'text') return undefined
          if (language === 'brainfuck') throw new Error('Shiki did not load')
          return `<i>${escaped(code)}</i>`
        },
      }),
    })
    await waitFor(() =>
      expect(article().querySelector('pre[data-bp-coloured="ts"]')).not.toBeNull(),
    )
    expect(blocks().map((code) => code.textContent)).toEqual([
      'const a = 1\n',
      'plain\n',
      'not coloured\n',
      'flowchart LR\n  a --> b\n',
      'broken\n',
    ])
    expect(
      [...article().querySelectorAll('pre')].map((pre) => pre.getAttribute('data-bp-coloured')),
    ).toEqual(['ts', null, null, 'mermaid', 'mermaid'])
  })

  test('colours nothing more once the article is gone', async () => {
    let give: (coloured: string) => void = () => undefined
    const slow = recording({
      highlight: () => new Promise<string>((done) => (give = done)) as unknown as string,
    })
    drawn('```ts\nconst a = 1\n```', { recording: slow })
    cleanup()
    give('<i>late</i>')
    await new Promise((done) => setTimeout(done, 20))
    expect(document.querySelector('article.bp-article')).toBeNull()
  })
})

describe('the diagrams in the article', () => {
  const SVG = '<svg viewBox="0 0 4 4"><rect width="4" height="4"></rect></svg>'
  // No `style` inside the drawing here: the DOM of the tests cannot parse one there (it takes the sheet out, and
  // what follows it), where a browser can. That the sanitiser of a drawing keeps a sheet is held in markdown.test.ts.
  const HOSTILE =
    '<svg onload="x()"><script>x()</script><rect id="r" width="4" height="4" onclick="y()"></rect></svg>'

  test('are asked for one at a time, each with an id of its own, in the scheme of the page', async () => {
    const { asked } = drawn(FILE, { dark: true, recording: recording({ draw: () => SVG }) })
    await waitFor(() => expect(figures()).toHaveLength(2))
    // Each with an id of its own, which counts for the page: never one used before.
    expect(
      asked.drawn.map(([id, text, dark]) => [id.match(/^bp-diagram-\d+$/) !== null, text, dark]),
    ).toEqual([
      [true, 'flowchart LR\n  a --> b\n', true],
      [true, 'broken\n', true],
    ])
    expect(new Set(asked.drawn.map(([id]) => id)).size).toBe(2)
    expect(figures().map((figure) => figure.getAttribute('role'))).toEqual(['img', 'img'])
    expect(figures().map((figure) => figure.getAttribute('aria-label'))).toEqual([
      'diagram',
      'diagram',
    ])
    expect(figures().map((figure) => figure.querySelector('svg') !== null)).toEqual([true, true])
    // The block stays inside each, with the source of its drawing, that it can be drawn again.
    expect(figures().map((figure) => figure.querySelector(':scope pre')?.textContent)).toEqual([
      'flowchart LR\n  a --> b\n',
      'broken\n',
    ])
    // The blocks of code that are no diagram stay where they were.
    expect(article().querySelectorAll('pre').length).toBe(5)
  })

  test('never repeat an id in the page, from one article to the next', async () => {
    const first = drawn('```mermaid\nflowchart LR\n```', {
      recording: recording({ draw: () => SVG }),
    })
    await waitFor(() => expect(figures()).toHaveLength(1))
    const ids = [...first.asked.drawn].map(([id]) => id)
    cleanup()
    const second = drawn('```mermaid\nflowchart LR\n```', {
      recording: recording({ draw: () => SVG }),
    })
    await waitFor(() => expect(figures()).toHaveLength(1))
    expect([...ids, ...second.asked.drawn.map(([id]) => id)].length).toBe(
      new Set([...ids, ...second.asked.drawn.map(([id]) => id)]).size,
    )
  })

  test('are drawn through the sanitiser of a drawing, which keeps its names and takes what would run', async () => {
    const { through } = drawn('```mermaid\nflowchart LR\n```', {
      recording: recording({ draw: () => HOSTILE }),
    })
    await waitFor(() => expect(figures()).toHaveLength(1))
    // The drawing as it came went to the sanitiser, and what the sanitiser gave back is what the page holds.
    expect(through).toEqual([HOSTILE])
    const figure = figures()[0] as HTMLElement
    expect(figure.innerHTML).toContain('<rect id="r" width="4" height="4"></rect>')
    expect(figure.innerHTML).not.toMatch(/onload|onclick|<script/)
  })

  test('stay as their source, and say so, where no drawing comes back, where it fails, and where it is empty', async () => {
    drawn('```mermaid\none\n```\n\n```mermaid\ntwo\n```\n\n```mermaid\nthree\n```', {
      recording: recording({
        draw: (_id, text) => {
          if (text.startsWith('two')) throw new Error('Mermaid threw')
          return undefined
        },
      }),
    })
    await waitFor(() => expect(article().querySelectorAll('.bp-diagram-not-drawn')).toHaveLength(3))
    expect(
      [...article().querySelectorAll('p.bp-diagram-not-drawn')].map((note) =>
        note.getAttribute('role'),
      ),
    ).toEqual(['status', 'status', 'status'])
    expect(
      [...article().querySelectorAll('p.bp-diagram-not-drawn')].every(
        (note) => note.textContent === 'This diagram could not be drawn. Its source is shown.',
      ),
    ).toBe(true)
    expect(figures()).toHaveLength(0)
    expect(blocks().map((code) => code.textContent)).toEqual(['one\n', 'two\n', 'three\n'])
    // The note stands before its block.
    expect(
      [...article().children].map(
        (child) => `${child.tagName}:${child.textContent?.trim().slice(0, 6)}`,
      ),
    ).toEqual(['P:This d', 'PRE:one', 'P:This d', 'PRE:two', 'P:This d', 'PRE:three'])
  })

  test('are drawn again for the other scheme, and not twice for one', async () => {
    const { asked } = drawn('```mermaid\nflowchart LR\n```', {
      dark: false,
      recording: recording({ draw: (_id, text, dark) => `<svg data-dark="${dark}">${text}</svg>` }),
    })
    await waitFor(() => expect(figures()).toHaveLength(1))
    expect(figures()[0]?.querySelector('svg')?.getAttribute('data-dark')).toBe('false')
    cleanup()
    const dark = recording({
      draw: (_id, text, isDark) => `<svg data-dark="${isDark}">${text}</svg>`,
    })
    drawn('```mermaid\nflowchart LR\n```', { dark: true, recording: dark })
    await waitFor(() => expect(figures()).toHaveLength(1))
    expect(figures()[0]?.querySelector('svg')?.getAttribute('data-dark')).toBe('true')
    expect(asked.drawn).toHaveLength(1)
    expect(dark.asked.drawn).toHaveLength(1)
  })

  test('give their block back when the scheme of the page changes under them, and are drawn for the other', async () => {
    const { again, asked } = drawn('```mermaid\nflowchart LR\n  a --> b\n```', {
      dark: false,
      recording: recording({ draw: (_id, text, dark) => `<svg data-dark="${dark}">${text}</svg>` }),
    })
    await waitFor(() => expect(figures()).toHaveLength(1))
    const before = figures()[0] as HTMLElement
    again(true)
    await waitFor(() =>
      expect(figures()[0]?.querySelector('svg')?.getAttribute('data-dark')).toBe('true'),
    )
    // The drawing of the light scheme is gone from the page, with the block that was in it drawn again for the other.
    expect(before.isConnected).toBe(false)
    expect(figures()).toHaveLength(1)
    expect(figures()[0]?.querySelector(':scope pre')?.textContent).toBe('flowchart LR\n  a --> b\n')
    expect(asked.drawn.map(([, , dark]) => dark)).toEqual([false, true])
  })
  test("are links that lead where the article's lead: the outside in a tab of its own, a document in Blueprint", async () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06): the article left a link of a drawing to the
    // browser, as Mermaid wrote it (`xlink:href`).
    const record = recording({
      draw: () =>
        '<svg xmlns="http://www.w3.org/2000/svg"><a xlink:href="https://example.com/x"><text>outside</text></a><a xlink:href="./outbox.md"><text>inside</text></a></svg>',
    })
    const { opened } = drawn('# Title\n\n```mermaid\nflowchart LR\n  a --> b\n```\n', {
      recording: record,
    })
    await waitFor(() => expect(figures()).toHaveLength(1))
    const links = [...(figures()[0]?.querySelectorAll('a') ?? [])]
    expect(links).toHaveLength(2)
    expect(
      links.map((link) => [
        link.getAttribute('data-bp-link'),
        link.getAttribute('href'),
        link.getAttribute('target'),
      ]),
    ).toEqual([
      ['outside', null, '_blank'],
      // An `a` of SVG gives the `/` of its address back decoded, in a browser as in the DOM of the tests.
      [
        'reference',
        expect.stringMatching(/^\/d\/applications(%2F|\/)checkout(%2F|\/)prd(%2F|\/)outbox\.md$/),
        null,
      ],
    ])
    fireEvent.click(links[1] as Element)
    expect(opened).toEqual([
      { kind: 'reference', reference: 'applications/checkout/prd/outbox.md', hash: '' },
    ])
  })
  test('are not put in the page once the article is gone', async () => {
    let give: (svg: string) => void = () => undefined
    const slow = recording({
      draw: () => new Promise<string>((done) => (give = done)) as unknown as string,
    })
    drawn('```mermaid\nflowchart LR\n```', { recording: slow })
    cleanup()
    give('<svg></svg>')
    await new Promise((done) => setTimeout(done, 20))
    expect(document.querySelector('figure.bp-diagram')).toBeNull()
  })
})

/** The image of the article whose alternative text is `alt`. */
const image = (alt: string) =>
  article().querySelector<HTMLImageElement>(`img[alt="${alt}"]`) as HTMLImageElement

/** Puts a `createObjectURL` and a `revokeObjectURL` of the test over the ones of the window, and gives what they got. */
function objectURLs() {
  const made: Blob[] = []
  const revoked: string[] = []
  const before = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
  URL.createObjectURL = (blob: Blob): string => {
    made.push(blob)
    return `blob:made-${made.length}`
  }
  URL.revokeObjectURL = (url: string): void => {
    revoked.push(url)
  }
  return { made, revoked, restore: () => Object.assign(URL, before) }
}

describe('the images of the article', () => {
  const image = (alt: string) =>
    article().querySelector<HTMLImageElement>(`img[alt="${alt}"]`) as HTMLImageElement

  test('are asked for with the credentials, and shown from a local copy', async () => {
    const urls = objectURLs()
    try {
      const wire = fakeFetch(
        () =>
          new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
            headers: { 'Content-Type': 'image/svg+xml' },
          }),
        ORIGIN,
      )
      drawn(FILE, { wire })
      await waitFor(() => expect(image('a flow').getAttribute('src')).toBe('blob:made-1'))
      // Asked at the API, by the path of the file alone, with what the tab kept.
      expect(wire.asked.map((asked) => [asked.url, asked.headers.authorization])).toEqual([
        [`${ORIGIN}${ASSET}`, ALICE],
        [`${ORIGIN}/v1/documents/${IDs.prd}/assets/gone.png`, ALICE],
      ])
      // A local copy of each file, with the type the API gave it.
      const size = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>').length
      expect(urls.made.map((blob) => `${blob.size} ${blob.type}`)).toEqual([
        `${size} image/svg+xml`,
        `${size} image/svg+xml`,
      ])
      expect(image('a flow').classList.contains('bp-image-waiting')).toBe(false)
      expect(image('a flow').getAttribute('data-bp-image')).toBe(ASSET)
    } finally {
      urls.restore()
    }
  })

  test('say where the file of one could not be read, and take the picture off the page', async () => {
    const wire = fakeFetch((request) =>
      new URL(request.url).pathname.endsWith('gone.png')
        ? new Response('{"type":"about:blank","title":"Not Found","status":404}', {
            status: 404,
            headers: { 'Content-Type': 'application/problem+json' },
          })
        : new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
            headers: { 'Content-Type': 'image/svg+xml' },
          }),
    )
    const urls = objectURLs()
    try {
      drawn(FILE, { wire })
      await waitFor(() => expect(article().querySelector('.bp-image-not-read')).not.toBeNull())
      expect(article().querySelector('.bp-image-not-read')?.textContent).toBe(
        'gone (the file of this image could not be read)',
      )
      expect(article().querySelector('img[alt="gone"]')).toBeNull()
      expect(image('a flow').getAttribute('src')).toBe('blob:made-1')
    } finally {
      urls.restore()
    }
  })

  test('give back the local copies when the article is gone, and ask no longer for one on its way', async () => {
    const urls = objectURLs()
    try {
      const wire = fakeFetch(
        (request) =>
          new URL(request.url).pathname.endsWith('gone.png')
            ? new Promise<Response>(() => undefined)
            : new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        ORIGIN,
      )
      drawn(FILE, { wire })
      await waitFor(() => expect(urls.made).toHaveLength(1))
      cleanup()
      expect(urls.revoked).toEqual(['blob:made-1'])
      // The call for the second file was told to stop.
      expect(wire.asked[1]?.init?.signal?.aborted).toBe(true)
      expect(document.querySelector('.bp-image-not-read')).toBeNull()
    } finally {
      urls.restore()
    }
  })

  test('show a picture inside a drawing of SVG from a local copy as well, asked for with the credentials', async () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06): the browser asked for the picture as written,
    // which sends no credentials, and the API answered 401.
    const urls = objectURLs()
    try {
      const wire = fakeFetch(
        () => new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        ORIGIN,
      )
      drawn(
        `# Title\n\n<svg width="10" height="10"><image href="${ORIGIN}${ASSET}" width="10" height="10"></image></svg>\n`,
        { wire },
      )
      await waitFor(() =>
        expect(article().querySelector('svg image')?.getAttribute('href')).toBe('blob:made-1'),
      )
      expect(wire.asked.map((asked) => [asked.url, asked.headers.authorization])).toEqual([
        [`${ORIGIN}${ASSET}`, ALICE],
      ])
      // Nothing is left that the browser would ask for as written.
      expect(article().querySelector('svg image')?.getAttribute('xlink:href')).toBeNull()
    } finally {
      urls.restore()
    }
  })

  test('ask for none where the document has no image of the API', () => {
    const { wire } = drawn('# Title\n\n![a picture](https://elsewhere.example/a.png)')
    expect(wire.asked).toHaveLength(0)
    expect(article().querySelector('img')).toBeNull()
    expect(article().querySelector('a.bp-image-outside')?.textContent).toBe(
      'a picture (an image that is not shown here)',
    )
  })

  test('what the API refuses as it knows the credentials no longer: the person is signed out, as for any page', async () => {
    // Found in the first review of P4 (2026-12-06): the image was said to be one whose file could not be read, and
    // the credentials were kept.
    const urls = objectURLs()
    try {
      const signedOut: number[] = []
      drawn(FILE, {
        wire: fakeFetch(
          (request) =>
            new URL(request.url).pathname.endsWith('gone.png')
              ? new Response('{"type":"about:blank","title":"Unauthorized","status":401}', {
                  status: 401,
                  headers: { 'Content-Type': 'application/problem+json' },
                })
              : new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
          ORIGIN,
        ),
        onSignedOut: () => signedOut.push(1),
      })
      await waitFor(() => expect(signedOut).toHaveLength(1))
      await Bun.sleep(50)
      // Said once; the image is not said to be one that could not be read.
      expect(signedOut).toHaveLength(1)
      expect(article().querySelector('.bp-image-not-read')).toBeNull()
      expect(image('a flow').getAttribute('src')).toBe('blob:made-1')
    } finally {
      urls.restore()
    }
  })
})

describe('what says that the article changed its height', () => {
  test('is said after an image is shown, after a diagram is drawn and after a block of code is coloured', async () => {
    // The page brings the person back to the part they asked for while what stands above it comes later
    // (`routes/d/$.tsx`). Found in Chrome 158 in the first review of P4 (2026-12-06).
    const urls = objectURLs()
    try {
      const grew: number[] = []
      drawn(FILE, {
        recording: recording({
          highlight: (code) => `<span class="hljs">${escaped(code)}</span>`,
          draw: () => '<svg xmlns="http://www.w3.org/2000/svg"><text>a</text></svg>',
        }),
        wire: fakeFetch(
          () => new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
          ORIGIN,
        ),
        onGrew: () => grew.push(1),
      })
      // The five blocks coloured, and the two diagrams drawn (the ways of the test draw both).
      await waitFor(() => expect(article().querySelectorAll('[data-bp-coloured]')).toHaveLength(5))
      await waitFor(() => expect(figures()).toHaveLength(2))
      await waitFor(() => expect(urls.made).toHaveLength(2))
      await waitFor(() => expect(grew).toHaveLength(7))
      // The image is said when its picture is shown, not when its file is read.
      const before = grew.length
      fireEvent.load(image('a flow'))
      expect(grew).toHaveLength(before + 1)
    } finally {
      urls.restore()
    }
  })
})

describe('the links of the article', () => {
  const link = (text: string) =>
    [...article().querySelectorAll<HTMLAnchorElement>('a')].find(
      (anchor) => anchor.textContent === text,
    ) as HTMLAnchorElement

  /** Clicks a link as the pointer would, and says whether the page was kept from following it. */
  function click(element: HTMLElement, init: MouseEventInit = {}): boolean {
    const event = createEvent.click(element, { button: 0, ...init })
    fireEvent(element, event)
    return event.defaultPrevented
  }

  test('are given to the screen by where they lead: a document, a reference, a part, and a file', () => {
    const { opened } = drawn()
    for (const [text, target] of [
      ['document', { kind: 'document', id: IDs.adr, hash: 'decision' }],
      ['part', { kind: 'fragment', hash: 'title' }],
      [
        'reference',
        { kind: 'reference', reference: 'applications/checkout/prd/missing.md', hash: '' },
      ],
      ['a file', { kind: 'asset', path: `/v1/documents/${IDs.adr}/assets/other.png` }],
    ] as const) {
      expect(click(link(text)), text).toBe(true)
      expect(opened.at(-1), text).toEqual(target)
    }
    expect(opened).toHaveLength(4)
    // What the browser would open, had it followed: the address of the portal.
    expect(link('document').getAttribute('href')).toBe(`/d/${IDs.adr}#decision`)
    expect(link('part').getAttribute('href')).toBe('#title')
  })

  test('to the outside are left to the browser, in a tab of their own', () => {
    const { opened } = drawn()
    expect(click(link('outside'))).toBe(false)
    expect(opened).toHaveLength(0)
    expect(link('outside').target).toBe('_blank')
    expect(link('outside').getAttribute('href')).toBe('https://example.com')
  })

  test('are left to the browser when another button, or a key that asks for a tab, goes with the click', () => {
    const { opened } = drawn()
    for (const init of [
      { button: 1 },
      { button: 2 },
      { ctrlKey: true },
      { metaKey: true },
      { shiftKey: true },
      { altKey: true },
    ]) {
      expect(click(link('document'), init), JSON.stringify(init)).toBe(false)
    }
    expect(opened).toHaveLength(0)
  })

  test('that the article did not direct are left to the browser', () => {
    const { opened } = drawn('# Title\n\n![a picture](https://elsewhere.example/a.png)')
    // The link of a picture the page does not show: given no target, as the browser follows it.
    const outside = article().querySelector('a.bp-image-outside') as HTMLAnchorElement
    expect(click(outside)).toBe(false)
    expect(opened).toHaveLength(0)
  })

  test('give nothing to the screen where no link is clicked', () => {
    const { opened } = drawn()
    expect(click(article().querySelector('h1') as HTMLElement)).toBe(false)
    expect(click(article())).toBe(false)
    expect(opened).toHaveLength(0)
  })
})

describe('a document composed for the article', () => {
  test('is made once for a file, and anew for another', () => {
    const services = theServices({ highlight: async () => undefined, draw: async () => undefined })
    const first = compose(FILE, PATH, services)
    expect(first).toEqual(compose(FILE, PATH, services))
    expect(compose('# Another', PATH, services).html).toBe('<h1 id="another">Another</h1>\n')
    const again: Composed = compose(FILE, PATH, services)
    expect(again.rawHtml).toBe(true)
    expect(again.outline[0]?.text).toBe('Title')
  })
})

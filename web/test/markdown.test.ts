import { afterAll, describe, expect, mock, test } from 'bun:test'
import { registerDom, unregisterDom } from './helpers/dom'
import { BODY, IDs, MARKDOWN } from './helpers/fixtures'
import { closeJsdom, theSanitizer, theServices } from './helpers/services'

// The DOM of happy-dom, for what parses and walks a page; then what reads it.
registerDom()
const { bodyOf } = await import('../src/markdown/body')
const { labelOf, renderMarkdown, wikiLinkOf } = await import('../src/markdown/render')
const { addressOf, targetOf } = await import('../src/markdown/links')
const { ARTICLE_REFUSALS, createSanitizer } = await import('../src/markdown/sanitize')
const { IMAGE, LINK, WAITING, codeBlocks, directLinks, followedOf, prepareArticle } = await import(
  '../src/markdown/enhance'
)
const { articleServices, portalWays, servicesOver } = await import('../src/markdown/services')
const { COLOURED, highlight } = await import('../src/markdown/shiki')
const { draw } = await import('../src/markdown/mermaid')
const { compose } = await import('../src/components/Article')

afterAll(() => {
  unregisterDom()
  closeJsdom()
})

/** What coloured code says, with its markup and its entities taken out. */
const textOf = (html?: string): string =>
  (html ?? '')
    .replace(/<[^>]+>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

const PATH = 'applications/checkout/prd/checkout-v2.md'
const API = 'https://api.example'
/** The address the portal gives a reference to `outbox.md` beside the document. */
const OUTBOX = /^\/d\/applications(%2F|\/)checkout(%2F|\/)prd(%2F|\/)outbox\.md$/

/** Prepares an article as the article makes it: in the content of a template. */
function prepared(html: string, path = PATH) {
  const page = document.createElement('template')
  page.innerHTML = html
  const outline = prepareArticle(page.content, path)
  return { html: page.innerHTML, outline }
}

/** The article of a page, read back as one. */
function parsed(html: string): HTMLElement {
  const page = document.createElement('div')
  page.innerHTML = html
  return page
}

describe('the body of a document', () => {
  test('is the file after the closing line of its header', () => {
    expect(bodyOf(MARKDOWN)).toBe(BODY)
    // The line after the closing one is empty, and is where the body begins.
    expect(BODY.startsWith('\n# Checkout v2')).toBe(true)
    expect(BODY).not.toContain('title:')
  })

  test('is the whole file when it has no header', () => {
    const file = '# Title\n\nText that starts with no line of dashes.'
    expect(bodyOf(file)).toBe(file)
    expect(bodyOf('')).toBe('')
  })

  test('is the whole file when what starts like a header is none the service keeps', () => {
    // A header left open, with a line of dashes alone: none the service keeps, as its scan says (`unclosed`).
    for (const file of ['---\ntitle: "Unclosed\n\n# Title', '---']) {
      expect(bodyOf(file), file).toBe(file)
    }
  })
})

describe('Markdown to HTML', () => {
  test('draws what markdown-it draws: headings, emphasis, struck text, a bare address and a table', () => {
    const { html, rawHtml } = renderMarkdown(
      '# Title\n\nText with **bold**, ~~struck~~ and https://example.com.\n\n| a | b |\n|---|---|\n| 1 | 2 |',
    )
    expect(rawHtml).toBe(false)
    expect(html).toContain('<h1>Title</h1>')
    expect(html).toContain('Text with <strong>bold</strong>, <s>struck</s> and')
    expect(html).toContain('<a href="https://example.com">https://example.com</a>')
    expect(html).toContain(
      '<table>\n<thead>\n<tr>\n<th>a</th>\n<th>b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>1</td>\n<td>2</td>\n</tr>\n</tbody>\n</table>',
    )
  })

  test('says when the author wrote HTML of their own, in a block or in a line', () => {
    expect(renderMarkdown('<div>a block</div>').rawHtml).toBe(true)
    expect(renderMarkdown('Text with <b>an inline tag</b>.').rawHtml).toBe(true)
    expect(renderMarkdown('Text with <i>an unclosed tag').rawHtml).toBe(true)
    // Escaped, and none: neither is HTML.
    expect(renderMarkdown('Text with \\<b>escaped\\</b>.').rawHtml).toBe(false)
    expect(renderMarkdown('Text with a < b and a > b.').rawHtml).toBe(false)
    // What a fence or a span of code holds is not HTML either.
    expect(renderMarkdown('`<b>code</b>`').rawHtml).toBe(false)
    expect(renderMarkdown('```\n<b>a block of code</b>\n```').rawHtml).toBe(false)
  })

  test('draws a list of tasks with a box each, which says whether it is done and cannot be changed', () => {
    const { html } = renderMarkdown(
      '- [ ] to do\n- [x] done\n- [X] done too\n- [ ]no space, a text\n',
    )
    const page = parsed(html)
    const list = page.querySelector('ul')
    expect(list?.classList.contains('bp-tasks')).toBe(true)
    const items = [...(list?.querySelectorAll('li') ?? [])]
    expect(items.map((item) => item.className)).toEqual([
      'bp-task',
      'bp-task bp-task-done',
      'bp-task bp-task-done',
      '',
    ])
    // The box is an element with the role of a box, and not an input: it says whether the task is done, and that it cannot be changed.
    const boxes = items.map((item) => item.querySelector('.bp-task-box'))
    expect(boxes.slice(0, 3).map((box) => box?.tagName)).toEqual(['SPAN', 'SPAN', 'SPAN'])
    expect(boxes.slice(0, 3).map((box) => box?.getAttribute('role'))).toEqual([
      'checkbox',
      'checkbox',
      'checkbox',
    ])
    expect(boxes.slice(0, 3).map((box) => box?.getAttribute('aria-disabled'))).toEqual([
      'true',
      'true',
      'true',
    ])
    expect(boxes.slice(0, 3).map((box) => box?.getAttribute('aria-checked'))).toEqual([
      'false',
      'true',
      'true',
    ])
    expect(html).not.toContain('<input')
    // The text is wrapped, apart from its box.
    expect(
      items.slice(0, 3).map((item) => item.querySelector('.bp-task-text')?.textContent),
    ).toEqual(['to do', 'done', 'done too'])
    // The fourth line is a list to Markdown, and the mark is its text.
    expect(items[3]?.textContent).toBe('[ ]no space, a text')
    expect(html).not.toContain('- [')
  })

  test('draws a wiki link with its text, and names the target as the author wrote it', () => {
    const { html } = renderMarkdown(
      'See [[applications/checkout/adr/outbox.md#decision|the decision]] and [[outbox.md]].',
    )
    expect(html).toContain(
      '<a href="applications/checkout/adr/outbox.md#decision" class="bp-wiki">the decision</a>',
    )
    expect(html).toContain('<a href="outbox.md" class="bp-wiki">outbox</a>')
  })

  test('draws an embedded picture as a picture, and an embedded document as a link that says it embeds', () => {
    const { html } = renderMarkdown('![[flow.png|a flow]] and ![[outbox.md#decision]].')
    expect(html).toContain('<img src="flow.png" alt="a flow" class="bp-wiki">')
    expect(html).toContain('<a href="outbox.md#decision" class="bp-wiki bp-embed">outbox</a>')
  })

  test('leaves what is no wiki link as text', () => {
    for (const text of ['[[ ]]', '[[]]', '[[a', 'a]]', '[[ ]\n[b]]', '[[a\nb]]', 'a [ b ] c']) {
      const { html } = renderMarkdown(text)
      expect(html, text).toContain(text)
      expect(html, text).not.toContain('class="bp-wiki"')
    }
  })

  test('reads the second wiki link of a line, and none of what stands open before it', () => {
    const { html } = renderMarkdown('[[a[[b]]')
    expect(html).toContain('[[a<a href="b" class="bp-wiki">b</a>')
    expect(renderMarkdown('[[a|b]][[c|d]]').html).toContain(
      '<a href="a" class="bp-wiki">b</a><a href="c" class="bp-wiki">d</a>',
    )
  })

  test('reads the target and the text of a wiki link as the service does', () => {
    expect(wikiLinkOf('a/b.md')).toEqual({ target: 'a/b.md', text: 'b' })
    expect(wikiLinkOf(' a/b.md#part ')).toEqual({ target: 'a/b.md#part', text: 'b' })
    expect(wikiLinkOf('a/b.md|the text')).toEqual({ target: 'a/b.md', text: 'the text' })
    expect(wikiLinkOf('a/b.md| the text | more')).toEqual({
      target: 'a/b.md',
      text: 'the text | more',
    })
    expect(wikiLinkOf('a/b.md| with \\| a pipe')).toEqual({
      target: 'a/b.md',
      text: 'with | a pipe',
    })
    expect(wikiLinkOf('a/b.md|')).toEqual({ target: 'a/b.md', text: 'b' })
    expect(labelOf('applications/checkout/prd.md')).toBe('prd')
    expect(labelOf('guide')).toBe('guide')
    expect(labelOf('#part')).toBe('#part')
  })

  test('draws an alert with its kind in words, as GitHub does', () => {
    const { html } = renderMarkdown(
      '> [!NOTE]\n> A note.\n\n> [!WARNING]\n> A warning,\n> in two lines.\n\n> A quotation that is no alert.\n\n> [!nOtE]\n> Lower case.\n\n> [!NONSENSE]\n> None of the five.\n\n> [!note] On the line of the marker, which GitHub draws as no alert.\n\n> [!TIP]\n>',
    )
    expect(html).toContain(
      '<blockquote class="bp-alert bp-alert-note">\n<p><span class="bp-alert-kind">Note</span>\nA note.</p>\n</blockquote>',
    )
    expect(html).toContain(
      '<blockquote class="bp-alert bp-alert-warning">\n<p><span class="bp-alert-kind">Warning</span>\nA warning,\nin two lines.</p>\n</blockquote>',
    )
    expect(html).toContain('<blockquote>\n<p>A quotation that is no alert.</p>\n</blockquote>')
    expect(html).toContain('<span class="bp-alert-kind">Note</span>\nLower case.')
    expect(html).toContain('[!NONSENSE]')
    expect(html).toContain('[!note] On the line of the marker')
    expect(html).toContain('<span class="bp-alert-kind">Tip</span>\n</p>')
    expect(html.match(/bp-alert-kind/g)).toHaveLength(4)
  })

  test('leaves a block of code and a block of a diagram as they are named', () => {
    const { html } = renderMarkdown(
      '```ts\nconst a = 1\n```\n\n```mermaid\nflowchart LR\n  a --> b\n```\n\n```\nplain\n```',
    )
    expect(html).toContain('<pre><code class="language-ts">const a = 1\n</code></pre>')
    expect(html).toContain(
      '<pre><code class="language-mermaid">flowchart LR\n  a --&gt; b\n</code></pre>',
    )
    expect(html).toContain('<pre><code>plain\n</code></pre>')
  })
})

describe('where a link leads', () => {
  const id = IDs.adr

  test('a document, by the address the service gives it, on any origin', () => {
    for (const origin of [API, 'http://localhost:3000', 'https://another.example:8443']) {
      expect(targetOf(`${origin}/v1/documents/${id}#decision`, PATH)).toEqual({
        kind: 'document',
        id,
        hash: 'decision',
      })
    }
    expect(targetOf(`${API}/v1/documents/${id.toUpperCase()}`, PATH)).toEqual({
      kind: 'document',
      id,
      hash: '',
    })
  })

  test('a file of a document, with what it is asked with', () => {
    expect(targetOf(`${API}/v1/documents/${id}/assets/flow.svg`, PATH)).toEqual({
      kind: 'asset',
      path: `/v1/documents/${id}/assets/flow.svg`,
    })
    expect(targetOf(`${API}/v1/documents/${id}/assets/report.pdf?download=1`, PATH)).toEqual({
      kind: 'asset',
      path: `/v1/documents/${id}/assets/report.pdf?download=1`,
    })
  })

  test('a part of the document shown', () => {
    expect(targetOf('#checkout-v2', PATH)).toEqual({ kind: 'fragment', hash: 'checkout-v2' })
    expect(targetOf('#a%20b', PATH)).toEqual({ kind: 'fragment', hash: 'a b' })
  })

  test('a reference as the author wrote it, made whole from the path of the document', () => {
    expect(targetOf('./missing.md', PATH)).toEqual({
      kind: 'reference',
      reference: 'applications/checkout/prd/missing.md',
      hash: '',
    })
    expect(targetOf('../../guides/outbox.md#decision', PATH)).toEqual({
      kind: 'reference',
      reference: 'applications/guides/outbox.md',
      hash: 'decision',
    })
    expect(targetOf('../../../guides/outbox.md#decision', PATH)).toEqual({
      kind: 'reference',
      reference: 'guides/outbox.md',
      hash: 'decision',
    })
    // Further up than the root goes: the root.
    expect(targetOf('../../../../../../guides/outbox.md', PATH)).toEqual({
      kind: 'reference',
      reference: 'guides/outbox.md',
      hash: '',
    })
    expect(targetOf('/applications/checkout/prd.md', PATH)).toEqual({
      kind: 'reference',
      reference: 'applications/checkout/prd.md',
      hash: '',
    })
    expect(targetOf('outbox.md', PATH)).toEqual({
      kind: 'reference',
      reference: 'applications/checkout/prd/outbox.md',
      hash: '',
    })
  })

  test('the outside: another site, a mail address, a picture written into the document, and a host without its scheme', () => {
    for (const href of [
      'https://example.com/spec',
      'http://example.com',
      'mailto:a@example.com',
      'data:image/png;base64,AA',
      '//another.example/a%20b',
      `${API}/v1/collections/applications/checkout`,
      `${API}/v1/documents/${id}/versions/2`,
      `${API}/v1/documents/not-a-uuid`,
      // A scheme that is no address: what the browser cannot parse either.
      'http://[',
    ]) {
      expect(targetOf(href, PATH), href).toEqual({ kind: 'outside' })
    }
  })

  test('an encoding that is not one is taken as it is written', () => {
    expect(targetOf('./a%zz.md', PATH)).toEqual({
      kind: 'reference',
      reference: 'applications/checkout/prd/a%zz.md',
      hash: '',
    })
    expect(targetOf('#%E0%A4%A', PATH)).toEqual({ kind: 'fragment', hash: '%E0%A4%A' })
  })

  test('the address the portal gives it', () => {
    expect(addressOf({ kind: 'document', id, hash: 'decision' })).toBe(`/d/${id}#decision`)
    expect(addressOf({ kind: 'document', id, hash: '' })).toBe(`/d/${id}`)
    expect(
      addressOf({ kind: 'reference', reference: 'guides/a b/ü.md', hash: 'the decision' }),
    ).toBe('/d/guides/a%20b/%C3%BC.md#the%20decision')
    expect(addressOf({ kind: 'fragment', hash: 'a b' })).toBe('#a%20b')
    expect(addressOf({ kind: 'fragment', hash: '' })).toBe('')
    expect(addressOf({ kind: 'asset', path: '/v1/x' })).toBe('')
    expect(addressOf({ kind: 'outside' })).toBe('')
  })
})

describe('the article prepared', () => {
  test('names each heading as GitHub does, and gives the outline', () => {
    const { html, outline } = prepared(
      '<h1>Checkout v2</h1><h2>Goals</h2><h2>🚀 Non-goals</h2><h2>Goals</h2><h3></h3><p>not a heading</p>',
    )
    expect(outline).toEqual([
      { level: 1, id: 'checkout-v2', text: 'Checkout v2' },
      { level: 2, id: 'goals', text: 'Goals' },
      { level: 2, id: '-non-goals', text: '🚀 Non-goals' },
      { level: 2, id: 'goals-1', text: 'Goals' },
      { level: 3, id: 'heading', text: '' },
    ])
    expect([...parsed(html).querySelectorAll('[id]')].map((element) => element.id)).toEqual([
      'checkout-v2',
      'goals',
      '-non-goals',
      'goals-1',
      'heading',
    ])
  })

  test('tells where each link leads, and writes the address the portal gives it', () => {
    const { html } = prepared(
      `<p><a href="${API}/v1/documents/${IDs.adr}#decision">the decision</a> <a href="#checkout-v2">top</a> <a href="https://example.com/spec">spec</a> <a href="./missing.md">missing</a> <a href="outbox.md" class="bp-wiki">outbox</a> <a href="//another.example/x">elsewhere</a></p>`,
    )
    const links = [...parsed(html).querySelectorAll('a')]
    expect(links.map((link) => link.getAttribute(LINK))).toEqual([
      'document',
      'fragment',
      'outside',
      'reference',
      'reference',
      'outside',
    ])
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      `/d/${IDs.adr}#decision`,
      '#checkout-v2',
      'https://example.com/spec',
      '/d/applications/checkout/prd/missing.md',
      '/d/applications/checkout/prd/outbox.md',
      '//another.example/x',
    ])
    // A link to the outside opens in a tab of its own, and the others where they are.
    expect(links.map((link) => link.getAttribute('target'))).toEqual([
      null,
      null,
      '_blank',
      null,
      null,
      '_blank',
    ])
    expect(links[2]?.getAttribute('rel')).toBe('noopener noreferrer')
    expect(links[0]?.rel).toBe('')
    expect(links.map((link) => followedOf(link))).toEqual([
      { kind: 'document', id: IDs.adr, hash: 'decision' },
      { kind: 'fragment', hash: 'checkout-v2' },
      { kind: 'outside' },
      { kind: 'reference', reference: 'applications/checkout/prd/missing.md', hash: '' },
      { kind: 'reference', reference: 'applications/checkout/prd/outbox.md', hash: '' },
      { kind: 'outside' },
    ])
    expect(links[0]?.textContent).toBe('the decision')
  })

  test('reads nothing from a link the article did not direct, nor what is not JSON', () => {
    const page = parsed(
      '<a href="/x">one</a><a data-bp-target="{broken">two</a><a data-bp-target="x">three</a>',
    )
    const links = [...page.querySelectorAll('a')]
    expect(followedOf(links[0] as Element)).toBeUndefined()
    expect(followedOf(links[1] as Element)).toBeUndefined()
    expect(followedOf(links[2] as Element)).toBeUndefined()
  })

  test("directs the links of a drawing as the article's, which name their address as `xlink:href`", () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06): left as Mermaid gives them, a node that was a link
    // to the outside left the portal in the tab, and one written by a relative path landed on the page that says
    // there is no page at this address.
    const page = parsed(
      '<svg><a xlink:href="https://example.com/x"><text>outside</text></a><a xlink:href="./outbox.md"><text>inside</text></a><a xlink:href="#goals"><text>part</text></a><a><text>no address</text></a></svg>',
    )
    directLinks(page, PATH)
    const links = [...page.querySelectorAll('a')]
    expect(
      links.map((link) => [
        link.getAttribute(LINK),
        link.getAttribute('href'),
        link.getAttribute('xlink:href'),
        link.getAttribute('target'),
        link.getAttribute('rel'),
      ]),
    ).toEqual([
      ['outside', null, 'https://example.com/x', '_blank', 'noopener noreferrer'],
      // An `a` of SVG gives the `/` of its address back decoded, in a browser as in the DOM of the tests.
      ['reference', expect.stringMatching(OUTBOX), null, null, null],
      ['fragment', '#goals', null, null, null],
      [null, null, null, null, null],
    ])
    expect(followedOf(links[1] as Element)).toEqual({
      kind: 'reference',
      reference: 'applications/checkout/prd/outbox.md',
      hash: '',
    })
  })

  test('marks the images that are files of the API, and takes their address off meanwhile', () => {
    const source = `${API}/v1/documents/${IDs.prd}/assets/checkout-flow.svg`
    const { html } = prepared(
      `<p><img src="${source}" alt="flow"> <img src="${source}?x=1" alt="again"></p>`,
    )
    const images = [...parsed(html).querySelectorAll('img')]
    expect(images.map((image) => image.getAttribute(IMAGE))).toEqual([
      `/v1/documents/${IDs.prd}/assets/checkout-flow.svg`,
      `/v1/documents/${IDs.prd}/assets/checkout-flow.svg?x=1`,
    ])
    expect(images.map((image) => image.getAttribute('src'))).toEqual([WAITING, WAITING])
    expect(images.map((image) => image.classList.contains('bp-image-waiting'))).toEqual([
      true,
      true,
    ])
    expect(images[0]?.alt).toBe('flow')
    // The smallest picture is a GIF of one pixel.
    expect(WAITING.startsWith('data:image/gif;base64,')).toBe(true)
  })

  test('takes the `srcset` off an image of the API, and off a picture written into the document that names one in its own', () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06): left in place, the browser chose the candidate it
    // names over the local copy on a display of two device pixels by one, and asked the API for it without the
    // credentials: the image was broken there.
    const source = `${API}/v1/documents/${IDs.prd}/assets/checkout-flow.svg`
    const other = `/v1/documents/${IDs.prd}/assets/other.png`
    const { html } = prepared(
      `<p><img src="${source}" srcset="${source} 2x, ${API}${other} 3x" sizes="100vw" alt="set"></p>`,
    )
    const images = [...parsed(html).querySelectorAll('img')]
    expect(images.map((image) => image.getAttribute('srcset'))).toEqual([null])
    expect(images.map((image) => image.getAttribute('sizes'))).toEqual([null])
    expect(images.map((image) => image.getAttribute('src'))).toEqual([WAITING])
    // A picture written into the document is shown as it is, but a candidate of its own that is not would be asked
    // for as written. (A comma ends a candidate, as in the browser: one inside a picture written into the document is
    // written `%2C`.)
    const written = prepared(
      '<p><img src="data:image/png;base64,AA" srcset="data:image/png;base64%2CBB 2x, ' +
        other +
        ' 3x" sizes="50vw" alt="dot"> <img src="data:image/png;base64,AA" srcset="data:image/png;base64%2CBB 2x" alt="kept"></p>',
    )
    const dots = [...parsed(written.html).querySelectorAll('img')]
    expect(dots.map((image) => image.getAttribute('srcset'))).toEqual([
      null,
      'data:image/png;base64%2CBB 2x',
    ])
    expect(dots.map((image) => image.getAttribute('sizes'))).toEqual([null, null])
    expect(dots.map((image) => image.getAttribute('src'))).toEqual([
      'data:image/png;base64,AA',
      'data:image/png;base64,AA',
    ])
    // What a `picture` offers to its image is read the same way.
    const picture = prepared(
      `<picture><source srcset="${other} 2x"><img src="data:image/png;base64,AA" alt="in a picture"></picture>`,
    )
    expect(parsed(picture.html).querySelector('source')?.getAttribute('srcset')).toBeNull()
  })

  test('marks a picture inside a drawing of SVG as an image, and takes the address off one that is not a file of the API', () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06): the browser asked for each as written, without
    // the credentials, and the API answered 401.
    const source = `${API}/v1/documents/${IDs.prd}/assets/mark.png`
    const { html } = prepared(
      `<svg><image href="${source}" width="10" height="10"></image><image xlink:href="${source}" width="10" height="10"></image><image href="/v1/documents/x/assets/y.png"></image><image href="https://elsewhere.example/a.png"></image><image href="data:image/png;base64,AA"></image></svg>`,
    )
    const pictures = [...parsed(html).querySelectorAll('image')]
    expect(
      pictures.map((picture) => [
        picture.getAttribute(IMAGE),
        picture.getAttribute('href'),
        picture.getAttribute('xlink:href'),
        picture.classList.contains('bp-image-waiting'),
      ]),
    ).toEqual([
      [`/v1/documents/${IDs.prd}/assets/mark.png`, WAITING, null, true],
      [`/v1/documents/${IDs.prd}/assets/mark.png`, WAITING, null, true],
      [null, null, null, false],
      [null, null, null, false],
      [null, 'data:image/png;base64,AA', null, false],
    ])
  })

  test('makes a link of an image that is not a file of the API', () => {
    const { html } = prepared(
      '<p><img src="https://elsewhere.example/a.png" alt="a picture"> <img src="./local.png"> <img src="local.png"></p>',
    )
    const page = parsed(html)
    expect(page.querySelector('img')).toBeNull()
    const links = [...page.querySelectorAll('a.bp-image-outside')]
    expect(links.map((link) => link.textContent)).toEqual([
      'a picture (an image that is not shown here)',
      './local.png (an image that is not shown here)',
      'local.png (an image that is not shown here)',
    ])
    expect(links.map((link) => link.getAttribute(LINK))).toEqual(['outside', 'outside', 'outside'])
    expect(links[0]?.getAttribute('href')).toBe('https://elsewhere.example/a.png')
    expect(links[0]?.getAttribute('target')).toBe('_blank')
    expect(links[0]?.getAttribute('rel')).toBe('noopener noreferrer')
  })

  test('shows a picture written into the document as it is', () => {
    const { html } = prepared('<p><img src="data:image/png;base64,AA" alt="dot"></p>')
    expect(html).toBe('<p><img src="data:image/png;base64,AA" alt="dot"></p>')
  })

  test('gives each table a frame to scroll in', () => {
    const { html } = prepared(
      '<table><tbody><tr><td>a</td></tr></tbody></table><p>after</p><table></table>',
    )
    const page = parsed(html)
    const frames = [...page.querySelectorAll('div.bp-table')]
    expect(frames).toHaveLength(2)
    expect(frames.map((frame) => frame.children.length)).toEqual([1, 1])
    expect(frames.every((frame) => frame.firstElementChild?.tagName === 'TABLE')).toBe(true)
    expect([...page.children].map((child) => child.tagName)).toEqual(['DIV', 'P', 'DIV'])
  })

  test('names the code blocks with the language their fence named, and no other', () => {
    const page = parsed(
      '<pre><code class="language-ts">a</code></pre><pre><code class="language-Mermaid">b</code></pre><pre><code class="foo language-bash bar">c</code></pre><pre><code>plain</code></pre><pre><code class="language-xyz">x</code></pre><p><code class="language-ts">inline</code></p>',
    )
    const blocks = codeBlocks(page)
    expect(blocks.map(({ language }) => language)).toEqual(['ts', 'mermaid', 'bash', 'xyz'])
    expect(blocks.map(({ code }) => code.textContent)).toEqual(['a', 'b', 'c', 'x'])
    expect(
      [...page.querySelectorAll('pre')].map((pre) => pre.getAttribute('data-bp-code')),
    ).toEqual(['ts', 'mermaid', 'bash', null, 'xyz'])
    expect(page.querySelector('p code')?.parentElement?.hasAttribute('data-bp-code')).toBe(false)
  })
})

describe('the sanitiser, over the window of jsdom', () => {
  const sanitize = theSanitizer()

  test('takes what would run a script or load what a document names', () => {
    const clean = sanitize(
      '<script>x()</script><img src="a.png" onerror="x()"><a href="javascript:x()">a</a><p onclick="x()">ok <b>bold</b></p><iframe src="https://evil.example/x"></iframe><object data="x"></object><embed src="x"><form action="x"><input formaction="x"></form><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example"><a href="data:text/html,<script>x()</script>">d</a><svg onload="x()"><circle r="1"/></svg><math><mi xlink:href="javascript:x()">y</mi></math><foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src=x onerror=x()></body></foreignObject>',
    )
    expect(clean).not.toMatch(
      /<script|<iframe|<object|<embed|<form|<base|<meta|<foreignObject|onerror|onclick|onload|javascript:/i,
    )
    // What was held inside what is refused stays.
    expect(clean).toContain('<p>ok <b>bold</b></p>')
    expect(clean).toContain('<img src="a.png">')
    expect(clean).toContain('<a>a</a>')
    expect(clean).toContain('<circle r="1"></circle>')
    expect(clean).toBe(
      '<img src="a.png"><a>a</a><p>ok <b>bold</b></p><a>d</a><svg><circle r="1"></circle></svg><math><mi>y</mi></math>',
    )
  })

  test('refuses the elements of a form and of media, and keeps what they hold', () => {
    const clean = sanitize(
      '<form action="/v1/x" method="post"><label for="a">Password</label><input id="a" type="password"><select name="s"><option value="1">one</option></select><textarea>t</textarea><button type="submit">Sign in</button><fieldset><legend>l</legend></fieldset><output>o</output></form><dialog open>d</dialog><canvas>c</canvas><video controls src="/v1/documents/x/assets/v.mp4">v</video><audio src="a.mp3">a</audio><p>after</p>',
    )
    // What each of them holds stays, as text and in order.
    expect(clean).toBe('PasswordonetSign inlodc<p>after</p>')
    expect(clean.replace('<p>after</p>', '')).not.toContain('<')
  })

  test('refuses the styles and the names of an author, which would reach outside the article', () => {
    expect(ARTICLE_REFUSALS.FORBID_ATTR).toEqual(['style', 'id', 'name', 'background', 'poster'])
    expect(ARTICLE_REFUSALS.FORBID_TAGS).toEqual([
      'style',
      'form',
      'input',
      'button',
      'select',
      'option',
      'optgroup',
      'textarea',
      'label',
      'fieldset',
      'legend',
      'datalist',
      'output',
      'dialog',
      'iframe',
      'embed',
      'object',
      'canvas',
      'audio',
      'video',
      'track',
      'link',
      'meta',
      'base',
    ])
    const clean = sanitize(
      '<style>body { display: none }</style><p id="goals" name="body" style="color:red;position:fixed">t</p><a id="x" name="y" href="#z" style="color:blue">l</a><h2 id="goals">Goals</h2>',
    )
    expect(clean).not.toMatch(/<style|\bstyle=|id=|name=/i)
    expect(clean).toContain('<p>t</p>')
    expect(clean).toContain('<a href="#z">l</a>')
    expect(clean).toContain('<h2>Goals</h2>')
  })

  test('refuses the attributes that would have the browser ask for a picture without the credentials', () => {
    // Found in Chrome 158 in the first review of P4 (2026-12-06): a table written with `background` kept it, and the
    // page asked for the picture as written. DOMPurify keeps `background` and `poster` by default; `ping`, `longdesc`
    // and the rest it does not (measured the same day).
    const clean = sanitize(
      '<body background="a.png"><table background="b.png"><tr><td background="c.png">t</td></tr></table><img src="d.png" poster="e.png">',
    )
    expect(clean).not.toMatch(/background=|poster=/i)
    expect(clean).toContain('<td>t</td>')
    expect(clean).toContain('<img src="d.png">')
  })

  test('keeps what an article draws', () => {
    const drawn =
      '<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>b</td>\n</tr>\n</tbody>\n</table>\n<ul>\n<li class="bp-task"><span class="bp-task-box" role="checkbox" aria-checked="true" aria-disabled="true"></span><span class="bp-task-text">t</span></li>\n</ul>\n<blockquote class="bp-alert bp-alert-note">\n<p><span class="bp-alert-kind">Note</span>\nText</p>\n</blockquote>\n<pre><code class="language-ts">a &lt; b &amp;&amp; c</code></pre>\n<p><del>d</del> <s>s</s> <code class="language-ts">a &lt; b</code> <a href="https://example.com/">l</a> <a href="outbox.md" class="bp-wiki">o</a> <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="x" class="bp-wiki"></p>\n<hr>\n<h2>🚀 Non-goals</h2>'
    expect(sanitize(drawn)).toBe(drawn)
  })

  test('is held to return text, and gives the purifier what it refuses', () => {
    const asked: unknown[] = []
    const purifier = {
      sanitize(html: string, refusals?: unknown) {
        asked.push(refusals)
        return html === '<nothing>' ? (null as unknown as string) : html
      },
    }
    const over = createSanitizer(purifier, ARTICLE_REFUSALS)
    expect(over('<p>ab</p>')).toBe('<p>ab</p>')
    expect(() => over('<nothing>')).toThrow(TypeError)
    expect(() => over('<nothing>')).toThrow('the sanitiser did not return HTML as text')
    expect(asked).toEqual([ARTICLE_REFUSALS, ARTICLE_REFUSALS, ARTICLE_REFUSALS])
    createSanitizer(purifier)('<b>ab</b>')
    expect(asked[3]).toEqual({})
  })
})

describe('the services of the article', () => {
  test('refuse a purifier that cannot run in its browser, which would give back what it is given', () => {
    const ways = { highlight: async () => undefined, draw: async () => undefined }
    expect(() =>
      servicesOver({ sanitize: (html: string) => html, isSupported: false }, ways),
    ).toThrow(RangeError)
    expect(() =>
      servicesOver({ sanitize: (html: string) => html, isSupported: false }, ways),
    ).toThrow('this browser cannot run the sanitiser of documents')
    // And give both the sanitiser of an article and the one of a drawing over a purifier that can.
    const asked: unknown[] = []
    const services = servicesOver(
      {
        isSupported: true,
        sanitize: (html: string, refusals?: unknown) => {
          asked.push(refusals)
          return html
        },
      },
      ways,
    )
    services.sanitize('<p>a</p>')
    services.sanitizeDrawing('<svg></svg>')
    expect(asked).toEqual([ARTICLE_REFUSALS, {}])
    expect(services.highlight('a', 'ts')).resolves.toBeUndefined()
    expect(services.draw('a', 'b', false)).resolves.toBeUndefined()
  })

  test('are made for the portal over the window it runs in, with its ways', () => {
    // Under Bun the default import of DOMPurify is the factory, and the window is that of happy-dom.
    const services = articleServices()
    expect(typeof services.sanitize).toBe('function')
    expect(typeof services.sanitizeDrawing).toBe('function')
    expect(services.highlight('const a = 1', 'ts')).resolves.toContain('const')
  })

  test("the portal's ways colour code with Shiki as it is, and draw nothing where there is no layout", async () => {
    const ways = portalWays()
    const coloured = await ways.highlight('const a = 1', 'ts')
    expect(coloured).toContain('<span')
    expect(coloured).toContain('const')
    expect(coloured).toContain('--shiki-dark')
    expect(await ways.draw('a-drawing', 'flowchart LR\n  a --> b', false)).toBeUndefined()
  })

  test('give the sanitiser of an article with its refusals, and that of a drawing with the names and styles a drawing needs', () => {
    const services = theServices({ highlight: async () => undefined, draw: async () => undefined })
    expect(services.sanitize('<style>x</style><p id="a" style="color:red">t</p>')).toBe('<p>t</p>')
    const drawing =
      '<svg id="d" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" aria-roledescription="flowchart-v2"><style>.a{fill:#333}</style><g class="node"><rect width="5" height="3" style="fill: #ECECFF"></rect><text><tspan x="2.5">Find &lt; a</tspan></text></g><marker id="d_pointEnd" refX="5"><path d="M 0 0 L 5 3"></path></marker></svg>'
    expect(services.sanitizeDrawing(drawing)).toBe(drawing)
    expect(
      services.sanitizeDrawing(
        '<svg><script>x()</script><a href="javascript:x()"><text>t</text></a><circle onload="x()" r="1"/></svg>',
      ),
    ).toBe('<svg><a><text>t</text></a><circle r="1"></circle></svg>')
  })
})

describe('a document composed', () => {
  test('is rendered, sanitised and prepared, with its outline', () => {
    const composed = compose(
      MARKDOWN,
      PATH,
      theServices({ highlight: async () => undefined, draw: async () => undefined }),
    )
    const page = parsed(composed.html)
    expect(composed.rawHtml).toBe(true)
    expect([...page.querySelectorAll('h1, h2')].map((heading) => heading.id)).toEqual([
      'checkout-v2',
      'goals',
      '-non-goals',
      'goals-1',
    ])
    expect(composed.outline.map(({ text }) => text)).toEqual([
      'Checkout v2',
      'Goals',
      '🚀 Non-goals',
      'Goals',
    ])
    expect(page.querySelector('script')).toBeNull()
    expect(page.querySelector('b')?.textContent).toBe('bold')
    expect(page.querySelector('.bp-table table')).not.toBeNull()
    expect(page.querySelectorAll('.bp-task-box')).toHaveLength(2)
    expect(page.querySelector('pre[data-bp-code="ts"]')).not.toBeNull()
    expect(page.querySelector('pre[data-bp-code="mermaid"]')).not.toBeNull()
    expect(page.querySelector(`a[href="/d/${IDs.adr}#decision"]`)).not.toBeNull()
    expect(
      page.querySelector(`img[${IMAGE}="/v1/documents/${IDs.prd}/assets/checkout-flow.svg"]`),
    ).not.toBeNull()
    expect(page.textContent).not.toContain('title:')
  })

  test('says nothing of raw HTML for a document that has none, and keeps an empty body empty', () => {
    const services = theServices({ highlight: async () => undefined, draw: async () => undefined })
    expect(compose('# Only Markdown', PATH, services).rawHtml).toBe(false)
    expect(compose('', PATH, services)).toEqual({
      html: '',
      outline: [],
      rawHtml: false,
      path: PATH,
    })
  })
})

describe('the colour of code', () => {
  test('is given for a language the portal colours, by its name or by another Shiki gives it', async () => {
    const coloured = await highlight('const answer = (x) => `<b>$' + '{x}</b>`', 'ts')
    expect(coloured).toContain('<span')
    expect(coloured).toContain('--shiki-dark')
    expect(textOf(coloured)).toBe('const answer = (x) => `<b>$' + '{x}</b>`')
    // By another name, and in capitals.
    expect(await highlight('echo hi', 'BASH')).toContain('<span')
    expect(await highlight('echo hi', 'sh')).toContain('<span')
    expect(await highlight('SELECT 1', 'sql')).toContain('<span')
    expect(await highlight('a: 1', 'yml')).toContain('<span')
    expect(await highlight('syntax = "proto"', 'protobuf')).toContain('<span')
    expect(await highlight('package main', 'go')).toContain('<span')
    // Every language of the table, by its name: each file of Shiki loads and colours.
    for (const name of new Set(Object.values(COLOURED))) {
      expect(await highlight('a 1', name), name).toContain('<span')
    }
  })

  test('escapes what the code holds of markup', async () => {
    const coloured = await highlight('a < b && c > d', 'ts')
    expect(coloured).toContain('&lt;')
    expect(coloured).toContain('&amp;&amp;')
    expect(coloured).toContain('&gt;')
    expect(coloured).not.toContain('<b>')
  })

  test('is not given for a language not coloured, one Shiki does not know, a text, or a diagram', async () => {
    for (const language of [
      'text',
      'txt',
      'plaintext',
      'ansi',
      'mermaid',
      '',
      'not-a-language',
      'ts ',
      'shellsession',
    ]) {
      expect(await highlight('x', language), language).toBeUndefined()
    }
    expect(await highlight('x', 'brainfuck')).toBeUndefined()
    expect(await highlight('x', 'javascriptx')).toBeUndefined()
  })

  test('names languages that Shiki has a file for, with no other alias than the ones its own bundle gives', async () => {
    // What Shiki's own bundle says: the file of every language the portal colours, and its aliases (read on 2026-12-05).
    const { bundledLanguagesInfo } = await import('shiki/langs')
    expect(COLOURED.typescript).toBe('typescript')
    expect(COLOURED.ts).toBe('typescript')
    expect(COLOURED.bash).toBe('shellscript')
    expect(COLOURED).not.toHaveProperty('mermaid')
    for (const [name, full] of Object.entries(COLOURED)) {
      const info = bundledLanguagesInfo.find((language) => language.id === full)
      expect(info, name).toBeDefined()
      // A name that is no language of its own is one Shiki's bundle gives as an alias.
      if (name !== full) expect(info?.aliases, name).toContain(name)
      const file = Bun.file(
        new URL(`../node_modules/shiki/dist/langs/${full}.mjs`, import.meta.url),
      )
      expect(await file.exists(), name).toBe(true)
    }
    // And no alias of Shiki's bundle is left out.
    for (const info of bundledLanguagesInfo) {
      if (!Object.values(COLOURED).includes(info.id)) continue
      for (const alias of info.aliases ?? []) expect(COLOURED[alias], alias).toBe(info.id)
    }
    for (const language of [
      'terraform',
      'hcl',
      'proto',
      'graphql',
      'go',
      'rust',
      'python',
      'kotlin',
      'swift',
    ]) {
      expect(Object.values(COLOURED), language).toContain(language)
    }
  })
})

describe('a diagram', () => {
  /** A Mermaid of a test, which writes down what it is asked and answers what it is told. */
  function standIn(answer: { svg?: string; throws?: Error } = { svg: '<svg><rect/></svg>' }) {
    const state: { config: Record<string, unknown>; renders: { id: string; text: string }[] } = {
      config: {},
      renders: [],
    }
    const renderer = {
      initialize(config: Record<string, unknown>) {
        state.config = config
      },
      async render(id: string, text: string) {
        state.renders.push({ id, text })
        if (answer.throws !== undefined) throw answer.throws
        return { svg: answer.svg ?? '' }
      },
    }
    return { load: async () => ({ default: renderer }), state }
  }

  test('is drawn by Mermaid under the level of trust strict, with the labels of SVG and the layout dagre', async () => {
    const mermaid = standIn()
    const svg = await draw('bp-diagram-1', 'flowchart LR\n  a --> b', true, mermaid.load)
    expect(svg).toBe('<svg><rect/></svg>')
    expect(mermaid.state.config).toEqual({
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      layout: 'dagre',
      theme: 'dark',
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif',
    })
    expect(mermaid.state.renders[0]).toEqual({
      id: 'bp-diagram-1',
      text: 'flowchart LR\n  a --> b',
    })
    // In the light.
    await draw('bp-diagram-2', 'flowchart LR', false, mermaid.load)
    expect(mermaid.state.config.theme).toBe('default')
    expect(mermaid.state.renders[1]?.id).toBe('bp-diagram-2')
  })

  test('takes off the page what a drawing that failed may have left under its id', async () => {
    const root = parsed(
      '<div id="left"><span id="a-drawing"></span><span id="da-drawing"></span><span id="a-drawing-more"></span></div>',
    )
    await draw('a-drawing', 'flowchart LR', false, standIn().load, root)
    expect(root.innerHTML).toBe('<div id="left"><span id="a-drawing-more"></span></div>')
  })

  test('gives nothing when the diagram does not parse, when its type is unknown, when nothing comes back, and when Mermaid does not load', async () => {
    const broken = standIn({ throws: new Error('Parse error on line 2') })
    expect(await draw('d', 'flowchart LR\n  a -->', false, broken.load)).toBeUndefined()
    expect(
      await draw(
        'd',
        'nonsense\n  a b c',
        false,
        standIn({ throws: new TypeError('firstChild') }).load,
      ),
    ).toBeUndefined()
    expect(
      await draw('d', 'flowchart LR\n  a --> b', false, standIn({ svg: '  \n' }).load),
    ).toBeUndefined()
    const refuses = async (): Promise<never> => {
      throw new Error('the module did not load')
    }
    expect(await draw('d', 'flowchart LR', false, refuses)).toBeUndefined()
  })

  test('is nothing under Mermaid as it is where there is no layout, and leaves nothing in the page', async () => {
    document.body.innerHTML = '<p>the page</p>'
    expect(await draw('the-drawing', 'flowchart LR\n  a --> b', false)).toBeUndefined()
    expect(document.body.innerHTML).toBe('<p>the page</p>')
  }, 30_000)
})

describe('the colour of code when Shiki does not answer as it should', () => {
  /**
   * The colour of the portal in a module of its own, over a core of Shiki replaced as `core` says. What the pages
   * use is left as it is; the core is put back by `restore`.
   */
  async function withBrokenCore(name: string, core: Record<string, unknown>) {
    // A stand-in for the core of Shiki, of no type of its own.
    mock.module(
      'shiki/core',
      () => ({ createSingletonShorthands: (create: unknown) => create, ...core }) as never,
    )
    // Bun reads a query string as another module; TypeScript is not told of the file behind it.
    const another = `../src/markdown/shiki?${name}`
    const { highlight: colour } = (await import(another)) as typeof import('../src/markdown/shiki')
    return { colour, restore: () => mock.restore() }
  }
  test('where it fails, the block is left as it was drawn, and nothing is thrown to the page', async () => {
    const { colour, restore } = await withBrokenCore('failing', {
      createBundledHighlighter: () => (): never => {
        throw new Error('the engine of the colour could not be loaded')
      },
    })
    try {
      expect(await colour('const a = 1', 'ts')).toBeUndefined()
    } finally {
      restore()
    }
    expect(await highlight('echo hi', 'bash')).toContain('<span')
  })
  test('where it gives no code, nothing is put in the block', async () => {
    const { colour, restore } = await withBrokenCore('empty', {
      createBundledHighlighter: () => async (): Promise<unknown> => ({
        codeToHtml: async (): Promise<string> => '<pre class="shiki">nothing inside</pre>',
      }),
    })
    try {
      expect(await colour('const a = 1', 'ts')).toBeUndefined()
    } finally {
      restore()
    }
    expect(await highlight('echo hi', 'bash')).toContain('<span')
  })
})

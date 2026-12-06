/**
 * Markdown to HTML, in the rules of GitHub-flavoured Markdown that documents
 * of Blueprint are written with (ui.md, section 6.4). The HTML is not safe to
 * draw until it is sanitised (`sanitize.ts`).
 *
 * markdown-it draws tables, struck text and bare addresses by itself. Two
 * things are rules of the portal, for what the service reads in a file and
 * GitHub draws: a list of tasks, and a wiki link (architecture.md, section
 * 6.3). A block of a diagram and a block of code are left as they come: the
 * article gives them their colour and their shape after it is drawn
 * (`enhance.ts`).
 */
import type { StateCore, StateInline } from 'markdown-it'
import MarkdownIt from 'markdown-it'

/** What a wiki link names: an image when its target has the extension of one, a document otherwise. */
const IMAGE = /\.(?:png|jpe?g|gif|svg|webp|avif|bmp|ico)$/i

/** The markers of an alert as GitHub draws one, lower case: the first word of a quotation. */
const ALERT = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i

/**
 * The target and the text of a wiki link, as the service reads it
 * (architecture.md, section 6.3): `[[target]]`, a part of the document after a
 * `#`, and the text to show after a `|`. A pipe escaped with a backslash is
 * one, as in a table.
 */
export function wikiLinkOf(inner: string): { readonly target: string; readonly text: string } {
  const bar = inner.search(/(?<!\\)\|/)
  const target = (bar === -1 ? inner : inner.slice(0, bar)).trim()
  const given =
    bar === -1
      ? ''
      : inner
          .slice(bar + 1)
          .replace(/\\\|/g, '|')
          .trim()
  return { target, text: given === '' ? labelOf(target) : given }
}

/** What a wiki link shows when it names no text: the last of its path, without the extension and the part. */
export function labelOf(target: string): string {
  const path = target.split('#')[0] ?? ''
  const last = path.slice(path.lastIndexOf('/') + 1)
  return last.replace(/\.md$/i, '') || target
}

/** Reads a wiki link at `pos`, or says there is none: where it ends, its target and its text. */
function readWiki(
  source: string,
  pos: number,
  marker: string,
): { readonly end: number; readonly target: string; readonly text: string } | undefined {
  if (!source.startsWith(marker, pos)) return undefined
  const close = source.indexOf(']]', pos + marker.length)
  // None on the line, or a bracket left open inside: text, as Markdown has it.
  if (
    close === -1 ||
    source.slice(pos, close).includes('\n') ||
    source.slice(pos + marker.length, close).includes('[[')
  ) {
    return undefined
  }
  const { target, text } = wikiLinkOf(source.slice(pos + marker.length, close))
  if (target === '') return undefined
  return { end: close + 2, target, text }
}

/** `[[target|text]]`: a link to what the target names. */
function wikiLink(state: StateInline, silent: boolean): boolean {
  const read = readWiki(state.src, state.pos, '[[')
  if (read === undefined) return false
  if (!silent) {
    const open = state.push('link_open', 'a', 1)
    open.attrSet('href', read.target)
    open.attrSet('class', 'bp-wiki')
    const text = state.push('text', '', 0)
    text.content = read.text
    state.push('link_close', 'a', -1)
  }
  state.pos = read.end
  return true
}

/** `![[target]]`: an image when the target is one, and a link marked as an embedding otherwise. */
function wikiEmbed(state: StateInline, silent: boolean): boolean {
  const read = readWiki(state.src, state.pos, '![[')
  if (read === undefined) return false
  if (!silent) {
    const hash = read.target.indexOf('#')
    const target = hash === -1 ? read.target : read.target.slice(0, hash)
    if (IMAGE.test(target)) {
      const image = state.push('image', 'img', 0)
      image.attrSet('src', read.target)
      image.attrSet('alt', read.text)
      image.attrSet('class', 'bp-wiki')
      // The renderer reads the alternative of a picture from its children, which a picture of Markdown has.
      const alt = new state.Token('text', '', 0)
      alt.content = read.text
      image.children = [alt]
    } else {
      const open = state.push('link_open', 'a', 1)
      open.attrSet('href', read.target)
      open.attrSet('class', 'bp-wiki bp-embed')
      const text = state.push('text', '', 0)
      text.content = read.text
      state.push('link_close', 'a', -1)
    }
  }
  state.pos = read.end
  return true
}

const TASK = /^\[([ xX])\][ \t]/

/** `- [ ] to do`: a task, with a box that shows whether it is done and cannot be changed here. */
function taskLists(state: StateCore): void {
  const { tokens } = state
  for (let index = 2; index < tokens.length; index += 1) {
    const inline = tokens[index]
    const item = tokens[index - 2]
    if (
      inline?.type !== 'inline' ||
      tokens[index - 1]?.type !== 'paragraph_open' ||
      item?.type !== 'list_item_open' ||
      TASK.test(inline.content) === false
    ) {
      continue
    }
    const first = inline.children?.[0]
    if (first?.type !== 'text') continue
    const mark = TASK.exec(inline.content)
    if (mark === null) continue
    // The mark itself is taken out of the text, and drawn as a box before it: an element with the role of a box
    // and not an `input`, which the sanitiser lets no document hold (`sanitize.ts`).
    first.content = first.content.slice(mark[0].length)
    const box = new state.Token('bp_task_box', 'span', 0)
    box.attrSet('class', 'bp-task-box')
    box.attrSet('role', 'checkbox')
    box.attrSet('aria-checked', mark[1] === ' ' ? 'false' : 'true')
    box.attrSet('aria-disabled', 'true')
    // The text of the task is wrapped, that a task done can be struck through and not its box.
    const textOpen = new state.Token('bp_task_text', 'span', 1)
    textOpen.attrSet('class', 'bp-task-text')
    const textClose = new state.Token('bp_task_text', 'span', -1)
    inline.children = [box, textOpen, ...(inline.children ?? []), textClose]
    item.attrJoin('class', mark[1] === ' ' ? 'bp-task' : 'bp-task bp-task-done')
    // The list that holds it, for the page to lay the boxes out under one another.
    for (let above = index - 3; above >= 0; above -= 1) {
      const list = tokens[above]
      if (list?.type === 'bullet_list_open') {
        list.attrJoin('class', 'bp-tasks')
        break
      }
      if (list?.type === 'list_item_close' || list?.type === 'bullet_list_close') break
    }
  }
}

/** The kinds of an alert as GitHub names them, and what the article calls each in words: colour is never the only signal (ui.md, section 9). */
const ALERTS = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
} as const

/** `> [!NOTE]` and its four sisters: a quotation that says what it is, as GitHub draws one. */
function alerts(state: StateCore): void {
  const { tokens } = state
  for (let index = 2; index < tokens.length; index += 1) {
    const inline = tokens[index]
    const quote = tokens[index - 2]
    // The first paragraph of a quotation opens it: nothing stands between the two.
    if (inline?.type !== 'inline' || tokens[index - 1]?.type !== 'paragraph_open') continue
    if (quote?.type !== 'blockquote_open') continue
    const first = inline.children?.[0]
    if (first?.type !== 'text') continue
    const mark = ALERT.exec(first.content)
    if (mark === null) continue
    const kind = mark[1]?.toLowerCase() as keyof typeof ALERTS | undefined
    if (kind === undefined || !(kind in ALERTS)) continue
    // The marker is a line of its own: its line break, and what follows it of spaces, go with it.
    first.content = first.content.slice(mark[0].length)
    const children = inline.children ?? []
    if (first.content.replace(/^[ \t]+/, '') === '' && children[1]?.type === 'softbreak') {
      children.splice(0, 2, new state.Token('text', '', 0))
    } else {
      first.content = first.content.replace(/^[ \t]+/, '')
    }
    // The kind in words opens the quotation, before its text.
    const label = new state.Token('bp_alert_kind', 'span', 0)
    label.content = ALERTS[kind]
    inline.children?.unshift(label)
    quote.attrJoin('class', `bp-alert bp-alert-${kind}`)
  }
}

/** What a body of Markdown comes to. */
export interface Rendered {
  /** The HTML, before it is sanitised. */
  readonly html: string
  /** Whether the author wrote HTML of their own, which the article says above itself (ui.md, section 6.4). */
  readonly rawHtml: boolean
}

const markdown = new MarkdownIt({
  // The HTML an author wrote is passed on, and the sanitiser decides what survives of it (ui.md, section 13.3).
  html: true,
  // An address written bare is a link, as GitHub makes one.
  linkify: true,
  typographer: false,
})
markdown.inline.ruler.before('link', 'bp_wiki_link', wikiLink)
markdown.inline.ruler.before('image', 'bp_wiki_embed', wikiEmbed)
markdown.core.ruler.after('inline', 'bp_task_lists', taskLists)
markdown.core.ruler.after('bp_task_lists', 'bp_alerts', alerts)

/** The name of an alert is written by the renderer of tokens: not HTML an author wrote. */
markdown.renderer.rules.bp_alert_kind = (tokens, index) =>
  `<span class="bp-alert-kind">${tokens[index]?.content ?? ''}</span>\n`

/** The HTML of a body of Markdown, before it is sanitised. */
export function renderMarkdown(body: string): Rendered {
  const tokens = markdown.parse(body, {})
  const rawHtml = tokens.some(
    (token) =>
      token.type === 'html_block' ||
      (token.type === 'inline' &&
        token.children?.some((child) => child.type === 'html_inline') === true),
  )
  return { html: markdown.renderer.render(tokens, markdown.options, {}), rawHtml }
}

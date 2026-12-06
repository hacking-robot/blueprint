/**
 * What the article does to the HTML after the sanitiser, on the page (ui.md,
 * section 6.4): it names each heading as GitHub does, so that a link with a
 * fragment meets it; it tells where each link leads; it marks the images that
 * are files of the API, which are asked for with the credentials; and it gives
 * a table a frame to scroll in. The colour of code and the diagrams are drawn
 * after this, as they take time (`../components/Article.tsx`).
 */
import { headingSlugger } from '@blueprint/schemas/anchors'
import { addressOf, type LinkTarget, targetOf } from './links'

/**
 * What the functions of this file work on: an article, either as it stands in
 * the page or as it comes out of the sanitiser, which is the content of a
 * template (`compose`, in `../components/Article.tsx`).
 */
export type ArticleRoot = ParentNode & { readonly ownerDocument: Document }

/** A line of the outline: a heading, its level and the anchor that names it. */
export interface Heading {
  readonly level: number
  readonly id: string
  readonly text: string
}

/** The smallest picture there is, shown while the file of an image is asked for. */
export const WAITING =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

/** What a link is, for the page: where it leads. */
export type LinkKind = 'document' | 'reference' | 'fragment' | 'asset' | 'outside'

/** The names the article gives a link and an image, for the code that follows them. */
export const LINK = 'data-bp-link'
/** Where a link leads, as the article read it, written as JSON: a click reads it, and parses nothing again (`../components/Article.tsx`). */
export const TARGET = 'data-bp-target'
export const IMAGE = 'data-bp-image'

/** Names the headings, and gives the outline. A heading whose text gives no anchor gets one, that it may be reached. */
export function nameHeadings(article: ArticleRoot): Heading[] {
  const slugger = headingSlugger()
  const outline: Heading[] = []
  for (const heading of article.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
    const text = heading.textContent ?? ''
    const named = slugger(text)
    const id = named === '' ? slugger('heading') : named
    heading.id = id
    outline.push({ level: Number(heading.tagName.slice(1)), id, text })
  }
  return outline
}

/**
 * Tells where each link leads, and writes the address the portal gives it. A
 * link of an article is an `a[href]`; a link of a drawing is an `a` of SVG,
 * which names its address as `xlink:href`, and has that taken off when the
 * portal's address is written for it.
 */
export function directLinks(article: ArticleRoot, documentPath: string): void {
  for (const link of article.querySelectorAll<Element>('a')) {
    const written = link.getAttribute('href') ?? link.getAttribute('xlink:href')
    if (written === null) continue
    const target = targetOf(written, documentPath)
    link.setAttribute(LINK, target.kind)
    link.setAttribute(TARGET, JSON.stringify(target))
    const address = addressOf(target)
    if (address !== '') {
      link.setAttribute('href', address)
      link.removeAttribute('xlink:href')
    }
    // A link to the outside opens in a tab of its own, and names nothing of the page it left (ui.md, section 7.8).
    if (target.kind === 'outside' && /^(https?:)?\/\//i.test(written)) {
      link.setAttribute('target', '_blank')
      link.setAttribute('rel', 'noopener noreferrer')
    }
  }
}

/**
 * Where a link of an article leads, as its click reads it: nothing for a link
 * the article did not direct, which the browser follows as it is.
 */
export function followedOf(link: Element): LinkTarget | undefined {
  const written = link.getAttribute(TARGET)
  if (written === null) return undefined
  try {
    return JSON.parse(written) as LinkTarget
  } catch {
    return undefined
  }
}

/**
 * Whether every candidate of a `srcset` is a picture written into the document.
 * One that is not would be asked for as written, without the credentials. A
 * candidate ends at a comma, as in the browser's own reading.
 */
const writtenIn = (srcset: string): boolean =>
  srcset.split(',').every((candidate) => /^\s*data:/i.test(candidate))

/**
 * Takes the candidates off a picture unless all of them are written into the
 * document, with the `sizes` that chose among them: the browser takes a
 * candidate over `src`, and asks for it as written. Found in Chrome 158 in the
 * first review of P4 (2026-12-06): an image written in HTML with a `srcset`
 * kept it, and on a display of two device pixels by one the browser chose its
 * candidate over the local copy of the file, asked the API for it without the
 * credentials, and showed the image broken.
 */
function unofferCandidates(picture: Element): void {
  if (writtenIn(picture.getAttribute('srcset') ?? '')) return
  picture.removeAttribute('srcset')
  picture.removeAttribute('sizes')
}

/**
 * Marks the images that show a file of the API, and takes their address off
 * them meanwhile: asked for as written, the API would answer to a request with
 * no credentials. An image that is not a file of the API is a link to where it
 * was written: one from another host would not be drawn, for the policy of the
 * pages allows none (ui.md, section 7.7), and one written by a relative path
 * that the service did not resolve. A picture written into the document is
 * shown as it is.
 */
export function markImages(article: ArticleRoot, documentPath: string): void {
  for (const image of article.querySelectorAll<HTMLImageElement>('img')) {
    unofferCandidates(image)
    const source = image.getAttribute('src') ?? ''
    if (source === '' || source.startsWith('data:')) continue
    const target = targetOf(source, documentPath)
    if (target.kind === 'asset') {
      image.setAttribute(IMAGE, target.path)
      image.setAttribute('src', WAITING)
      image.classList.add('bp-image-waiting')
    } else if (target.kind !== 'fragment') {
      const link = article.ownerDocument.createElement('a')
      link.className = 'bp-image-outside'
      link.setAttribute('href', source)
      link.setAttribute(LINK, 'outside')
      link.setAttribute('target', '_blank')
      link.setAttribute('rel', 'noopener noreferrer')
      link.textContent = `${image.getAttribute('alt') || source} (an image that is not shown here)`
      image.replaceWith(link)
    }
  }
  // A picture inside a drawing of SVG is asked for by the browser as written, which sends no credentials (found in
  // Chrome 158 in the first review of P4, 2026-12-06: a 401 for each). One that is a file of the API is shown from a
  // local copy, as an image is; another has its address taken off, for a drawing has no link to leave in its place.
  for (const picture of article.querySelectorAll<SVGImageElement>('image')) {
    const source = picture.getAttribute('href') ?? picture.getAttribute('xlink:href') ?? ''
    if (source === '' || source.startsWith('data:')) continue
    const target = targetOf(source, documentPath)
    picture.removeAttribute('xlink:href')
    if (target.kind !== 'asset') {
      picture.removeAttribute('href')
      continue
    }
    picture.setAttribute(IMAGE, target.path)
    picture.setAttribute('href', WAITING)
    picture.classList.add('bp-image-waiting')
  }
  // What a `picture` offers to its image is read the same way.
  for (const source of article.querySelectorAll('source')) unofferCandidates(source)
}

/** Gives each table a frame, that a wide one scrolls instead of overflowing the page. */
export function frameTables(article: ArticleRoot): void {
  for (const table of article.querySelectorAll('table')) {
    const frame = article.ownerDocument.createElement('div')
    frame.className = 'bp-table'
    table.replaceWith(frame)
    frame.append(table)
  }
}

/** The code blocks the article colours and draws, each with the language its fence named. */
export function codeBlocks(
  article: ArticleRoot,
): { readonly code: HTMLElement; readonly language: string }[] {
  const blocks: { code: HTMLElement; language: string }[] = []
  for (const code of article.querySelectorAll<HTMLElement>('pre > code')) {
    const language = /(?:^|\s)language-([^\s]+)/.exec(code.className)?.[1]?.toLowerCase()
    if (language === undefined) continue
    code.parentElement?.setAttribute('data-bp-code', language)
    blocks.push({ code, language })
  }
  return blocks
}

/** Everything that is done to an article once, as soon as it is drawn. */
export function prepareArticle(article: ArticleRoot, documentPath: string): Heading[] {
  const outline = nameHeadings(article)
  directLinks(article, documentPath)
  markImages(article, documentPath)
  frameTables(article)
  codeBlocks(article)
  return outline
}

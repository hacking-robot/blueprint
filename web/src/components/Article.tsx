import { type MouseEvent, useEffect, useRef } from 'react'
import type { ApiClient } from '../api/client'
import { ApiProblemError } from '../api/problems'
import { bodyOf } from '../markdown/body'
import {
  codeBlocks,
  directLinks,
  followedOf,
  type Heading,
  IMAGE,
  prepareArticle,
} from '../markdown/enhance'
import type { LinkTarget } from '../markdown/links'
import { renderMarkdown } from '../markdown/render'
import type { ArticleServices } from '../markdown/services'

/** A document made ready to draw: its HTML, safe as it is; its outline; and whether its author wrote HTML of their own. */
export interface Composed {
  readonly html: string
  readonly outline: readonly Heading[]
  readonly rawHtml: boolean
  /** The path of the document, as the links of what is drawn are directed by it: the article, and each drawing in it. */
  readonly path: string
}

/**
 * Renders the file of a document and does what is done to it once (ui.md,
 * section 6.4), before it is drawn: the body is rendered, sanitised, and
 * prepared (`prepareArticle`), in the content of a template, which is the
 * place the sanitiser parsed it in. Nothing that is read here takes time: the
 * colour, the drawings and the files of the images come after (`Article`).
 */
export function compose(
  file: string,
  path: string,
  services: Pick<ArticleServices, 'sanitize'>,
): Composed {
  const { html, rawHtml } = renderMarkdown(bodyOf(file))
  const page = document.createElement('template')
  page.innerHTML = services.sanitize(html)
  const outline = prepareArticle(page.content, path)
  return { html: page.innerHTML, outline, rawHtml, path }
}

export interface ArticleProps {
  /** The document, as `compose` made it. */
  readonly composed: Composed
  /** Reads the files of the images in the article, with the credentials (ui.md, section 7.7). */
  readonly api: Pick<ApiClient, 'file'>
  readonly services: Pick<ArticleServices, 'highlight' | 'draw' | 'sanitizeDrawing'>
  /** The scheme of the page: a diagram is drawn for one or for the other. */
  readonly dark: boolean
  /** A link to a document, to a reference, to a part of the document or to a file was followed. A link to the outside is not: the browser opens it. */
  readonly onOpen: (target: LinkTarget) => void
  /** The API no longer knows the credentials (a 401 of the file of an image): the person signs in again, as for any page. */
  readonly onSignedOut?: () => void
  /**
   * The article changed its height: an image was shown or said not to be read, a
   * diagram was drawn or said not to be, a block of code was coloured. A page
   * brought to one of its parts is brought back to it (`routes/d/$.tsx`).
   */
  readonly onGrew?: () => void
}

/** Each drawing has an id of its own in the page, which its parts are named by: never one used before. */
let drawings = 0

/** What says that a diagram could not be drawn, above the block that stays as its source. */
function sayNotDrawn(before: HTMLElement): void {
  const note = document.createElement('p')
  note.className = 'bp-diagram-not-drawn'
  note.setAttribute('role', 'status')
  note.textContent = 'This diagram could not be drawn. Its source is shown.'
  before.before(note)
}

/** What stands where the file of an image could not be read: an image, or a picture inside a drawing of SVG. */
function sayNotRead(image: Element, path: string): void {
  const note = document.createElement('span')
  note.className = 'bp-image-not-read'
  note.textContent = `${image.getAttribute('alt') || path} (the file of this image could not be read)`
  image.replaceWith(note)
}

/**
 * The article of a document (ui.md, section 6.4): the rendered document, as
 * the sanitiser kept it. Drawn once, from a string; what takes time is done
 * to the page after it: code is coloured a block at a time, each diagram is
 * drawn in the place of its block, and each image that is a file of the API
 * is asked for with the credentials and shown from a local copy, since a
 * plain `<img>` cannot send the header (ui.md, section 7.7).
 *
 * The links are followed by the screen (`onOpen`): a link to a document opens
 * it in Blueprint, and one to the outside opens a tab of its own (ui.md,
 * section 7.8).
 */
export function Article({
  composed,
  api,
  services,
  dark,
  onOpen,
  onSignedOut,
  onGrew,
}: ArticleProps) {
  const article = useRef<HTMLElement>(null)
  // What the page wants to hear from the article, as it was given last: the effects below work on the page as
  // composed, and are not begun again for another function that says the same thing.
  const heard = useRef({ onSignedOut, onGrew })
  heard.current = { onSignedOut, onGrew }

  // biome-ignore lint/correctness/useExhaustiveDependencies: composed is what the page was drawn from; the effect works on that page, and is to run again for each new one
  useEffect(() => {
    const element = article.current
    if (element === null) return
    let live = true
    for (const { code, language } of codeBlocks(element)) {
      // A language the portal does not colour, or one Shiki does not know: the block stays as it was drawn.
      void services
        .highlight(code.textContent ?? '', language)
        .catch(() => undefined)
        .then((coloured) => {
          if (!live || coloured === undefined) return
          code.innerHTML = coloured
          code.parentElement?.setAttribute('data-bp-coloured', language)
          heard.current.onGrew?.()
        })
    }
    return () => {
      live = false
    }
  }, [composed, services])

  useEffect(() => {
    const element = article.current
    if (element === null) return
    let live = true
    // A drawing that is already in the page (the scheme changed) gives its block back, to be drawn again.
    for (const drawn of element.querySelectorAll('figure.bp-diagram')) {
      drawn.replaceWith(...[...drawn.children].filter((child) => child.tagName === 'PRE'))
    }
    const blocks = codeBlocks(element).filter(({ language }) => language === 'mermaid')
    void (async () => {
      // One at a time: Mermaid draws through the page.
      for (const { code } of blocks) {
        const block = code.parentElement
        if (block === null) continue
        drawings += 1
        const svg = await services
          .draw(`bp-diagram-${drawings}`, code.textContent ?? '', dark)
          .catch(() => undefined)
        if (!live) return
        if (svg === undefined) {
          sayNotDrawn(block)
        } else {
          const figure = document.createElement('figure')
          figure.className = 'bp-diagram'
          figure.setAttribute('role', 'img')
          figure.setAttribute('aria-label', 'diagram')
          figure.innerHTML = services.sanitizeDrawing(svg)
          // The links of the drawing lead where the article's do: a document opens in Blueprint, and the outside
          // opens a tab of its own (ui.md, section 7.8). Found in Chrome 158 in the first review of P4 (2026-12-06):
          // left as they came, a link to the outside left the portal in the tab, and one written by a relative path
          // landed on the page that says there is no page at this address.
          directLinks(figure, composed.path)
          // The block stays with its source, that the drawing can be made again.
          block.replaceWith(figure)
          figure.append(block)
        }
        heard.current.onGrew?.()
      }
    })()
    return () => {
      live = false
    }
  }, [composed, services, dark])

  // biome-ignore lint/correctness/useExhaustiveDependencies: composed is what the page was drawn from; the effect works on that page, and is to run again for each new one
  useEffect(() => {
    const element = article.current
    if (element === null) return
    let live = true
    const controller = new AbortController()
    const made: string[] = []
    // An image, and a picture inside a drawing of SVG (`enhance.ts`, `markImages`).
    for (const image of element.querySelectorAll<HTMLImageElement | SVGImageElement>(
      `img[${IMAGE}], image[${IMAGE}]`,
    )) {
      const path = image.getAttribute(IMAGE) ?? ''
      void api
        .file(path, { signal: controller.signal })
        .then((response) => response.blob())
        .then((blob) => {
          if (!live) return
          const url = URL.createObjectURL(blob)
          made.push(url)
          if (image instanceof HTMLImageElement) {
            // The height changes when the picture is shown, not when its file is read.
            image.addEventListener('load', () => heard.current.onGrew?.(), { once: true })
            image.src = url
          } else {
            image.setAttribute('href', url)
          }
          image.classList.remove('bp-image-waiting')
        })
        .catch((error: unknown) => {
          if (!live) return
          // The API no longer knows the credentials: the person signs in again, as for any page.
          if (error instanceof ApiProblemError && error.status === 401) {
            heard.current.onSignedOut?.()
            return
          }
          // Asked no longer: the document changed, or the person went away.
          if (!controller.signal.aborted) {
            sayNotRead(image, path)
            heard.current.onGrew?.()
          }
        })
    }
    return () => {
      live = false
      controller.abort()
      for (const url of made) URL.revokeObjectURL(url)
    }
  }, [composed, api])

  const onClick = (event: MouseEvent<HTMLElement>): void => {
    // The other button, and a key that asks for a tab or a window: the browser does what it does.
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return
    }
    const link = event.target instanceof Element ? event.target.closest('a') : null
    if (link === null || !event.currentTarget.contains(link)) return
    const target = followedOf(link)
    // A link to the outside, and one the article did not direct, are followed by the browser.
    if (target === undefined || target.kind === 'outside') return
    event.preventDefault()
    onOpen(target)
  }

  return (
    <>
      {composed.rawHtml && (
        <p className="bp-raw-html">
          This document contains HTML written by its author. It is shown as the sanitiser kept it.
        </p>
      )}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the click is one on a link inside the article, and a link is reached by the keyboard, which fires the same click */}
      <article
        ref={article}
        className="bp-article"
        onClick={onClick}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: the HTML is the document as the sanitiser kept it (compose)
        dangerouslySetInnerHTML={{ __html: composed.html }}
      />
    </>
  )
}

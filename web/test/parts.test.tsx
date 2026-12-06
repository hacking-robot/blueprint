import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import type { AssetList, DocumentLinks, FolderList } from '../src/api/client'
import { registerDom } from './helpers/dom'
import { drawIn } from './helpers/draw'
import {
  aDocument,
  aList,
  aListedDocument,
  aRefusal,
  folders,
  IDs,
  theLinks,
} from './helpers/fixtures'
import { itemNamed, openMenu } from './helpers/menus'
import { takeThePageDown } from './helpers/services'

// The DOM, then what draws and what reads the window.
registerDom()
const { cleanup, fireEvent, screen, waitFor } = await import('@testing-library/react')
const { DocumentActions, DOWNLOAD_KEEP_MS, downloadFile } = await import(
  '../src/components/DocumentActions'
)
const { Counts, DocumentRail, Outline } = await import('../src/components/DocumentRail')
const { DocTable, resetOf } = await import('../src/components/DocTable')
const { FileCard } = await import('../src/components/FileCard')
const { FolderTree } = await import('../src/components/FolderTree')
const { Navigation, NO_GROUPS_OPEN } = await import('../src/components/Navigation')
const { NO_FILTERS } = await import('../src/filters')
const { keepCredentials, readCredentials } = await import('../src/credentials')
const { aCollection } = await import('./helpers/fixtures')

afterAll(takeThePageDown)
afterEach(() => {
  cleanup()
})

const ALICE = 'Basic YWxpY2U6d29uZGVybGFuZA=='

/** Links of a document as a count needs them: their kind alone. */
const linksOf = (...kinds: string[]): DocumentLinks['links'] =>
  kinds.map((kind) => ({ kind }) as unknown as DocumentLinks['links'][number])

/** Assets of a document as a count needs them: as many as asked for. */
const assetsOf = (count: number) =>
  Array.from({ length: count }, () => ({ name: 'an asset' })) as unknown as AssetList['assets']

/** Puts a `createObjectURL` and a `revokeObjectURL` of the test over the ones of the window, and gives what they got. */
function localCopies() {
  const before = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
  const made: Blob[] = []
  const taken: string[] = []
  URL.createObjectURL = (blob: Blob): string => {
    made.push(blob)
    return `blob:copy-${made.length}`
  }
  URL.revokeObjectURL = (url: string): void => {
    taken.push(url)
  }
  return {
    made,
    taken,
    restore: () => {
      URL.createObjectURL = before.create
      URL.revokeObjectURL = before.revoke
    },
  }
}

/** Puts a clipboard of the test on the window, which answers as it is told; and takes it off. */
function aClipboard(answer: 'yes' | 'no' | 'none' = 'yes') {
  const before = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const copied: string[] = []
  if (answer === 'none') {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  } else {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (answer === 'no') throw new Error('NotAllowedError')
          copied.push(text)
        },
      },
    })
  }
  return {
    copied,
    restore: () => {
      if (before === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', before)
    },
  }
}

describe('a document that is not Markdown (ui.md, section 6.4)', () => {
  const pdf = aDocument({ media_type: 'application/pdf', size_bytes: 2_048_000 })
  const FILE = `/v1/documents/${IDs.prd}/content`
  test('a card with the name of the file, its type and its size, read with the credentials and shown from a local copy', async () => {
    const copies = localCopies()
    const asked: string[] = []
    try {
      const drawn = await drawIn(
        <FileCard
          api={{
            file: async (path) => {
              asked.push(path)
              return new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } })
            },
          }}
          file={FILE}
          name="checkout-v2.pdf"
          mediaType={pdf.media_type}
          size={pdf.size_bytes}
        />,
      )
      await waitFor(() => expect(drawn.container.querySelector('.bp-file-open')).not.toBeNull())
      expect(asked).toEqual([FILE])
      expect(copies.made).toHaveLength(1)
      expect(drawn.container.querySelector('.bp-file-name')?.textContent).toBe('checkout-v2.pdf')
      expect(drawn.container.textContent).toContain('application/pdf · 2.0 MB')
      const open = drawn.container.querySelector<HTMLAnchorElement>('.bp-file-open')
      expect(open?.getAttribute('href')).toBe('blob:copy-1')
      expect(open?.getAttribute('target')).toBe('_blank')
      const download = drawn.container.querySelector<HTMLAnchorElement>('.bp-file-download')
      expect(download?.getAttribute('download')).toBe('checkout-v2.pdf')
    } finally {
      copies.restore()
    }
  })
  test('any other type is downloaded, and not opened', async () => {
    const copies = localCopies()
    try {
      const drawn = await drawIn(
        <FileCard
          api={{
            file: async () => new Response('x', { headers: { 'content-type': 'image/png' } }),
          }}
          file={FILE}
          name="flow.png"
          mediaType="image/png"
          size={512}
        />,
      )
      await waitFor(() => expect(drawn.container.querySelector('.bp-file-download')).not.toBeNull())
      expect(drawn.container.querySelector('.bp-file-open')).toBeNull()
      expect(drawn.container.textContent).toContain('image/png · 512 B')
    } finally {
      copies.restore()
    }
  })
  test('the card says while the file is read', async () => {
    let answer: (response: Response) => void = () => {}
    const drawn = await drawIn(
      <FileCard
        api={{
          file: () =>
            new Promise((done) => {
              answer = done
            }),
        }}
        file={FILE}
        name="a.pdf"
        mediaType="application/pdf"
        size={1}
      />,
    )
    expect(drawn.container.querySelector('[role="status"]')?.textContent).toBe('Reading the file…')
    answer(new Response('%PDF-1.4'))
    await waitFor(() => expect(drawn.container.querySelector('.bp-file-open')).not.toBeNull())
  })
  test('what could not be read is said, with the request id, and Retry asks again', async () => {
    const copies = localCopies()
    let asked = 0
    try {
      const drawn = await drawIn(
        <FileCard
          api={{
            file: async () => {
              asked += 1
              if (asked === 1) throw aRefusal(500, 'Internal Server Error', { requestId: 'req-9' })
              return new Response('%PDF-1.4')
            },
          }}
          file={FILE}
          name="a.pdf"
          mediaType="application/pdf"
          size={1}
        />,
      )
      await waitFor(() =>
        expect(drawn.container.textContent).toContain(
          'The file of this document could not be read.',
        ),
      )
      expect(drawn.container.textContent).toContain('req-9')
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(drawn.container.querySelector('.bp-file-open')).not.toBeNull())
      expect(asked).toBe(2)
      // A card that goes away takes its local copy back.
      drawn.takeDown()
      expect(copies.taken).toEqual(['blob:copy-1'])
    } finally {
      copies.restore()
    }
  })
  test('the API no longer knows the credentials: the person is sent to the sign-in page', async () => {
    keepCredentials({ authorization: ALICE })
    const drawn = await drawIn(
      <FileCard
        api={{
          file: async () => {
            throw aRefusal(401, 'Unauthorized')
          },
        }}
        file={FILE}
        name="a.pdf"
        mediaType="application/pdf"
        size={1}
      />,
    )
    await waitFor(() => expect(drawn.container.textContent).toContain('The sign-in page'))
    expect(readCredentials()).toBeUndefined()
  })
})

describe('the actions of the Read screen that write nothing (ui.md, section 6.4)', () => {
  const FILE = `/v1/documents/${IDs.prd}/content`
  const LINK = 'https://portal.example/d/01a228c4-0000-7000-8000-000000000001'
  const API = `/v1/documents/${IDs.prd}`
  const actions = (
    answers: {
      file?: (path: string) => Promise<Response>
      schedule?: (run: () => void, ms: number) => () => void
    } = {},
  ) => (
    <DocumentActions
      api={{ file: answers.file ?? (async () => new Response('the file')) }}
      file={FILE}
      name="checkout-v2.md"
      link={LINK}
      apiPath={API}
      {...(answers.schedule === undefined ? {} : { schedule: answers.schedule })}
    />
  )
  test('a file is sent to the browser as a download, from a local copy taken back a minute later', async () => {
    const copies = localCopies()
    const later: { run: () => void; ms: number }[] = []
    const schedule = (run: () => void, ms: number) => {
      later.push({ run, ms })
      return () => {}
    }
    const clicked: { href: string; download: string }[] = []
    // The link the function clicks for the person: what the browser is told.
    const click = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download })
    }
    try {
      await downloadFile(
        { file: async () => new Response('the file') },
        FILE,
        'checkout-v2.md',
        schedule,
      )
      expect(clicked).toEqual([{ href: 'blob:copy-1', download: 'checkout-v2.md' }])
      expect(later.map((timer) => timer.ms)).toEqual([DOWNLOAD_KEEP_MS])
      expect(copies.taken).toEqual([])
      later[0]?.run()
      expect(copies.taken).toEqual(['blob:copy-1'])
    } finally {
      HTMLAnchorElement.prototype.click = click
      copies.restore()
    }
  })
  /** Opens the menu, once it is closed, and gives its three items. */
  const open = async (): Promise<HTMLElement[]> =>
    openMenu(screen.getByRole('button', { name: 'Actions for this document' }), 3)
  test('the menu tells the link of the page and the path of the API, and copies either', async () => {
    const clipboard = aClipboard()
    try {
      const drawn = await drawIn(actions())
      const items = await open()
      // The link of the page, under which the id of the document is shown (ui.md, section 4).
      expect(items.map((item) => item.textContent?.replaceAll(/\s+/g, ' ').trim())).toEqual([
        'Download',
        `Copy link ${LINK}`,
        `Copy API path ${API}`,
      ])
      fireEvent.click(itemNamed(items, `Copy link ${LINK}`))
      await waitFor(() =>
        expect(drawn.container.querySelector('.bp-outcome')?.textContent).toContain(
          'Copied to the clipboard:',
        ),
      )
      expect(clipboard.copied).toEqual([LINK])
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(drawn.container.querySelector('.bp-outcome')).toBeNull()
      const again = await open()
      fireEvent.click(itemNamed(again, `Copy API path ${API}`))
      await waitFor(() => expect(clipboard.copied).toEqual([LINK, API]))
    } finally {
      clipboard.restore()
    }
  })
  test('a browser that does not let the page copy shows the text, selected', async () => {
    const clipboard = aClipboard('no')
    try {
      await drawIn(actions())
      fireEvent.click(itemNamed(await open(), `Copy link ${LINK}`))
      await waitFor(() =>
        expect((screen.getByLabelText('What was to be copied') as HTMLInputElement).value).toBe(
          LINK,
        ),
      )
      expect(screen.getByText(/did not let the page copy/)).toBeTruthy()
      // Taken away by its Dismiss, as what was copied is.
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(screen.queryByText(/did not let the page copy/)).toBeNull()
    } finally {
      clipboard.restore()
    }
  })
  test('a page with no clipboard is told the same', async () => {
    const clipboard = aClipboard('none')
    try {
      await drawIn(actions())
      fireEvent.click(itemNamed(await open(), `Copy link ${LINK}`))
      await waitFor(() =>
        expect((screen.getByLabelText('What was to be copied') as HTMLInputElement).value).toBe(
          LINK,
        ),
      )
    } finally {
      clipboard.restore()
    }
  })
  test('Download reads the file, and the menu says so meanwhile', async () => {
    const copies = localCopies()
    let answer: (response: Response) => void = () => {}
    const asked: string[] = []
    try {
      await drawIn(
        actions({
          file: (path) => {
            asked.push(path)
            return new Promise((done) => {
              answer = done
            })
          },
        }),
      )
      fireEvent.click(itemNamed(await open(), 'Download'))
      expect(asked).toEqual([FILE])
      expect(copies.made).toHaveLength(0)
      answer(new Response('the file'))
      await waitFor(() => expect(copies.made).toHaveLength(1))
      expect(itemNamed(await open(), 'Download')).toBeTruthy()
    } finally {
      copies.restore()
    }
  })
  test('a file that could not be read is said, and Retry asks again', async () => {
    let asked = 0
    const drawn = await drawIn(
      actions({
        file: async () => {
          asked += 1
          if (asked === 1) throw aRefusal(503, 'Service not ready', { requestId: 'req-3' })
          return new Response('the file')
        },
      }),
    )
    fireEvent.click(itemNamed(await open(), 'Download'))
    await waitFor(() =>
      expect(drawn.container.textContent).toContain('The file of this document could not be read.'),
    )
    expect(drawn.container.textContent).toContain('req-3')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(drawn.container.querySelector('[role="alert"]')).toBeNull())
    expect(asked).toBe(2)
  })
  test('the API no longer knows the credentials: the person is sent to the sign-in page', async () => {
    keepCredentials({ authorization: ALICE })
    const drawn = await drawIn(
      actions({
        file: async () => {
          throw aRefusal(401, 'Unauthorized')
        },
      }),
    )
    fireEvent.click(itemNamed(await open(), 'Download'))
    await waitFor(() => expect(drawn.container.textContent).toContain('The sign-in page'))
    expect(readCredentials()).toBeUndefined()
  })
})

describe('the right rail of a document (ui.md, sections 5 and 6.4)', () => {
  test('the outline: one line for each heading, each leading to its part; and a sentence when there is none', async () => {
    const outline = [
      { level: 1, id: 'context', text: 'Context' },
      { level: 2, id: 'the-service', text: 'The service' },
    ]
    const drawn = await drawIn(<Outline outline={outline} address={IDs.prd} />, '/d/x')
    const links = [...drawn.container.querySelectorAll('a')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
    ])
    expect(links).toEqual([
      ['Context', `/d/${IDs.prd}#context`],
      ['The service', `/d/${IDs.prd}#the-service`],
    ])
    expect(drawn.container.querySelector('.bp-outline-2')).not.toBeNull()
    const none = await drawIn(<Outline outline={[]} address={IDs.prd} />)
    expect(none.container.textContent).toContain('No heading in this document.')
  })
  test('the counts of links and assets: read as the page is drawn', async () => {
    const asked: string[] = []
    const drawn = await drawIn(
      <Counts
        api={{
          links: async (id) => {
            asked.push(`links ${id}`)
            return theLinks({
              document_id: id,
              links: linksOf('link', 'wiki', 'image', 'definition'),
            })
          },
          assets: async (id) => {
            asked.push(`assets ${id}`)
            return { document_id: id, assets: assetsOf(2) }
          },
        }}
        id={IDs.prd}
      />,
    )
    expect(drawn.container.querySelector('[role="status"]')?.textContent).toBe(
      'Counting the links and the assets…',
    )
    await waitFor(() =>
      expect(
        [...drawn.container.querySelectorAll('.bp-counts li')].map((li) => li.textContent),
      ).toEqual(['Links 3', 'Assets 2']),
    )
    expect(asked).toEqual([`links ${IDs.prd}`, `assets ${IDs.prd}`])
  })
  test('until the revision is indexed, the count of links is not shown, so that it is not read as none', async () => {
    const drawn = await drawIn(
      <Counts
        api={{
          links: async (id) =>
            theLinks({
              document_id: id,
              current_revision: 5,
              index_status: 'indexing',
              indexed_revision: 4,
            }),
          assets: async (id) => ({ document_id: id, assets: [] }),
        }}
        id={IDs.prd}
      />,
    )
    await waitFor(() => expect(drawn.container.querySelector('.bp-counts')).not.toBeNull())
    const line = drawn.container.querySelector('.bp-counts li')
    expect(line?.textContent).toBe('Links —not yet counted')
    expect(line?.querySelector('[title]')?.getAttribute('title')).toBe(
      'Counted once the document is indexed.',
    )
  })
  test('what could not be counted is said, and Retry asks again', async () => {
    let asked = 0
    const drawn = await drawIn(
      <Counts
        api={{
          links: async (id) => {
            asked += 1
            if (asked === 1) throw aRefusal(500, 'Internal Server Error')
            return theLinks({ document_id: id, current_revision: 1, indexed_revision: 1 })
          },
          assets: async (id) => ({ document_id: id, assets: [] }),
        }}
        id={IDs.prd}
      />,
    )
    await waitFor(() => expect(drawn.container.textContent).toContain('could not be counted.'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(
        [...drawn.container.querySelectorAll('.bp-counts li')].map((li) => li.textContent),
      ).toEqual(['Links 0', 'Assets 0']),
    )
  })
  test('the API no longer knows the credentials: the person is sent to the sign-in page', async () => {
    keepCredentials({ authorization: ALICE })
    const drawn = await drawIn(
      <Counts
        api={{
          links: async () => {
            throw aRefusal(401, 'Unauthorized')
          },
          assets: async (id) => ({ document_id: id, assets: [] }),
        }}
        id={IDs.prd}
      />,
    )
    await waitFor(() => expect(drawn.container.textContent).toContain('The sign-in page'))
    expect(readCredentials()).toBeUndefined()
  })
  test('the rail holds the outline, the Facts and the counts', async () => {
    const drawn = await drawIn(
      <DocumentRail
        outline={[{ level: 1, id: 'context', text: 'Context' }]}
        address={IDs.prd}
        header={aDocument().header}
        counts={<p className="of-the-test">Links 12 Assets 3</p>}
      />,
    )
    expect(drawn.container.querySelector('nav[aria-label="Outline"]')).not.toBeNull()
    expect(drawn.container.querySelector('[aria-label="Facts"]')).not.toBeNull()
    expect(drawn.container.querySelector('.of-the-test')?.textContent).toBe('Links 12 Assets 3')
    // Nothing for a revision that is not the current one.
    const bare = await drawIn(
      <DocumentRail outline={[]} address={`${IDs.prd}/v/2`} header={aDocument().header} />,
    )
    expect(bare.container.querySelector('.bp-counts')).toBeNull()
  })
})

describe('the tree of folders (ui.md, sections 6.3 and 10)', () => {
  const COLLECTION = 'applications/checkout'
  const root = folders(COLLECTION, [
    ['applications/checkout/prd', 12],
    ['applications/checkout/empty', 0],
  ])
  /** A tree over an API that records what it is asked and answers by folder. */
  async function aTree(
    selected = '',
    extra: { under?: (path: string) => ReturnType<typeof folders> | Error } = {},
  ) {
    const asked: string[] = []
    const selectedBy: string[] = []
    const drawn = await drawIn(
      <FolderTree
        api={{
          listFolders: async (query) => {
            asked.push(query.path ?? '')
            const answer = extra.under?.(query.path ?? '')
            if (answer instanceof Error) throw answer
            return answer ?? folders(query.path ?? '', [])
          },
        }}
        collection={COLLECTION}
        root={root.folders}
        selected={selected}
        onSelect={(path) => selectedBy.push(path)}
      />,
    )
    const lines = () => [...drawn.container.querySelectorAll('[role="treeitem"]')]
    const line = (name: string) =>
      lines().find(
        (item) =>
          item.textContent?.startsWith(name) ||
          item.querySelector('.bp-tree-name')?.textContent === name,
      )
    return { ...drawn, asked, selectedBy, lines, line }
  }
  test('the collection itself, then its folders with how many live documents are under them', async () => {
    const tree = await aTree()
    expect(tree.container.querySelector('[role="tree"][aria-label="Folders"]')).not.toBeNull()
    expect(
      tree
        .lines()
        .map((item) => [
          item.getAttribute('aria-level'),
          item.querySelector('.bp-tree-name')?.textContent,
          item.querySelector('.bp-tree-count')?.textContent,
        ]),
    ).toEqual([
      ['1', 'Every folder', undefined],
      ['2', 'prd', '12'],
      ['2', 'empty', '0'],
    ])
    expect(tree.asked).toEqual([])
  })
  test('a click on a line selects its folder and opens it; its folders are read one level at a time', async () => {
    const tree = await aTree('', { under: (path) => folders(path, [[`${path}/arch`, 3]]) })
    const prd = tree.line('prd')
    expect(prd?.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(prd as HTMLElement)
    expect(tree.selectedBy).toEqual(['applications/checkout/prd'])
    await waitFor(() => expect(tree.asked).toEqual(['applications/checkout/prd']))
    expect(tree.line('prd')?.getAttribute('aria-expanded')).toBe('true')
    // Read, then drawn: the folder under it, one level deeper.
    await waitFor(() =>
      expect(
        tree
          .lines()
          .map((item) => [
            item.getAttribute('aria-level'),
            item.querySelector('.bp-tree-name')?.textContent,
          ]),
      ).toEqual([
        ['1', 'Every folder'],
        ['2', 'prd'],
        ['3', 'arch'],
        ['2', 'empty'],
      ]),
    )
    expect(tree.line('arch')?.getAttribute('aria-selected')).toBe('false')
    // Which line is selected is the page's, given back to the tree.
    expect(tree.line('prd')?.className).not.toContain('is-selected')
    const inside = await aTree('applications/checkout/prd')
    expect(inside.line('prd')?.className).toContain('is-selected')
    expect(inside.line('prd')?.getAttribute('aria-selected')).toBe('true')
    // The tree of the first draw is gone, and the one of the second stands alone.
    expect(inside.line('Every folder')?.getAttribute('aria-selected')).toBe('false')
  })
  test('a click on the mark opens or closes the folder alone', async () => {
    const tree = await aTree()
    const mark = tree.line('prd')?.querySelector('.bp-tree-twist') as HTMLElement
    fireEvent.click(mark)
    expect(tree.selectedBy).toEqual([])
    expect(tree.line('prd')?.getAttribute('aria-expanded')).toBe('true')
    await waitFor(() => expect(tree.container.textContent).toContain('No folder under prd.'))
    fireEvent.click(tree.line('prd')?.querySelector('.bp-tree-twist') as HTMLElement)
    expect(tree.line('prd')?.getAttribute('aria-expanded')).toBe('false')
    expect(tree.selectedBy).toEqual([])
  })
  test('a folder under which no document lies cannot be opened', async () => {
    const tree = await aTree()
    const empty = tree.line('empty')
    expect(empty?.getAttribute('aria-expanded')).toBeNull()
    expect(empty?.querySelector('.bp-tree-twist')?.className).toContain('is-leaf')
    fireEvent.click(empty?.querySelector('.bp-tree-twist') as HTMLElement)
    expect(tree.asked).toEqual([])
    expect(tree.lines()).toHaveLength(3)
  })
  test('the collection itself selects every folder, and asks for nothing: what is under it was read with the page', async () => {
    const tree = await aTree('applications/checkout/prd')
    expect(tree.line('Every folder')?.getAttribute('aria-selected')).toBe('false')
    fireEvent.click(tree.line('Every folder') as HTMLElement)
    expect(tree.selectedBy).toEqual([''])
    // Found by hand on 2026-12-06: the tree asked for the folders under an empty path, and the API refused it.
    await Bun.sleep(50)
    expect(tree.asked).toEqual([])
    // Its mark closes nothing, and asks for nothing either.
    fireEvent.click(tree.line('Every folder')?.querySelector('.bp-tree-twist') as HTMLElement)
    expect(tree.asked).toEqual([])
  })
  test('a level that could not be read is said, with the request id, and Retry asks again', async () => {
    let asked = 0
    const tree = await aTree('', {
      under: (path) => {
        asked += 1
        if (asked === 1) throw aRefusal(500, 'Internal Server Error', { requestId: 'req-4' })
        return folders(path, [])
      },
    })
    fireEvent.click(tree.line('prd') as HTMLElement)
    await waitFor(() =>
      expect(tree.container.textContent).toContain('The folders under prd could not be read.'),
    )
    expect(tree.container.textContent).toContain('req-4')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(tree.container.textContent).toContain('No folder under prd.'))
    expect(asked).toBe(2)
  })
  test('two folders opened before either is answered both show what is under them', async () => {
    // Found in the first review of P4 (2026-12-06): one number served every read of the tree, so the answer to the
    // first folder asked was dropped when the second was asked, and that folder stood on "Loading…" until the page
    // was loaded again.
    const held: (() => void)[] = []
    const drawn = await drawIn(
      <FolderTree
        api={{
          listFolders: (query) =>
            new Promise<FolderList>((resolve) =>
              held.push(() => resolve(folders(query.path ?? '', [[`${query.path}/deep`, 2]]))),
            ),
        }}
        collection={COLLECTION}
        root={
          folders(COLLECTION, [
            ['applications/checkout/prd', 12],
            ['applications/checkout/adr', 3],
          ]).folders
        }
        selected=""
        onSelect={() => {}}
      />,
    )
    const twistOf = (name: string): HTMLElement => {
      const line = [...drawn.container.querySelectorAll<HTMLElement>('.bp-tree-line')].find(
        (one) => one.querySelector('.bp-tree-name')?.textContent === name,
      )
      if (line === undefined) throw new Error(`no line ${name}`)
      return line.querySelector<HTMLElement>('.bp-tree-twist') as HTMLElement
    }
    fireEvent.click(twistOf('prd'))
    fireEvent.click(twistOf('adr'))
    await waitFor(() => expect(held).toHaveLength(2))
    // The answers come in the order they were asked.
    for (const answer of held) answer()
    await waitFor(() =>
      expect(
        [...drawn.container.querySelectorAll('.bp-tree-name')].map((name) => name.textContent),
      ).toEqual(['Every folder', 'prd', 'deep', 'adr', 'deep']),
    )
    expect(drawn.container.querySelectorAll('.bp-tree-under')).toHaveLength(0)
  })
  test('the API no longer knows the credentials: the person is sent to the sign-in page', async () => {
    // Found in the first review of P4 (2026-12-06): the refusal was said under the folder, and the credentials kept.
    keepCredentials({ authorization: ALICE })
    const tree = await aTree('', { under: () => aRefusal(401, 'Unauthorized') })
    fireEvent.click(tree.line('prd') as HTMLElement)
    await waitFor(() => expect(tree.container.textContent).toContain('The sign-in page'))
    expect(readCredentials()).toBeUndefined()
  })
  test('the keys: the arrows walk among the lines, the right one opens a folder, the left one closes it or climbs', async () => {
    const tree = await aTree('', { under: (path) => folders(path, [[`${path}/arch`, 3]]) })
    const focused = () =>
      (document.activeElement as HTMLElement | null)?.querySelector?.('.bp-tree-name')
        ?.textContent ?? null
    const key = (name: string, k: string) =>
      fireEvent.keyDown(tree.line(name) as HTMLElement, { key: k })
    // The collection stands in the order of the tab.
    expect(tree.lines().map((item) => item.getAttribute('tabindex'))).toEqual(['0', '-1', '-1'])
    key('Every folder', 'ArrowDown')
    await waitFor(() => expect(focused()).toBe('prd'))
    key('prd', 'ArrowRight')
    await waitFor(() => expect(tree.line('arch')).toBeDefined())
    // An open folder is entered.
    key('prd', 'ArrowRight')
    await waitFor(() => expect(focused()).toBe('arch'))
    // A folder that holds nothing is neither opened nor closed.
    key('arch', 'ArrowLeft')
    await waitFor(() => expect(focused()).toBe('prd'))
    key('prd', 'ArrowLeft')
    expect(tree.line('prd')?.getAttribute('aria-expanded')).toBe('false')
    // The left arrow climbs out of a closed folder.
    key('prd', 'ArrowLeft')
    await waitFor(() => expect(focused()).toBe('Every folder'))
    key('Every folder', 'ArrowUp')
    // Nothing above the collection: the focus stays.
    expect(focused()).toBe('Every folder')
    key('Every folder', 'End')
    await waitFor(() => expect(focused()).toBe('empty'))
    key('empty', 'ArrowRight')
    key('empty', 'ArrowLeft')
    expect(tree.asked).toEqual(['applications/checkout/prd'])
    key('empty', 'Home')
    await waitFor(() => expect(focused()).toBe('Every folder'))
    key('Every folder', 'ArrowDown')
    await waitFor(() => expect(focused()).toBe('prd'))
    // Enter and the space select.
    key('prd', 'Enter')
    key('prd', ' ')
    expect(tree.selectedBy).toEqual(['applications/checkout/prd', 'applications/checkout/prd'])
    // Another key is left to the browser.
    const left = fireEvent.keyDown(tree.line('prd') as HTMLElement, { key: 'a' })
    expect(left).toBe(true)
  })
})

describe('the table of documents (ui.md, section 6.3)', () => {
  const COLLECTION = 'applications/checkout'
  const docs = [
    aListedDocument({ id: IDs.prd, title: 'Checkout v2 PRD', status: 'in-review' }),
    aListedDocument({
      id: IDs.adr,
      title: 'Use outbox for events',
      type: 'adr',
      status: 'approved',
      path: 'applications/checkout/adr/2026-11-12-use-outbox-for-events.md',
      stage: 'implemented',
    }),
    aListedDocument({
      id: IDs.deploy,
      title: 'Deploy checkout',
      type: 'runbook',
      status: 'deprecated',
      path: 'applications/checkout/runbooks/deploy-checkout.md',
      owners: ['ops'],
    }),
  ]
  async function aTable(
    options: {
      filters?: Partial<Parameters<typeof DocTable>[0]['filters']>
      first?: ReturnType<typeof aList>
      live?: number
      more?: (query: Record<string, unknown>) => ReturnType<typeof aList> | Error
      busy?: boolean
    } = {},
  ) {
    const asked: Record<string, unknown>[] = []
    const changes: Record<string, unknown>[] = []
    const filters = { ...NO_FILTERS, ...(options.filters ?? {}) }
    const drawn = await drawIn(
      <DocTable
        api={{
          listDocuments: async (query) => {
            asked.push(query)
            const answer = options.more?.(query)
            if (answer instanceof Error) throw answer
            return answer ?? aList([], {})
          },
        }}
        collection={COLLECTION}
        filters={filters}
        first={options.first ?? aList(docs, { count: 3 })}
        live={options.live ?? 3}
        busy={options.busy ?? false}
        onFilters={(patch) => changes.push(patch)}
      />,
      '/c/applications/checkout',
    )
    return { ...drawn, asked, changes, filters }
  }
  test('the rows: the title as the link to the document, its path under it, its type, status, stage, owners and when', async () => {
    const table = await aTable()
    const links = [...table.container.querySelectorAll('[data-document-id]')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
    ])
    expect(links).toEqual([
      ['Checkout v2 PRD', `/d/${IDs.prd}`],
      ['Use outbox for events', `/d/${IDs.adr}`],
      ['Deploy checkout', `/d/${IDs.deploy}`],
    ])
    const row = table.container.querySelector(`[data-document-id="${IDs.adr}"]`)?.closest('tr')
    expect(row?.querySelector('.bp-path')?.textContent).toBe(
      'applications/checkout/adr/2026-11-12-use-outbox-for-events.md',
    )
    expect([...(row?.querySelectorAll('td') ?? [])].map((td) => td.textContent)).toEqual([
      'Use outbox for eventsapplications/checkout/adr/2026-11-12-use-outbox-for-events.md',
      'adr',
      'approved',
      'implemented',
      'payments-platform',
      expect.stringMatching(/ago|^\d+ \w+ \d{4}$/),
      '',
    ])
    // A deprecated document has its title struck through.
    expect(
      table.container.querySelector(`[data-document-id="${IDs.deploy}"]`)?.closest('tr')?.className,
    ).toContain('bp-row-deprecated')
    expect(table.container.querySelector('.bp-owners')?.textContent).toBe('payments-platform')
  })
  test('the chip of the active documents is on by default; taken off, it is a button to put back', async () => {
    const table = await aTable()
    fireEvent.click(screen.getByRole('button', { name: 'Clear the Active documents filter' }))
    expect(table.changes).toEqual([{ active: false }])
    const off = await aTable({ filters: { active: false } })
    fireEvent.click(screen.getByRole('button', { name: 'Show the active documents alone' }))
    expect(off.changes).toEqual([{ active: true }])
  })
  test('the filters by type, by status and by stage, and their clearing', async () => {
    const table = await aTable()
    const types = await openMenu(screen.getByRole('button', { name: 'Type filter' }), 6)
    expect(types.map((item) => item.textContent)).toEqual([
      'prd',
      'architecture',
      'adr',
      'rfc',
      'runbook',
      'guide',
    ])
    fireEvent.click(itemNamed(types, 'adr'))
    // A value switched gives the filters whole; a clear gives the field alone.
    expect(table.changes).toMatchObject([{ type: ['adr'] }])
    // What is chosen is told in the name of the item: Mantine gives every item the role `menuitem`.
    const chosen = await aTable({ filters: { type: ['adr'] } })
    const chosenItems = await openMenu(screen.getByRole('button', { name: 'Type filter: adr' }), 6)
    expect(itemNamed(chosenItems, 'adr (chosen)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear the Type filter' }))
    expect(chosen.changes).toEqual([{ type: [] }])
    const stage = await aTable()
    fireEvent.click(
      itemNamed(
        await openMenu(screen.getByRole('button', { name: 'Stage filter' }), 5),
        'in-progress',
      ),
    )
    expect(stage.changes).toMatchObject([{ stage: ['in-progress'] }])
    const status = await aTable({ filters: { status: ['draft'] } })
    fireEvent.click(
      itemNamed(
        await openMenu(screen.getByRole('button', { name: 'Status filter: draft' }), 7),
        'draft (chosen)',
      ),
    )
    expect(status.changes).toMatchObject([{ status: [] }])
    fireEvent.click(screen.getByRole('button', { name: 'Clear the Status filter' }))
    expect(status.changes).toMatchObject([{ status: [] }, { status: [] }])
  })
  test('the order: a column sorts when its header is clicked, and the menu names the order', async () => {
    const table = await aTable()
    fireEvent.click(screen.getByRole('button', { name: 'Title' }))
    expect(table.changes).toMatchObject([{ sort: 'title:asc' }])
    // The order now is told in the name of the item.
    fireEvent.click(
      itemNamed(
        await openMenu(screen.getByRole('button', { name: 'Sort' }), 5),
        'Updated (the order now)',
      ),
    )
    expect(table.changes[1]).toMatchObject({ sort: 'updated:desc' })
    const sortedByTitle = await aTable({ filters: { sort: 'title:desc' } })
    const header = [...sortedByTitle.container.querySelectorAll('th')].find((th) =>
      th.textContent?.startsWith('Title'),
    )
    expect(header?.getAttribute('aria-sort')).toBe('descending')
    fireEvent.click(screen.getByRole('button', { name: 'Title' }))
    expect(sortedByTitle.changes).toMatchObject([{ sort: 'title:asc' }])
  })
  test('"Load more" asks for the page after the cursor, and the rows are added', async () => {
    const next = aList([aListedDocument({ id: IDs.flow, title: 'A fourth' })], { count: 4 })
    const table = await aTable({
      first: aList(docs, { count: 4, next: 'cursor-1' }),
      more: () => next,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() =>
      expect(table.container.querySelectorAll('[data-document-id]')).toHaveLength(4),
    )
    expect(table.asked).toEqual([
      {
        collection: COLLECTION,
        status: ['draft', 'in-review', 'approved'],
        limit: 25,
        cursor: 'cursor-1',
      },
    ])
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })
  test('a page that could not be read is said, and Retry asks again', async () => {
    let asked = 0
    const table = await aTable({
      first: aList(docs, { next: 'cursor-2' }),
      more: () => {
        asked += 1
        if (asked === 1) throw aRefusal(503, 'Service not ready', { requestId: 'req-5' })
        return aList([aListedDocument({ id: IDs.flow, title: 'A fourth' })])
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() =>
      expect(table.container.textContent).toContain(
        'The page after the one shown could not be read.',
      ),
    )
    expect(table.container.textContent).toContain('req-5')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(table.container.querySelectorAll('[data-document-id]')).toHaveLength(4),
    )
  })
  test('the API no longer knows the credentials: the person is sent to the sign-in page', async () => {
    // Found in the first review of P4 (2026-12-06): the 401 was shown as a refusal of the page after the one shown,
    // with a Retry, and the credentials were kept.
    keepCredentials({ authorization: ALICE })
    await aTable({
      first: aList(docs, { next: 'cursor-6' }),
      more: () => {
        throw aRefusal(401, 'Unauthorized')
      },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(screen.getByText('The sign-in page')).toBeTruthy())
    expect(readCredentials()).toBeUndefined()
  })
  test('"Load more" is not offered, and asks for nothing, while the page is read again for other filters', async () => {
    // Found in the first review of P4 (2026-12-06): asked then, it read the page after the cursor of the listing
    // shown, under the filters being chosen, which are not those of that listing.
    const table = await aTable({
      busy: true,
      first: aList(docs, { count: 6, next: 'cursor-busy' }),
      more: () => aList([aListedDocument({ id: IDs.flow, title: 'A fourth' })]),
    })
    const more = screen.getByRole('button', { name: 'Load more' }) as HTMLButtonElement
    expect(more.disabled).toBe(true)
    fireEvent.click(more)
    await Bun.sleep(50)
    expect(table.asked).toEqual([])
  })
  test('an empty collection, one whose documents are none of them active, and no match for the filters', async () => {
    const empty = await aTable({ first: aList([], { count: 0 }), live: 0 })
    expect(empty.container.textContent).toContain('No documents yet.')
    expect(empty.container.textContent).toContain(
      'The button to create one comes with the next screens.',
    )
    // Found by hand on 2026-12-06: an archived collection whose one document was deprecated said it had none,
    // while its own line counted the document. The chip of the active documents is what hides it.
    const quiet = await aTable({ first: aList([], { count: 0 }), live: 1 })
    expect(quiet.container.textContent).not.toContain('No documents yet.')
    expect(quiet.container.textContent).toContain('No active document.')
    expect(quiet.container.textContent).toContain(
      'None is in draft, in review or approved. The others are shown with All documents.',
    )
    fireEvent.click(screen.getByRole('button', { name: 'All documents' }))
    expect(quiet.changes).toEqual([{ active: false }])
    // With a folder chosen, the folder is what is empty, not the collection: the sentence of the filters stands.
    const folder = await aTable({
      first: aList([], { count: 0 }),
      live: 1,
      filters: { path: 'a/b' },
    })
    expect(folder.container.textContent).toContain('No document matches these filters.')
    const nothing = await aTable({ filters: { type: ['adr'] }, first: aList([], { count: 0 }) })
    expect(nothing.container.textContent).toContain('No document matches these filters.')
    expect(nothing.container.textContent).toContain('0 match')
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    // The folder and the order are kept.
    expect(nothing.changes).toEqual([{ ...resetOf({ ...NO_FILTERS, type: ['adr'] }) }])
  })
  test('Reset keeps the folder and the order', () => {
    expect(
      resetOf({
        ...NO_FILTERS,
        path: 'a/b',
        type: ['adr'],
        status: ['draft'],
        stage: ['deferred'],
        active: false,
        sort: 'title:asc',
      }),
    ).toEqual({ ...NO_FILTERS, path: 'a/b', sort: 'title:asc' })
  })
  test('the menu of a row opens the document', async () => {
    const table = await aTable()
    const items = await openMenu(
      screen.getByRole('button', { name: 'Actions for Use outbox for events' }),
      1,
    )
    expect(items.map((item) => item.textContent)).toEqual(['Open'])
    fireEvent.click(itemNamed(items, 'Open'))
    await waitFor(() => expect(table.at()).toBe(`/d/${IDs.adr}`))
  })
  test('keeps a badge of the table whole, and a word of a cell of an article whole, by the style sheet', async () => {
    // The DOM of the tests lays nothing out, so what is held is the rule. Measured in Chrome 158 in the first review
    // of P4 (2026-12-06): a badge of the table was cut (`IMPLEME…`) below 1536 px, for a badge is an inline grid with
    // its overflow hidden, which the table counts as nothing wide; and the `overflow-wrap: anywhere` of the article
    // reached its tables, where `Offsets` was drawn `Offset` and `s`.
    const sheet = await Bun.file(new URL('../src/styles/global.css', import.meta.url)).text()
    expect(sheet).toMatch(
      /\.bp-doc-table \.bp-status,\s*\.bp-doc-table \.bp-stage \{\s*min-width: max-content;/,
    )
    expect(sheet).toMatch(/\.bp-table table \{\s*overflow-wrap: break-word;/)
    // The rest of the article wraps anywhere still.
    expect(sheet).toMatch(/\.bp-article \{[^}]*overflow-wrap: anywhere;/)
  })
  test('while the route reads the page again, the table is marked busy', async () => {
    const table = await aTable({ busy: true })
    expect(table.container.querySelector('.bp-table-wrap')?.getAttribute('aria-busy')).toBe('true')
    expect(table.container.querySelector('.bp-table-wrap')?.className).toContain('is-busy')
  })
})

describe('the side navigation (ui.md, section 5)', () => {
  const collections = [
    aCollection({ slug: 'ledger', name: 'Ledger' }),
    aCollection({ name: 'Checkout' }),
    aCollection({ kind: 'initiative', slug: 'psd2', name: 'PSD2' }),
    aCollection({ kind: 'infrastructure', slug: 'kafka', name: 'Kafka', status: 'archived' }),
  ]
  async function theNavigation(
    open = NO_GROUPS_OPEN,
    given: typeof collections | 'not read' = collections,
  ) {
    const toggledBy: string[] = []
    const drawn = await drawIn(
      <Navigation
        collections={given === 'not read' ? undefined : given}
        open={open}
        onToggle={(kind) => toggledBy.push(kind)}
        onFollow={() => {}}
      />,
    )
    return { ...drawn, toggledBy }
  }
  test('Home, and the three kinds closed, with how many collections each holds', async () => {
    const nav = await theNavigation()
    expect(nav.container.querySelector('a[href="/"]')?.textContent).toBe('Home')
    expect(
      [...nav.container.querySelectorAll('[aria-expanded]')].map((button) => [
        button.textContent,
        button.getAttribute('aria-expanded'),
      ]),
    ).toEqual([
      ['Initiatives1', 'false'],
      ['Applications2', 'false'],
      ['Infrastructure1', 'false'],
    ])
  })
  test('a kind opens to its collections by name, an archived one greyed out', async () => {
    const nav = await theNavigation({ initiative: false, application: true, infrastructure: true })
    const links = [...nav.container.querySelectorAll('.bp-nav-collection')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
      link.hasAttribute('data-archived'),
    ])
    expect(links).toEqual([
      ['Checkout', '/c/applications/checkout', false],
      ['Ledger', '/c/applications/ledger', false],
      ['Kafka', '/c/infrastructure/kafka', true],
    ])
    // A closed kind shows none.
    expect(nav.container.querySelector('a[href="/c/initiatives/psd2"]')).toBeNull()
    fireEvent.click(nav.container.querySelector('[aria-expanded="false"]') as HTMLElement)
    expect(nav.toggledBy).toEqual(['initiative'])
  })
  test('a kind with no collection, and one whose collections are not read yet', async () => {
    const empty = await theNavigation(
      { initiative: true, application: false, infrastructure: false },
      [],
    )
    expect(empty.container.textContent).toContain('No collection yet')
    const loading = await theNavigation(
      { initiative: true, application: false, infrastructure: false },
      'not read',
    )
    expect(loading.container.textContent).toContain('Loading…')
    expect(loading.container.querySelector('.bp-nav-count')).toBeNull()
  })
  test('a link of the navigation was followed', async () => {
    let followed = 0
    const drawn = await drawIn(
      <Navigation
        collections={collections}
        open={{ initiative: false, application: true, infrastructure: false }}
        onToggle={() => {}}
        onFollow={() => {
          followed += 1
        }}
      />,
    )
    fireEvent.click(
      drawn.container.querySelector('a[href="/c/applications/checkout"]') as HTMLElement,
    )
    fireEvent.click(drawn.container.querySelector('a[href="/"]') as HTMLElement)
    expect(followed).toBe(2)
  })
})

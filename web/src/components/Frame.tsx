import { Anchor, AppShell, Avatar, Burger, Group, Menu, Text, UnstyledButton } from '@mantine/core'
import { IconBook2, IconLayoutSidebarLeftCollapse, IconLogout } from '@tabler/icons-react'
import { Link, useRouter } from '@tanstack/react-router'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import type { ApiClient, Collection, Principal } from '../api/client'
import { clearCredentials } from '../credentials'
import { KEPT, keep, kept } from '../keep'
import { USER_MANUAL } from '../links'
import { SIGN_IN } from '../sign-in'
import { Logo } from './Logo'
import { Navigation, NO_GROUPS_OPEN, type OpenGroups } from './Navigation'

/**
 * Signing out: clears the credentials, and opens the sign-in page (ui.md, section 7.7).
 * Not exported: a file that exports a hook beside its component cannot be
 * hot-swapped by Fast Refresh, and an edit to it loads the routes again.
 */
function useSignOut(): () => void {
  const router = useRouter()
  return useCallback(() => {
    clearCredentials()
    void router.navigate({ to: SIGN_IN, search: { redirect: '/' }, replace: true })
  }, [router])
}

/** The state of the side navigation, kept in the browser (ui.md, section 5): whether it is collapsed, and which groups are open. */
interface NavigationState {
  readonly collapsed: boolean
  readonly open: OpenGroups
}

const START: NavigationState = { collapsed: false, open: NO_GROUPS_OPEN }

/** Whether what was kept is a boolean. */
const flag = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined

/** What the browser kept of the navigation, over what it starts with. What it kept in another shape is kept no longer. */
function stateAtStart(): NavigationState {
  const value: unknown = kept(KEPT.navigation, START)
  if (typeof value !== 'object' || value === null) return START
  const { collapsed, open } = value as Record<string, unknown>
  const groups = typeof open === 'object' && open !== null ? (open as Record<string, unknown>) : {}
  return {
    collapsed: flag(collapsed) ?? START.collapsed,
    open: {
      initiative: flag(groups.initiative) ?? NO_GROUPS_OPEN.initiative,
      application: flag(groups.application) ?? NO_GROUPS_OPEN.application,
      infrastructure: flag(groups.infrastructure) ?? NO_GROUPS_OPEN.infrastructure,
    },
  }
}

/**
 * Every collection of the instance, for the navigation. Read as the frame is
 * drawn. When the API does not answer them, the navigation shows its three
 * groups alone, and each still leads to the collections of its kind.
 */
function useCollections(api: Pick<ApiClient, 'collections'>) {
  const [collections, setCollections] = useState<readonly Collection[] | undefined>(undefined)
  useEffect(() => {
    let live = true
    api.collections().then(
      (all) => {
        if (live) setCollections(all)
      },
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [api])
  return collections
}

export interface FrameProps {
  /** Who is signed in, as the API says of them. */
  readonly principal: Principal
  /** The client of the API, for the collections of the navigation. */
  readonly api: Pick<ApiClient, 'collections'>
  readonly children: ReactNode
}

/**
 * The application frame (ui.md, section 5): the top bar over the page, and
 * the side navigation beside it. In the top bar, the product name, which is a
 * link to Home; the signed-in person, with the action of signing out; and the
 * user manual, one click from every screen (FR-G4). In the side navigation,
 * Home and Browse. The search field, the New menu, Views and Recent come with
 * the screens that use them.
 */
export function Frame({ principal, api, children }: FrameProps) {
  const signOut = useSignOut()
  const collections = useCollections(api)
  const [state, setState] = useState(stateAtStart)
  const [mobileOpened, setMobileOpened] = useState(false)
  // The state is written to the browser as it changes, that the next visit finds it.
  const set = (patch: Partial<NavigationState>): void => {
    const next = { ...state, ...patch }
    keep(KEPT.navigation, next)
    setState(next)
  }
  return (
    <AppShell
      header={{ height: 56 }}
      navbar={{
        width: 240,
        breakpoint: 'md',
        collapsed: { mobile: !mobileOpened, desktop: state.collapsed },
      }}
      padding="md"
    >
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group gap="xs" wrap="nowrap">
            <Burger
              opened={mobileOpened}
              onClick={() => setMobileOpened((opened) => !opened)}
              hiddenFrom="md"
              size="sm"
              aria-label={mobileOpened ? 'Close the navigation' : 'Open the navigation'}
            />
            <Burger
              opened={!state.collapsed}
              onClick={() => set({ collapsed: !state.collapsed })}
              visibleFrom="md"
              size="sm"
              aria-label={state.collapsed ? 'Show the navigation' : 'Hide the navigation'}
            />
            {/* A pass of the pointer over the name of the product is not to load Home and ask the API three times. */}
            <Link to="/" className="bp-brand" preload={false}>
              <Logo size={24} />
              <Text fw={650} inherit span>
                Blueprint
              </Text>
            </Link>
          </Group>
          <Group gap="md" wrap="nowrap">
            {/* The manual is read on GitHub: a page outside, which opens in a tab of its own (ui.md, section 7.8). Its
                words are hidden on a screen narrower than `xs`, and its name stays: on a phone the top bar broke them
                onto two lines beside the name of the product (found by hand on 2026-12-06, at 390 px). */}
            <Anchor
              href={USER_MANUAL}
              target="_blank"
              rel="noopener noreferrer"
              className="bp-link bp-manual"
              aria-label="User manual"
            >
              <Group gap={6} wrap="nowrap">
                <IconBook2 size={16} stroke={1.8} aria-hidden="true" />
                <Text size="sm" fw={500} visibleFrom="xs" inherit span>
                  User manual
                </Text>
              </Group>
            </Anchor>
            <Menu position="bottom-end">
              <Menu.Target>
                <UnstyledButton aria-label={`Account of ${principal.name}`} className="bp-account">
                  <Group gap="xs" wrap="nowrap">
                    <Avatar name={principal.name} color="initials" size="sm" />
                    {/* The name is hidden on a narrow screen: the button keeps it, and the menu says who signs out. */}
                    <Text size="sm" fw={500} visibleFrom="xs" inherit span>
                      {principal.name}
                    </Text>
                  </Group>
                </UnstyledButton>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item leftSection={<IconLogout size={16} stroke={1.8} />} onClick={signOut}>
                  Sign out
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs" aria-label="Navigation">
        <AppShell.Section grow>
          <Navigation
            collections={collections}
            open={state.open}
            onToggle={(kind) => set({ open: { ...state.open, [kind]: !state.open[kind] } })}
            onFollow={() => setMobileOpened(false)}
          />
        </AppShell.Section>
        <AppShell.Section>
          <UnstyledButton
            className="bp-nav-link"
            w="100%"
            visibleFrom="md"
            onClick={() => set({ collapsed: true })}
          >
            <IconLayoutSidebarLeftCollapse size={16} stroke={1.8} aria-hidden="true" />
            Hide the navigation
          </UnstyledButton>
        </AppShell.Section>
      </AppShell.Navbar>
      <AppShell.Main>{children}</AppShell.Main>
    </AppShell>
  )
}

import { Anchor, AppShell, Avatar, Group, Menu, Text, UnstyledButton } from '@mantine/core'
import { IconBook2, IconLogout } from '@tabler/icons-react'
import { Link, useRouter } from '@tanstack/react-router'
import { type ReactNode, useCallback } from 'react'
import type { Principal } from '../api/client'
import { clearCredentials } from '../credentials'
import { USER_MANUAL } from '../links'
import { SIGN_IN } from '../sign-in'
import { Logo } from './Logo'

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

export interface FrameProps {
  /** Who is signed in, as the API says of them. */
  readonly principal: Principal
  readonly children: ReactNode
}

/**
 * The application frame (ui.md, section 5): the top bar over the page. In the
 * top bar, the product name, which is a link to Home; the signed-in person,
 * with the action of signing out; and the user manual, one click from every
 * screen (FR-G4). The search field, the New menu and the side navigation come
 * with the screens that use them.
 */
export function Frame({ principal, children }: FrameProps) {
  const signOut = useSignOut()
  return (
    <AppShell header={{ height: 56 }} padding="md">
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between" wrap="nowrap">
          <Group gap="xs" wrap="nowrap">
            <Link to="/" className="bp-brand">
              <Logo size={24} />
              <Text fw={650} inherit span>
                Blueprint
              </Text>
            </Link>
          </Group>
          <Group gap="md" wrap="nowrap">
            {/* The manual is read on GitHub: a page outside, which opens in a tab of its own (ui.md, section 7.8). */}
            <Anchor
              href={USER_MANUAL}
              target="_blank"
              rel="noopener noreferrer"
              className="bp-link"
              fw={500}
            >
              <Group gap={6} wrap="nowrap">
                <IconBook2 size={16} stroke={1.8} />
                User manual
              </Group>
            </Anchor>
            <Menu position="bottom-end">
              <Menu.Target>
                <UnstyledButton aria-label={`Account of ${principal.name}`} className="bp-account">
                  <Group gap="xs" wrap="nowrap">
                    <Avatar name={principal.name} color="initials" size="sm" />
                    <Text size="sm" fw={500} inherit span>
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
      <AppShell.Main>{children}</AppShell.Main>
    </AppShell>
  )
}

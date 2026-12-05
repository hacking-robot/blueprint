/**
 * Addresses outside the portal that its pages link to.
 *
 * The repository of Blueprint is `github.com/hacking-robot/blueprint`. The user
 * manual is read on GitHub for R1 (prd.md, FR-G4; plan.md, decision 11): the
 * repository is private and its readers are a small, trusted list.
 */

const REPOSITORY = 'https://github.com/hacking-robot/blueprint'
const MANUAL = `${REPOSITORY}/blob/main/docs/manual`

/** The user manual. The frame links to it, so it is one click from every screen (ui.md, section 5). */
export const USER_MANUAL = `${MANUAL}/index.md`

/** The page of the manual on signing in and out. */
export const SIGNING_IN = `${MANUAL}/signing-in.md`

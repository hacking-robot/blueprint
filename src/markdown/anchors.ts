/**
 * The anchor GitHub gives a heading, which a fragment of a link names
 * (prd.md, FR-K4). The rule is written in the package the service and the
 * portal share (`@blueprint/schemas/anchors`), since P4: the portal names the
 * headings it draws by it, as the outline the service indexes does.
 */

export { anchorOf, headingSlugger } from '@blueprint/schemas/anchors'

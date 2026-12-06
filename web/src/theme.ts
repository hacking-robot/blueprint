import { createTheme, type MantineColorsTuple, type MantineThemeOverride } from '@mantine/core'

/**
 * The blue of a blueprint: the paper is a deep cyan-blue and the lines are
 * white. Ten shades, light to dark, as a color of Mantine.
 */
const blueprint: MantineColorsTuple = [
  '#e8f1fd',
  '#d0e2f9',
  '#a1c4f1',
  '#6ba3e8',
  '#4187de',
  '#2b6dd2',
  '#2359b5',
  '#1f4a92',
  '#1c3f75',
  '#19345c',
]

/**
 * The theme of the portal. The tokens of ui.md, section 9, as the Blueprint
 * website sets them, so that the two look alike: the system font, which loads
 * nothing and so asks nothing of the content security policy; a neutral
 * palette, where colour carries meaning in the badges and the alerts alone;
 * and the scheme of the system, with a switch of its own to come.
 */
export const theme: MantineThemeOverride = createTheme({
  primaryColor: 'blueprint',
  // A blue that holds on white in the light, and one that holds on the dark.
  primaryShade: { light: 6, dark: 3 },
  colors: { blueprint },
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif',
  fontFamilyMonospace:
    'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  headings: {
    fontWeight: '650',
    textWrap: 'balance',
  },
  defaultRadius: 'md',
  // Where the three regions of the frame stand, and where the right rail of a document shows (ui.md, section 10):
  // wide is 1280 px and more. Mantine puts `lg` at 1200 px; the portal puts it where the specification does.
  breakpoints: {
    lg: '80em',
  },
  autoContrast: true,
  fontSmoothing: true,
})

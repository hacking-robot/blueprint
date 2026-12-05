/**
 * The mark of Blueprint: a sheet of blueprint paper, with its grid, and a
 * document drawn on it. The paper takes the color of what surrounds it.
 * It is drawn here and not loaded from a file, so that the policy of the
 * pages allows nothing more for it.
 */
export function Logo({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      role="img"
      aria-label="Blueprint"
      className="bp-logo"
    >
      <rect width="32" height="32" rx="8" fill="currentColor" />
      <path
        d="M8 3v26M16 3v26M24 3v26M3 8h26M3 16h26M3 24h26"
        stroke="#fff"
        strokeOpacity=".24"
        strokeWidth=".8"
      />
      <path
        d="M10 8.5h7.5l4.5 4.5V23.5h-12z"
        stroke="#fff"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <path
        d="M17.5 8.5v4.5h4.5M13.5 16.5h5M13.5 20h5"
        stroke="#fff"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

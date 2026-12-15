/** The app mark (same drawing as the PWA icon). */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 512 512" className={className} aria-hidden>
      <rect width="512" height="512" rx="112" fill="var(--rm-accent)" />
      <path d="M256 84c-70 94-124 160-124 226a124 124 0 0 0 248 0c0-66-54-132-124-226z" fill="var(--rm-canvas)" />
      <path
        d="M190 336l50-50 34 32 56-64"
        fill="none"
        stroke="var(--rm-accent)"
        strokeWidth="28"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

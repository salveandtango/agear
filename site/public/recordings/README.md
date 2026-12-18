# Demo recordings (pending)

Drop the recorded assets here. Filenames are fixed; `src/components/Demo.astro`
detects them at build time and switches from the placeholder to the player
automatically (no component changes needed).

For each slug (`demo-01-init`, `demo-02-sync-tui`, `demo-03-secret-guard`):

| Asset | Path | Notes |
| --- | --- | --- |
| Terminal recording | `<slug>.cast` | asciicast v2/v3, canvas locked to 86 cols × 24 rows |
| Desktop poster (light) | `<slug>.poster-light.png` | Shown under `prefers-reduced-motion: reduce` |
| Desktop poster (dark) | `<slug>.poster-dark.png` | Same as above for dark theme |
| Mobile keyframe 1 | `<slug>.mobile-1.png` | @2x PNG, cropped (not a scaled recording) |
| Mobile keyframe 2 | `<slug>.mobile-2.png` | @2x PNG |
| Mobile keyframe 3 | `<slug>.mobile-3.png` | Optional third @2x PNG |

At least one mobile keyframe enables the mobile stacked view (`<720px`);
without any, mobile keeps the fixed 16:10 placeholder terminal frame.

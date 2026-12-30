# Release Notes Guide

Drafts are created automatically by `.github/workflows/release.yml` when a `v*` tag is pushed to `main`. Edit the GitHub release draft and its `release-notes.json` asset before publishing.

## Structure

- `## Downloads`: keep the workflow-generated links and Linux note as-is.
- `## What's New`: English only. Localized notes go in `release-notes.json`.
- `**Full Changelog**: <compare url>`: remove the auto-generated `What's Changed` section.

## Selecting and Ordering

- Drop internal work (CI, `release-notes.json`, version bumps) and minor UI tweaks (icons, small notes).
- Merge related commits for the same user feature into one bullet (e.g., `solid.color()` + `surface.color()` -> `color()`).
- Split unrelated features bundled in one commit into separate bullets (e.g., CATIA view controls / Settings dialog).
- Order by impact: major features -> API/CLI changes -> UI/usability -> bug fixes.

## Writing

- Write from the user's perspective using past tense or "you can" (`Added ...`, `Fixed ...`, `You can now ...`), not commit imperatives (`Add ...`).
- Drop implementation details and keep the user-facing outcome.
- Always include when relevant:
  - Where to find or change it (e.g., `Settings > General`).
  - Replaced or changed behavior (e.g., ``This replaces `--clearance`.``).
  - Related issue number at the end of the bullet (`(#6)`).

## Localization

- After finalizing English `What's New`, update `release-notes.json` (e.g., `"ko"`) to match the exact bullets, order, details, and issue numbers.
- Keep code identifiers verbatim (`` `color()` ``, `` `query --measure` ``, `` `CmdOrCtrl+,` ``).

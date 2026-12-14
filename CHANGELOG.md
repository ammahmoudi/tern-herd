# Changelog

What changed in each release of the Herd console, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/). User-visible changes go under **Unreleased**
in the same commit; see [AGENTS.md](AGENTS.md#releases).

## [Unreleased]

### Added

- **Live OMP** opens OMP's native interactive Collab guest for an explicitly
  shared hc agent. Supports streaming, host-enforced view/control access, and
  reconnecting to the current room without starting another model runner.
- Linux saved-transcript discovery can identify a single session journal held
  open by the selected foreground OMP process even without an hc session label.

- Native OMP transcript view for hc-owned agents, with Markdown messages, thinking
  and tool details, active-branch selection, refresh/pause, and exact session-ID
  matching. It is read-only and follows saved messages, not in-progress tokens.
- Choose OMP file action for profiles and custom session directories. Known hc
  session IDs are still verified; no newest-file guessing or second agent process.

## [0.3.0] - 2026-11-05

### Added

- Run picker in the console and palette switches between All terminals and remembered run scopes without reopening the console.
- Next/previous needs-you commands and global shortcuts focus the console and cycle blocked or errored terminals without attaching.
- Activity inbox shows observed terminal updates with unread badges and Mark read/Clear controls, including finishes while finished rows are hidden.
- Static Luau type-check in CI and locally with `test/typecheck.sh` checks every plugin module.
- Watch reuses its read-only viewer; Float Watch (`p`), Dock Watch (`d`) and Park Watch (`z`) arrange it without stopping the terminal. Writable Attach stays separate.
- Report, Review and Brief buttons on the selected card open those files from the terminal’s worktree in Tern; the paths are configurable (palette: Configure Herd artifacts). Local terminals only; needs GNU find.

### Changed

- Minimum Tern version is now 0.9.12, whose native host identity and viewer
  layout APIs are verified for viewer reuse and float/dock/park.
- Selected-card artifact links now appear only for existing local files, and
  viewer controls reflect whether Watch is tiled, floating or parked. Inapplicable
  layout keys explain why in the dock; writable Attach panes remain separate.
- Unknown models show `—`; status ages explicitly distinguish hc timestamps,
  changes seen by Herd and unknown ages.
- Viewer controls and notices stay with their owning window replica instead of
  being overwritten by unrelated clients; ownership recovers after reload or a lost reporter.

## [0.2.2] - 2026-11-05

### Fixed

- Watching a terminal by double-click or keyboard no longer also opens a system browser
  or duplicates the action when another Tern client is attached.
- Console action discovery backs off to twice per second while the console is unfocused,
  without delaying actions when focus returns or a background consumer has a pending request.

## [0.2.1] - 2026-11-05

First public release.

### Added

- A Tern block showing herdr-core terminals and coding agents as a parent–child tree, with
  status, turn counters, worktrees and machine warnings.
- All, Needs you, Working and Done filters; subtree focus and a switch to show finished terminals.
- A selected-terminal card with model, status age, parent, worktree and exit details, plus
  an on-demand card for the last 40 lines of output.
- Read-only watch and writable attach splits, confirmed send and interrupt actions, and a
  shortcut to open a local worktree in Tern's git block.
- Transition toasts, a mute switch and a status-line summary of working, blocked and errored agents.
- Responsive layouts for wide and narrow panes, keyboard navigation and saved view settings.
- Stale-data handling that keeps the last good terminal list visible when `hc` fails.
- An isolated headless screenshot harness with a fake `hc` and fictional fixtures for normal,
  empty, error, deep-tree, transition, degraded and remote-machine states.

[Unreleased]: https://github.com/DarkoKuzmanovic/tern-herd/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/DarkoKuzmanovic/tern-herd/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/DarkoKuzmanovic/tern-herd/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/DarkoKuzmanovic/tern-herd/releases/tag/v0.2.1

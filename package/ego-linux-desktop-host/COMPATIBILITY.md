# Linux reference host compatibility notes

This package is an independent, opt-in Linux reference host for the MIT-licensed
`ego-browser` SDK `v2.3.0`. It is not an official CitroLabs Linux release.

- Automation runs through `ego-browser nodejs` (or `ego-browser nodejs -e ...`)
  and follows the upstream SDK usage guide printed by `ego-browser skill`.
- Each TaskSpace uses its own persistent Electron session partition. Unlike the
  official macOS/Windows desktop app, this reference host does not import a
  personal Chrome profile or inherit external logins.
- Snapshots implement protocol `snapshotVersion: 2` over standard Chromium
  `Accessibility` and `DOMSnapshot` APIs with compact tree folding,
  `interactiveOnly`, `includeStableLocator`, `includeViewportHint`, `frameId`
  subtree scoping, `rowContext` verification, and real OOPIF/iframe ref
  provenance. Unavailable embedded frames are reported explicitly.
- Browser-wide raw CDP operations and foreign TaskSpace targets are refused.
  Page-authored JavaScript dialogs (`alert`, `confirm`, `prompt`, `beforeunload`)
  stay under Agent control across CLI invocations and replay on `Page.enable`.
- Site permission prompts map to upstream `EGO_TASK_SPACE_USER_IN_CONTROL`
  reason keys (`notifications`, `location`, `camera`, `microphone`, `clipboard`,
  `local_network_access`, `storage_access`, `window_management`, `local_fonts`,
  `protocol_handler`, etc.) and pause automation until handled.
- `animationHighlightMouseToPosition(x, y)` renders a non-intrusive Shadow DOM
  cursor ripple and action label directly in the target page without polluting
  DOM layout or accessibility snapshots.
- Linux clipboard transactions preserve text and HTML, serialize across clients,
  and avoid restoring over a clipboard change made by the user.
- Certificate errors, CAPTCHA, authentication, and permission prompts require
  normal user handling. Do not bypass them.

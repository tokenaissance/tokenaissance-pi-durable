# Diagram version record

Dark-mode exports of the OAuth/lore design diagrams. The PNGs are the version
record; the current design scenes stay in Excalidraw, while the B2 historical
scenes were removed from Excalidraw after these exports.

| File                                                                               | Scene                                                                 | Status                                | Exported   |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------- | ---------- |
| [oauth-vcs-auth-dark.png](oauth-vcs-auth-dark.png)                                 | [`3XFtTJmQeuH`](https://app.excalidraw.com/s/9Zq6XgRe98z/3XFtTJmQeuH) | Current: OAuth grants, one VCS        | 2026-10-28 |
| [oauth-mcp-planes-dark.png](oauth-mcp-planes-dark.png)                             | [`2HKKSdtltm`](https://app.excalidraw.com/s/9Zq6XgRe98z/2HKKSdtltm)   | Current: user OAuth / unchanged admin | 2026-10-28 |
| [oauth-jwt-claims-dark.png](oauth-jwt-claims-dark.png)                             | [`AvCuGxXPn1P`](https://app.excalidraw.com/s/9Zq6XgRe98z/AvCuGxXPn1P) | Current: user token + lore JWT claims | 2026-10-28 |
| [oauth-vcs-auth-b2-historical-dark.png](oauth-vcs-auth-b2-historical-dark.png)     | B2 `2sMwQXGtFAp` (deleted)                                            | Historical: agent key → JWT           | 2026-10-28 |
| [oauth-jwt-claims-b2-historical-dark.png](oauth-jwt-claims-b2-historical-dark.png) | B2 `3VTjEjDrOrX` (deleted)                                            | Historical: B2 claims                 | 2026-10-28 |

Current diagrams reflect the OAuth work on `dev`; see `git log` for the exact code commit. The public data plane is
still in-cluster only: `vcs.tokenaissance.com:41337` is Cloudflare-proxied and
not routed; use a 443 gRPC ingress or Spectrum/DNS-only for 41337.

The exports are dark-mode renders of the Excalidraw scenes. B2 scenes are kept
only as these PNGs, not as live Excalidraw scenes.

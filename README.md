# ncbudd/aurral

A thin fork of [Aurral](https://github.com/lklynet/aurral): each upstream release plus a small set of changes.
Use the official image unless you need one of these.

- Branch `stack`: an upstream release plus our commits, nothing else.
- Image: `ghcr.io/ncbudd/aurral:<upstream tag>` (and `:stack` for the newest build), built by
  `.github/workflows/build.yml` on this branch whenever upstream publishes a release. A build runs the type
  check, unit and integration tests and a health check of the image before anything is pushed.
- When upstream merges one of the changes, its commit drops out of `stack`.

Current changes (see `git log stack ^upstream/main`):

Open upstream pull requests:

- fix(workers): keep a busy database or a dying worker's IPC errors from stopping workers and the app (lklynet/aurral#2513)
- perf(subsonic): keep a built getPlaylist response for 15 minutes unless the viewer's own data changes (lklynet/aurral#2514)
- fix(downloads): keep two extra download slots for flow mixes when the normal slots are full (lklynet/aurral#2515)
- feat(downloads): let album downloads rotate their first source by weight (lklynet/aurral#2516)

Fork-only:

- Library mix routes for an external mix engine (`/api/library/vibe`, `/api/library/mix/*`). Set `VIBE_URL`
  to the engine's `/vibe` URL; without it these routes answer 503.
- Request priority, per-song attempt cap, automatic review of held downloads (`playlistWorker.reviewMode`,
  default `auto`; `manual` restores upstream review), per-source job caps, an NZB grab guard (one indexer
  fetch per NZB within 6 hours, no re-grab of a release that failed this week), no music-video releases,
  album import dedupe, artwork and radio fixes, and play-to-download in search.

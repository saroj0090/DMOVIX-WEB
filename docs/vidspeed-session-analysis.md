# VidSpeed recording analysis

Recording: `20261129_153710_192688` (`https://vidspeed.sbs`, Brave). The recorder captured 117 network requests, 135 completed exchanges, 2 user actions, and 5 incomplete requests at stop. The exact timestamp-sorted request sequence, raw per-request headers, and transaction dependencies are in [timeline.json](../automatiq_sessions/recording_20261129_153710_192688/workspace/session_dump/timeline.json) and the linked `requests/` transactions.

The captured actions were Play and Pause on the embedded movie player. The requested content was a movie identified by TMDB ID `533535`.

## Playback request dependency chain

```text
GET https://vidspeed.sbs/embed/movie/{tmdbId}/
  └─ follows redirect to https://ww1.vidspeed.sbs/embed/movie/{tmdbId}/
       ├─ HTML supplies FSTREAM.restUrl + nonce
       ├─ HTML supplies FSTREAM_PLAYER_SETTINGS.streamTok + tokIssued + urlKey
       ├─ if token age exceeds 20 minutes:
       │    GET /wp-json/fstream/v1/tok-refresh?tok={streamTok}
       │    response supplies fresh tok + urlKey + nonce + issued
       └─ after Play:
            GET /wp-json/fstream/v1/cxd?tok={tok}&src=stream
            response supplies the primary HLS URL and subtitle metadata
                 └─ GET master.m3u8
                      ├─ GET v1080/index.m3u8 (also offers v720 and v480)
                      ├─ GET aeng/index.m3u8
                      ├─ GET seng/index.m3u8
                      ├─ GET enc.key (HLS AES-128 key)
                      └─ GET audio/video .ts segments and subtitle .vtt segments
```

The player also requested `/wp-json/fstream/v1/stream?tok=...` for alternate sources and subtitles. The response has `hls_url`, `mirrors`, `labels`, and `subtitles`. Its `enc:` URLs are URL-safe Base64 payloads XORed with the page's hex `urlKey`; `VidSpeedExtractor` decodes that response if the direct stream endpoint has no playable URL.

Parallel/secondary resolver traffic observed after Play:

- `GET /wp-json/fstream/v1/cxd?tok=...` returned a CNO resolver URL; its request returned 404 (`Not on this server`).
- `GET /wp-json/fstream/v1/cx?tok=...` returned a KAEmbed URL; the embed page loaded.
- `GET /wp-json/fstream/v1/cxd?tok=...&subs=1` requested subtitle metadata.
- `POST https://yapgrid.com/player/api/extract` was called for `castle` and `embedwave` sources with `strictSource: true`, `waitMs: 5000`, and `nativeHls: false`.
- `GET https://yapgrid.com/player/api/castle?...` returned 404.

The runtime implementation uses the direct `/cxd?...&src=stream` result first, then the tokenized `/stream` response as a fallback. It does not need the advertising, analytics, TMDB catalog, or secondary resolver requests to resolve that recorded primary source.

## Cookies and headers

There was no Authorization header and no login/session cookie. Requests carried Google Analytics cookies (`_ga`, `_ga_74RVPPE7BR`, and `_ga_LDDVXBKXW5`). Cloudflare later issued a `cf_clearance` cookie after its JavaScript Detection one-shot POST; the cookie was then sent to the VidSpeed REST routes. Cookie values are deliberately not copied into this report or source files.

Relevant request headers were `User-Agent`, `Referer`, `Accept`, and `X-WP-Nonce` on the VidSpeed REST requests. The captured browser also sent `sec-ch-ua`, `sec-ch-ua-mobile`, and `sec-ch-ua-platform`. The nonce and stream token are short-lived values read from the current embed page and refreshed through `tok-refresh`; they are not constants.

## Captured media

The primary source was HLS, not MP4. The session's master playlist URL was `https://cookiebakers23blog.xyz/play/{playback-id}/master.m3u8`; its captured variants were `v1080/index.m3u8`, `v720/index.m3u8`, and `v480/index.m3u8`. The master playlist declared English audio (`aeng/index.m3u8`) and English subtitles (`seng/index.m3u8`). The 1080p media playlist used HLS AES-128 with a relative `enc.key` URI and MPEG-TS segments. No MP4 URL appeared in the captured playback requests.

The playback ID is session-specific and must be obtained from the current `cxd` API response. It is not stored in the provider or extractor implementation.

## Browserless runtime constraint

The capture shows Cloudflare JavaScript Detection generating `cf_clearance` through a challenge script and one-shot POST. The TypeScript extractor does not hardcode or forge that cookie. It uses ordinary `fetch`, refreshes VidSpeed's own token and nonce, and reports a Cloudflare clearance failure if the host requires the challenge. A browserless runtime cannot guarantee playback while that challenge is enforced; a VidSpeed-supported API or server-side access that does not require clearance is needed for reliable operation.

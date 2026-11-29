# AutomatiQ session dump

Compiled output of one recorded browser session. Everything here is plain
files. This README is the entry point: it documents every artifact and its
schema so you can analyze the dump without guessing - start here, then
follow the pointers.

## Sensitive data

This is a full-fidelity recording: request/response bodies, cookies,
authorization headers, and anything typed during the session (including
passwords) are stored verbatim - nothing is redacted. Treat the whole
folder as a secret: do not commit, share, or paste it anywhere, and
delete it when you are done.

## How to analyze this dump

1. Read `SUMMARY.json` first - `session_flow` is the chronological
   narrative of what the user did - then `timeline.json` end-to-end.
2. Correlate: match `user_action` events to the `network_request` /
   `websocket_*` events they triggered, via timestamps.
3. Use the `folder` field on timeline events - it points directly at
   the transaction directory; don't scan.
4. Opaque/encrypted payloads: do NOT reverse the cipher by hand.
   Search the captured JS responses (in `requests/`) for the crypto
   code (`crypto.subtle`, `CryptoJS`, `AES`, `encrypt`, `decrypt`) and
   replicate that logic instead.
5. Never hardcode ephemeral values (tokens, cookies, session IDs) -
   find the request that mints them and reproduce that flow.

## Using the video (recommended)

The video is the ground truth of what the user actually did; the JSON
artifacts are the machine's account. Using both greatly increases
reverse-engineering accuracy and aim.

- `clips/action_clip_NNN.mp4` - one short clip per action cluster; the
  `ai_video_file` field on a `user_action` event points at its clip.
  Watch the clip before reproducing an action: it shows the exact
  element interacted with, the UI state, and whether the action
  succeeded - disambiguating failed selectors, overlays, and intent.
- `full_record.mp4` - the whole session; use for flow and context
  between actions.
- Agents with vision: prefer reading the clip over trusting selectors
  alone. Agents without vision: the `ai_*` fields on `user_action`
  events are distilled from this analysis - use them.

## Vision annotation

AI vision annotation: skipped (no key - set recorder_api_key in ~/.automatiq/config.toml)

When annotation did not run, this same line reports skipped or failed state;
when it ran, per-clip results live in the `ai_*` fields of `user_action` events.

## Layout

    .
    |- README.md                 this file
    |- session_metadata.json     compile status ("completed" when finished)
    '- workspace/session_dump/
       |- full_record.mp4        full-screen video of the whole session
       |- timeline.json          all events merged, sorted by timestamp
       |- SUMMARY.json           aggregate digest (statistics, session_flow)
       |- crash_report.txt       only if the browser crashed (still saved)
       |- clips/                 one short clip per action cluster (video AI)
       |  '- action_clip_000.mp4
       |- requests/              one folder per network transaction
       |  '- 000_GET_example.com/
       |     |- transaction.json request/response metadata + timing
       |     |- req_payload.ext  request body (when present)
       |     '- res_body.ext     response body (when captured)
       '- websockets/            one folder per websocket connection
          '- ws_example.com_<request_id>/
             |- transaction.json handshake metadata
              |- 00000_client_0ms.txt
              '- 00001_server_12ms.json

## timeline.json

JSON array sorted by unix `timestamp`. Compact shape:
`[{timestamp, timestamp_iso, event_type, ...}]`. Elements carry
`event_type`:

- `user_action` - user input: `action` (click/input/navigate/...),
  `details` (raw recorder fields), plus AI annotation when video AI
  ran: `ai_macro_summary`, `ai_elements_interacted`,
  `ai_action_success`, `ai_video_file` (relative path to the clip),
  `video_start_sec` / `video_end_sec` (clip bounds in full_record.mp4).
- `network_request` - one HTTP exchange: `method`, `url`, `status`,
  `redirected`, `redirected_to_url`; `folder` is relative to
  session_dump/ and points at `requests/<txn>/`.
- `websocket_created` / `websocket_closed` - `url`; `folder` points at
  `websockets/<conn>/`.

## SUMMARY.json

Aggregate digest. Compact shape: `{session, session_flow, statistics}`.

- `session` - recorder metadata: recording start/end, duration,
  request counts (total/completed/failed/incomplete), `total_actions`,
  `blocked_by_blocklist`, `body_capture_stats`, `websocket_stats`, and
  crash fields when the browser crashed.
- `session_flow` - chronological narrative of what the user did, one
  `{timestamp_iso, timestamp_unix, summary}` entry per action cluster;
  present only when video AI annotation ran.
- `statistics` - `total_requests`, `total_actions`, `methods`,
  `domains`, `status_codes`, `with_auth`, `with_cookies`,
  `content_detection` (Magika detection counts, or "Magika not
  available"), `websockets` (connections/frames/skipped, or null).

## requests/<txn>/transaction.json

Per-exchange metadata. Top-level keys: `metadata`, `request`, `response`.

    {
      "metadata": {index, unique_id, method, url, status, redirected,
        redirected_to_url, timing: {request_sent_unix,
        response_received_unix, loading_finished_unix, duration_ms},
        security: {has_authorization, has_proxy_authorization,
        has_challenge}},
      "request": {headers, cookies_sent, cookies_sent_detailed,
        content_detection, has_payload},
      "response": {headers, cookies_set, cookies_set_detailed,
        content_detection, has_body, mime_mismatch}
    }

`timing` values are unix timestamps (duration_ms in milliseconds).
Bodies are stored raw next to it as `req_payload.<ext>`/`res_body.<ext>`;
the extension reflects the Magika-detected content type (fallback `.bin`).

## websockets/<conn>/

One folder per websocket connection, named `ws_<domain>_<request_id>`.
`transaction.json` carries the handshake: `url`, `request_headers`,
`response_headers`, `response_status`, `created_iso`, `closed_iso`.

Frames are one file per frame, named `{seq:05d}_{direction}_{delta_ms}ms{_opcode_suffix}.{ext}`:

- `seq` - zero-padded 5-digit sequence number, per connection.
- `direction` - `client` (sent by the browser) or `server` (received from the server).
- `delta_ms` - ms since the previous frame on this connection;
  accumulate it (anchored at `created_iso`, frame 0) to reconstruct
  absolute times.
- opcode suffix - data frames (text/binary) carry none; control frames
  are tagged `_ping`/`_pong`/`_close`/`_continuation` (unknown:
  `_opcode<N>`).
- extension - Magika-sniffed from the payload (e.g. `.json`, `.txt`);
  fallback is `.txt` for text/close frames, `.bin` otherwise.
- encoding - text payloads are stored as raw UTF-8; binary payloads
  are stored as raw bytes (decoded from their wire base64).

## session_metadata.json

    {"status": "completed", "files_verified": <bool>, "original_metadata": {...}}

## Notes

- `CRASH_REPORT_NNN.txt` in session_dump/ marks network-level capture errors
  for the matching request (NNN = request index).
- Media and binary payloads are not converted; open them as bytes.

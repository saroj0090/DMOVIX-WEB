/**
 * Custom HLS player. (v2.22.13 — TV remote navigation, auto-hide fixes, TV audio/buffer tuning)
 *
 * Flow:
 *   1. Read tmdb_id/type/season/episode from the player container's data-*
 *   2. Call our own REST endpoint (never the resolver directly) for
 *      { hls_url, mirrors[], subtitles[] }
 *   3. Load hls_url via hls.js (native HLS on Safari/iOS)
 *   4. On fatal error, automatically advance to the next mirror
 *   5. Build the subtitle menu dynamically from subtitles[] — empty today,
 *      works the moment the resolver starts returning entries, no code change needed
 *   6. Resume playback position from localStorage per tmdb_id/season/episode
 */
(function () {
	'use strict';

	const root = document.getElementById( 'fs-player' );
	if ( ! root ) return;

	const cfg = window.FSTREAM || {};
	const settings = window.FSTREAM_PLAYER_SETTINGS || {};

	/* ── Token refresh for page-cached pages ──────────────────────────────
	 * The stream token (30 min) and REST nonce (12–24 h) are baked into the HTML. A cached copy (Varnish / Cloudflare) can be
	 * older than that → 401 "expired stream token" → no main servers. This local fetch() wrapper (shadows window.fetch inside the
	 * player only) renews them through /tok-refresh: before a request when the page is old, and once more when one answers 401/403.
	 * It only touches requests to our own REST base and swaps in the CURRENT tok / nonce; everything else is passed through. */
	const nativeFetch = window.fetch.bind( window );
	let tokRefreshing = null;
	let tokRefreshedAt = 0; // ms
	function isOurRest( u ) { return !! ( cfg.restUrl && typeof u === 'string' && u.indexOf( cfg.restUrl ) === 0 && u.indexOf( 'tok-refresh' ) === -1 ); }
	function tokIsStale() {
		const issued = Number( settings.tokIssued || 0 );
		if ( ! settings.streamTok || ! issued ) return false;
		const base = tokRefreshedAt ? tokRefreshedAt / 1000 : Date.now() / 1000;
		return ( tokRefreshedAt ? Date.now() / 1000 - base : Date.now() / 1000 - issued ) > 1200; // 20 of the 30 minutes
	}
	function refreshTokens() {
		if ( ! settings.streamTok ) return Promise.resolve( false );
		if ( tokRefreshing ) return tokRefreshing;
		tokRefreshing = nativeFetch( `${cfg.restUrl}tok-refresh?tok=${ encodeURIComponent( settings.streamTok ) }`, { credentials: 'same-origin', cache: 'no-store' } )
			.then( ( r ) => ( r.ok ? r.json() : null ) )
			.then( ( d ) => {
				if ( ! d || ! d.tok ) return false;
				settings.streamTok = d.tok;
				settings.urlKey    = d.urlKey || settings.urlKey;
				if ( d.nonce ) cfg.nonce = d.nonce;
				settings.tokIssued = d.issued || Math.floor( Date.now() / 1000 );
				tokRefreshedAt = Date.now();
				return true;
			} )
			.catch( () => false )
			.finally( () => { setTimeout( () => { tokRefreshing = null; }, 2000 ); } );
		return tokRefreshing;
	}
	function withCurrentTokens( input, init ) {
		let url = input;
		if ( settings.streamTok && /([?&])tok=/.test( url ) ) url = url.replace( /([?&]tok=)[^&]*/, '$1' + encodeURIComponent( settings.streamTok ) );
		let opts = init;
		if ( init && init.headers && init.headers[ 'X-WP-Nonce' ] && cfg.nonce ) opts = Object.assign( {}, init, { headers: Object.assign( {}, init.headers, { 'X-WP-Nonce': cfg.nonce } ) } );
		return [ url, opts ];
	}
	const fetch = ( input, init ) => {
		if ( ! isOurRest( input ) ) return nativeFetch( input, init );
		const send = () => { const a = withCurrentTokens( input, init ); return nativeFetch( a[ 0 ], a[ 1 ] ); };
		const first = tokIsStale() ? refreshTokens().then( send ) : send();
		return first.then( ( r ) => {
			if ( ( r.status === 401 || r.status === 403 ) && settings.streamTok ) {
				return refreshTokens().then( ( ok ) => ( ok ? send() : r ) ); // renewed → retry once with the new token / nonce
			}
			return r;
		} );
	};

	// Smart-TV / set-top-box browsers (Tizen, webOS, Android TV, Fire TV, Vidaa, etc.).
	// Remote-driven (D-pad + OK/Back), little RAM, weak audio pipelines.
	const IS_TV = /SMART-?TV|SmartTV|Tizen|Web0S|WebOS|NetCast|HbbTV|BRAVIA|Android ?TV|AFT[A-Z]|CrKey|Roku|VIERA|VIDAA|Hisense|Philips|Opera TV|GoogleTV|AppleTV/i.test( navigator.userAgent || '' );
	if ( IS_TV ) document.documentElement.classList.add( 'fs-is-tv' );

	const video = document.getElementById( 'fs-video' );
	const overlay = document.getElementById( 'fs-player-overlay' );
	const statusEl = document.getElementById( 'fs-player-status' );
	const loaderEl = document.getElementById( 'fs-player-overlay' ) && document.querySelector( '.fs-player__loader' );
	const probeEl  = document.getElementById( 'fs-probe' );
	const probeList = document.getElementById( 'fs-probe-list' );
	const errorBox = document.getElementById( 'fs-player-error' );
	const retryBtn = document.getElementById( 'fs-player-retry' );

	// ── Intro branding ──────────────────────────────────────────────
	// A brief, lightweight text-only animation shown the first time
	// playback starts. Text comes from FSTREAM_PLAYER_SETTINGS.brand,
	// resolved server-side (embedder's own text if their plan allows it,
	// else the site default) — the player never has to guess or fetch
	// anything extra for this. Pure CSS transform/opacity transitions
	// only (GPU-composited, no layout thrash), single DOM node, removes
	// itself when done — nothing to preload, nothing left behind.
	function showBrandIntro() {
		const brand = settings.brand || {};
		if ( ! brand.enabled || ! brand.text ) return;

		const el = document.createElement( 'div' );
		el.className = 'fs-brand-intro';
		const span = document.createElement( 'span' );
		span.className = 'fs-brand-intro__text';
		span.textContent = brand.text; // textContent, never innerHTML — no markup injection risk
		el.appendChild( span );
		root.appendChild( el );

		requestAnimationFrame( () => el.classList.add( 'is-active' ) );

		const HOLD_MS = 1300;
		const FADE_MS = 450;
		setTimeout( () => {
			el.classList.add( 'is-leaving' );
			el.addEventListener( 'transitionend', () => el.remove(), { once: true } );
			setTimeout( () => el.remove(), FADE_MS + 200 ); // safety net if transitionend never fires
		}, HOLD_MS );
	}

	// Click-to-play splash screen
	const splash = document.getElementById( 'fs-player-splash' );
	const splashBg = document.getElementById( 'fs-player-splash-bg' );
	const splashBtn = document.getElementById( 'fs-player-splash-btn' );

	// Mid-playback pause cover
	const pauseCover   = document.getElementById( 'fs-player-pause-cover' );
	const pauseCoverBg = document.getElementById( 'fs-player-pause-cover-bg' );
	const centerToggleBtn = document.getElementById( 'fs-player-center-toggle' );

	// Populate splash background from data attributes (backdrop first, poster fallback)
	const backdropUrl = root.dataset.backdrop || '';
	const posterUrl = root.dataset.poster || '';
	const splashImage = backdropUrl || posterUrl;
	if ( splashImage && splashBg ) {
		splashBg.style.backgroundImage = `url('${splashImage}')`;
		// If using poster (portrait) rather than backdrop (landscape), use contain so it isn't cropped
		if ( ! backdropUrl && posterUrl ) {
			splashBg.classList.add( 'is-poster' );
		}
	}

	// Apply same image to the pause cover background.
	// If no image is available the CSS fallback (dark overlay + blur) activates automatically.
	if ( pauseCoverBg && splashImage ) {
		pauseCoverBg.style.backgroundImage = `url('${splashImage}')`;
		pauseCoverBg.classList.add( 'has-image' );
		if ( ! backdropUrl && posterUrl ) {
			pauseCoverBg.classList.add( 'is-poster' );
		}
	}

	let sourceLoaded = false;
	// Set to true when the user explicitly clicks the splash play button so we
	// can call video.play() after the manifest loads — still inside the browser's
	// user-gesture chain, so no autoplay block. Never set for the autoplay path
	// (that still mutes first to satisfy autoplay policy).
	let playAfterLoad = false;

	function hideSplash() {
		if ( splash ) {
			// Move focus away from splashBtn before hiding its container.
			// If splashBtn has focus when splash gets aria-hidden="true" (via
			// hidden attribute), browsers log an accessibility warning because
			// a focused element must never be inside an aria-hidden subtree.
			if ( splashBtn && splashBtn === document.activeElement ) {
				splashBtn.blur();
			}
			splash.classList.add( 'is-hiding' );
			splash.addEventListener( 'transitionend', () => { splash.hidden = true; }, { once: true } );
		}
	}

	/**
	 * Fetches primary source data in the background purely to populate the
	 * "Servers" dropdown and the backup toolbar's primary-sources section —
	 * used when the embed booted straight into a forced backup (?source=backup)
	 * or into an auto-loaded priority server, so the visitor can still SEE what
	 * our own servers are called and switch to one directly, without waiting
	 * to click "← Primary" first.
	 *
	 * Deliberately never calls playMirror() or touches the <video> element
	 * in any way — it only fills mirrors[]/mirrorLabels[] via
	 * applyStreamData() and rebuilds the menus. This is what keeps it safe
	 * to run alongside an active forced backup: since nothing here ever
	 * attempts playback, nothing here can ever fail into
	 * showUnavailable()'s auto-fallback logic and override the backup the
	 * visitor was explicitly given.  Failures are silent — the dropdown
	 * simply stays backup-only until the visitor clicks "← Primary",
	 * which still works via its own on-demand loadSource() fallback.
	 */
	function quietlyPopulatePrimarySources() {
		fetch( `${cfg.restUrl}stream?${buildStreamQuery()}`, {
			headers: { 'X-WP-Nonce': cfg.nonce },
		} )
			.then( ( r ) => r.json() )
			.then( ( data ) => {
				decryptStreamResponse( data );
				if ( ! data || data.error === true || ! data.hls_url ) return;
				applyStreamData( data );
				if ( backupIndex !== -1 || priorityIndex !== -1 ) buildBackupDropdown();
				// Also fetch every other configured source so the list is
				// complete, not just the first one — same background call
				// the normal flow uses, still with no playback attempted.
				fetchMoreMirrors( data );
			} )
			.catch( () => { /* stay silent — dropdown just stays backup-only */ } );
	}

	function startLoad( fromUserClick ) {
		if ( sourceLoaded ) return;
		sourceLoaded = true;
		playAfterLoad = !! fromUserClick;
		hideSplash();
		overlay.hidden = false;

		// ?source=backup on the embed URL — the site owner wants their embed
		// to load a backup/iframe server immediately instead of trying our
		// own primary sources first. ?index=N (1-based) picks which one;
		// defaults to the first backup server when omitted or out of range.
		// Primary sources are intentionally NOT fetched in the background
		// here — if that fetch later failed, the existing auto-fallback
		// logic in showUnavailable() would call loadBackupServer() itself
		// and silently override the specific backup the visitor was
		// explicitly given. Primaries are fetched lazily instead, only if
		// the visitor clicks "← Primary" (see backupExitBtn handler below).
		if ( settings.forceSource === 'backup' && backupServers.length > 0 ) {
			const wanted = Math.min(
				Math.max( parseInt( settings.forceBackupIndex, 10 ) || 0, 0 ),
				backupServers.length - 1
			);
			buildMirrorMenu();
			loadBackupServer( wanted );
			// Populate the Servers dropdown with our own primary sources in
			// the background, purely for display/manual-switch purposes —
			// see quietlyPopulatePrimarySources() for why this never touches
			// playback or risks overriding the forced backup.
			quietlyPopulatePrimarySources();
			return;
		}

		// Priority Servers (site-wide) are decided inside loadSource() itself,
		// once the /stream response is in — not here — because a per-title
		// Custom Source with "Load first" checked must always be allowed to
		// win over the site-wide priority pick, and there's no way to know
		// whether that per-title override exists without making this same
		// fetch anyway. See the custom_backup handling in loadSource().

		// Embed API Source (priority): load its first server right away — it is already
		// resolved server-side, so there is nothing to wait for. Our own sources are still
		// fetched in the background purely to fill the Servers menu / "← Primary" button.
		if ( embedApiPriority && ! wxPriority.length ) {
			buildMirrorMenu();
			setStatus( 'Loading server…' );
			loadPriorityServer( 0 );
			quietlyPopulatePrimarySources();
			return;
		}

		// Priority extractions run in parallel with the /stream call; loadSource() waits for
		// them before deciding what plays. Worker Extract priority sources (never on titles
		// with a Pro Server) are listed ahead of a priority Client Extract mirror.
		const priRuns = [];
		if ( wxPriority.length ) priRuns.push( runWorkerExtract( true ).then( ( ok ) => { if ( ok ) clientPriorityWon = true; } ) );
		if ( cx && cx.priority ) priRuns.push( runClientExtract().then( ( ok ) => { if ( ok ) clientPriorityWon = true; } ) );
		if ( dxSource && dx.priority ) priRuns.push( capPriority( runDirectExtract(), 12000 ).then( ( ok ) => { if ( ok ) clientPriorityWon = true; } ) );
		if ( mx && mx.priority ) priRuns.push( capPriority( runMultiAudio(), 12000 ).then( ( ok ) => { if ( ok ) clientPriorityWon = true; } ) );
		if ( sx && sx.priority ) priRuns.push( capPriority( runStreamApi(), 12000 ).then( ( ok ) => { if ( ok ) clientPriorityWon = true; } ) );

		// Non-priority sources are added in the background AFTER the normal servers.
		const pendRuns = [];
		if ( priRuns.length ) {
			setStatus( 'Checking available servers…' );
			cxPriorityPromise = Promise.all( priRuns ).then( () => { wxClosePriority(); } );
			loadSource();
		} else {
			loadSource();
		}
		// A non-priority Client Embed Source is added in the background even when another source (Worker / Direct API) is priority.
		if ( cx && ! cx.priority ) pendRuns.push( runClientExtract() );
		if ( dxSource && ! dx.priority ) pendRuns.push( runDirectExtract() );
		if ( sx && ! sx.priority ) pendRuns.push( runStreamApi() );
		if ( mx && ! mx.priority ) pendRuns.push( runMultiAudio() );
		if ( dx && dx.subs ) dxLoadSubs(); // subtitle API — independent of which server plays
		if ( wxNormal.length ) pendRuns.push( runWorkerExtract( false ) );
		if ( pendRuns.length ) {
			cxPending = Promise.all( pendRuns ).finally( () => { cxPending = null; } );
		}
	}

	// ── Sandbox detection — layered, all instant (on page load) ─────────
	//
	// Order (first hit wins):
	//  1. window.frameElement.hasAttribute('sandbox') — same-origin parent.
	//     Cross-origin throws a SecurityError which is swallowed.
	//  2. document.domain = document.domain — throws an error mentioning
	//     "sandbox" when the iframe has no allow-same-origin (cross-origin safe).
	//  3. Opaque-origin check — window.origin === 'null' on an http(s) page
	//     (safety net for browsers where #2 doesn't throw).
	//  4. Chrome PDF plugin probe — async last fallback, desktop Chrome only
	//     (the plugin doesn't exist on mobile, so it's skipped there).
	//
	// The old window.open('about:blank') click probe was REMOVED on purpose:
	// window.open also returns null when a popup blocker / ad blocker refuses,
	// or when ad scripts consume the click's user activation first — which
	// produced a false "sandbox detected" on first load (esp. on mobile) that
	// disappeared after a reload. It could not be made reliable.
	//
	// Methods intentionally NOT used:
	//   storage/fullscreen APIs — Chrome Privacy Sandbox + Firefox ETP block
	//     these in ALL third-party iframes, causing false positives.
	//   Server AJAX relay — fails for SPAs where the parent HTML has no
	//     <iframe> tag in the static source (rendered by JS after load).

	const sandboxWarn     = document.getElementById( 'fs-sandbox-warn' );
	const sandboxWarnLink = document.getElementById( 'fs-sandbox-warn-link' );
	let sbDetected = false;  // true = confirmed sandboxed

	function sbShowWarning() {
		sbDetected = true;
		if ( sandboxWarnLink && settings.redirectUrl ) {
			sandboxWarnLink.href = settings.redirectUrl;
		}
		if ( sandboxWarn ) sandboxWarn.hidden = false;
		hideSplash();
		overlay.hidden = true;
	}

	// Layers 1-3: synchronous, run immediately on page load (no user gesture).
	function sbRunEarlyDetect() {
		// Must be inside an iframe to be sandboxable.
		if ( window === window.top ) return false;

		// 1 — same-origin parent: direct frameElement attribute check.
		try {
			if ( window.frameElement && window.frameElement.hasAttribute( 'sandbox' ) ) {
				sbShowWarning();
				return true;
			}
		} catch ( e ) {
			// SecurityError = cross-origin parent. Fall through.
		}

		// 2 — document.domain trick (sandbox without allow-same-origin).
		try {
			document.domain = document.domain; // eslint-disable-line no-self-assign
		} catch ( err ) {
			try {
				if ( String( err ).toLowerCase().includes( 'sandbox' ) ) {
					sbShowWarning();
					return true;
				}
			} catch ( e ) {}
		}

		// 3 — opaque origin: 'null' although we're served over http(s).
		try {
			const proto = String( location.protocol || '' );
			if ( ( proto === 'http:' || proto === 'https:' ) && typeof window.origin === 'string' && window.origin === 'null' ) {
				sbShowWarning();
				return true;
			}
		} catch ( e ) {}

		return false;
	}

	// Layer 4: Chrome PDF plugin probe — async, desktop Chrome only.
	// A sandboxed frame blocks plugins, so the <object> fires onerror.
	// CSP-safe: if OUR OWN Content-Security-Policy (object-src / default-src)
	// blocks the data: object, onerror fires too — that is NOT a sandbox, so a
	// securitypolicyviolation event cancels the verdict (inconclusive = no warning).
	function sbRunPdfProbe() {
		if ( window === window.top ) return;
		try {
			if ( ! navigator.plugins || ! navigator.plugins.namedItem( 'Chrome PDF Viewer' ) ) return;
			let cspBlocked = false;
			const onViolation = function ( e ) {
				const d = String( ( e && ( e.effectiveDirective || e.violatedDirective ) ) || '' );
				if ( d.indexOf( 'object-src' ) !== -1 || d.indexOf( 'default-src' ) !== -1 ) cspBlocked = true;
			};
			document.addEventListener( 'securitypolicyviolation', onViolation );
			const obj = document.createElement( 'object' );
			obj.data = 'data:application/pdf;base64,aG1t';
			obj.style.cssText = 'position:absolute;top:-9999px;left:-9999px;visibility:hidden;';
			obj.onerror = function () {
				// Let the (async) CSP violation event land before deciding.
				setTimeout( function () {
					document.removeEventListener( 'securitypolicyviolation', onViolation );
					if ( ! cspBlocked ) sbShowWarning();
					if ( obj.parentNode ) obj.parentNode.removeChild( obj );
				}, 100 );
			};
			obj.onload = function () {
				document.removeEventListener( 'securitypolicyviolation', onViolation );
				if ( obj.parentNode ) obj.parentNode.removeChild( obj );
			};
			document.body.appendChild( obj );
		} catch ( e ) {}
	}

	// Run all layers on load — warning appears before any user interaction.
	if ( settings.sandboxCheckEnabled ) {
		if ( ! sbRunEarlyDetect() ) sbRunPdfProbe();
	}

	if ( splashBtn ) {
		splashBtn.addEventListener( 'click', () => {
			// Already detected on load — keep showing warning.
			if ( sbDetected ) { sbShowWarning(); return; }
			startLoad( true );
		} );
	}

	const playPauseBtn = document.getElementById( 'fs-play-pause' );
	const iconPlay = playPauseBtn.querySelector( '.fs-icon-play' );
	const iconPause = playPauseBtn.querySelector( '.fs-icon-pause' );
	const seekBackBtn = document.getElementById( 'fs-seek-back' );
	const seekForwardBtn = document.getElementById( 'fs-seek-forward' );
	const tapZoneLeft = document.getElementById( 'fs-tap-zone-left' );
	const tapZoneRight = document.getElementById( 'fs-tap-zone-right' );
	const tapFlashLeft = document.getElementById( 'fs-tap-flash-left' );
	const tapFlashRight = document.getElementById( 'fs-tap-flash-right' );
	const muteBtn = document.getElementById( 'fs-mute' );
	const volumeSlider = document.getElementById( 'fs-volume' );
	const timeEl = document.getElementById( 'fs-player-time' );
	const progress = document.getElementById( 'fs-player-progress' );
	const progressBuffered = document.getElementById( 'fs-player-buffered' );
	const progressPlayed = document.getElementById( 'fs-player-played' );
	const pipBtn = document.getElementById( 'fs-pip' );
	const castBtn = document.getElementById( 'fs-cast' );
	const fullscreenBtn = document.getElementById( 'fs-fullscreen' );

	const subtitleToggle = document.getElementById( 'fs-subtitle-toggle' );
	const subtitlePanel = document.getElementById( 'fs-subtitle-panel' );
	const subtitleEmpty = document.getElementById( 'fs-subtitle-empty' );
	const subtitleSearch = document.getElementById( 'fs-subtitle-search' );
	const subtitleNoMatch = document.getElementById( 'fs-subtitle-no-match' );
	const qualityToggle = document.getElementById( 'fs-quality-toggle' );
	const qualityPanel = document.getElementById( 'fs-quality-panel' );
	const mirrorToggle = document.getElementById( 'fs-mirror-toggle' );
	const mirrorPanel = document.getElementById( 'fs-mirror-panel' );

	// Backup-mode floating toolbar elements
	const backupBar        = document.getElementById( 'fs-backup-bar' );
	const backupBarName    = document.getElementById( 'fs-backup-bar-name' );
	const backupServersBtn = document.getElementById( 'fs-backup-servers-btn' );
	const backupDropdown   = document.getElementById( 'fs-backup-dropdown' );
	const backupExitBtn    = document.getElementById( 'fs-backup-exit-btn' );

	const tmdbId = root.dataset.tmdbId;
	const type = root.dataset.type;
	const season = root.dataset.season;
	const episode = root.dataset.episode;

	let hls = null;
	let mirrors = [];
	let mirrorLabels    = []; // parallel to [hls_url, ...mirrors] — see buildMirrorMenu()
	let mirrorDirectPlay = []; // parallel to mirrors[] — true = MP4/direct, false = HLS
	let mirrorIndex = 0;

	/* ─── Server order ────────────────────────────────────────────────────────────────────────────
	 * Every extra source (Direct API, Stream API, Worker Extract, Embed pages, Multi-audio API) registers its mirror here.
	 * reorderExtras() then keeps the Servers list in ONE fixed order, whichever source answers first:
	 *     [Pro Server]  →  priority extras  →  normal servers  →  non-priority extras
	 * and inside the extras:  Direct API (10) → Stream API (20) → Worker Extract (30, by its admin Order) → Embed pages (40)
	 *                         → Multi-audio API (50, default language first, then A–Z).
	 * Each source still works on its own — a source with nothing for the title simply isn't in the list. Everything here sits before
	 * the Backup (embed iframe) servers, which are a separate list. The server that is playing is followed by URL, so reordering
	 * never changes what plays.
	 * ───────────────────────────────────────────────────────────────────────────────────────────── */
	const extraReg = new Map();      // url → { rank, sub, front }
	const proUrls = new Set();       // a title's custom MP4/M3U8 (Pro Server) — always stays first
	let mirrorActiveUrl = null;      // URL of the mirror that is (being) played

	function regExtra( url, rank, sub, front ) {
		if ( url ) extraReg.set( url, { rank, sub: sub || 0, front: !! front } );
	}

	/** An extra's URL changed in place (fresh token): it keeps its rank and priority. */
	function moveExtra( oldUrl, newUrl ) {
		if ( ! oldUrl || oldUrl === newUrl ) return;
		const x = extraReg.get( oldUrl );
		if ( x ) { extraReg.delete( oldUrl ); extraReg.set( newUrl, x ); }
		if ( mirrorActiveUrl === oldUrl ) mirrorActiveUrl = newUrl;
		if ( proUrls.has( oldUrl ) ) { proUrls.delete( oldUrl ); proUrls.add( newUrl ); }
	}

	function reorderExtras() {
		if ( extraReg.size === 0 || mirrors.length < 2 ) return;
		const rows = mirrors.map( ( u, i ) => ( { u, l: mirrorLabels[ i ], d: mirrorDirectPlay[ i ], x: extraReg.get( u ) || null } ) );
		const cmp = ( a, b ) => ( a.x.rank - b.x.rank ) || ( a.x.sub - b.x.sub );
		const pro    = rows.filter( ( r ) => ! r.x && proUrls.has( r.u ) );
		const normal = rows.filter( ( r ) => ! r.x && ! proUrls.has( r.u ) );
		const front  = rows.filter( ( r ) => r.x && r.x.front ).sort( cmp );
		const back   = rows.filter( ( r ) => r.x && ! r.x.front ).sort( cmp );
		const next   = pro.concat( front, normal, back );
		if ( next.every( ( r, i ) => r.u === mirrors[ i ] ) ) return; // already in order
		mirrors.splice( 0, mirrors.length, ...next.map( ( r ) => r.u ) );
		mirrorLabels.splice( 0, mirrorLabels.length, ...next.map( ( r ) => r.l ) );
		mirrorDirectPlay.splice( 0, mirrorDirectPlay.length, ...next.map( ( r ) => r.d ) );
		if ( mirrorActiveUrl ) {
			const at = mirrors.indexOf( mirrorActiveUrl );
			if ( at !== -1 ) mirrorIndex = at; // follow the playing server to its new position
		}
	}
	let subtitles = [];
	let moreMirrorsFetched = false; // guards the /stream/more background call
	let moreMirrorsPromise = null;  // resolves when /stream/more finishes (or null if not started)

	// Real, directly-fetchable URL of whatever's currently loaded — NOT video.src for the
	// hls.js path, since that's a blob: MediaSource URL that only exists in this tab's
	// memory. Chromecast needs the actual manifest/file URL (see Cast section below).
	let currentSourceUrl = null;
	let currentSourceIsDirectPlay = false;

	// Backup embed servers — external iframes shown after all primary sources fail.
	// Parsed from FSTREAM_PLAYER_SETTINGS.backupServers at boot.
	// Each entry: { label, embedUrl, nosandbox }  (URL already has placeholders replaced)
	const backupServers = ( () => {
		const raw = settings.backupServers || [];
		return raw.map( function( s ) {
			let url = s.url || '';
			url = url
				.replace( /\{tmdb_id\}/g,  tmdbId  || '' )
				.replace( /\{season_pad\}/g,  String( season  || '' ).padStart( 2, '0' ) )
				.replace( /\{episode_pad\}/g, String( episode || '' ).padStart( 2, '0' ) )
				.replace( /\{season\}/g,   season  || '' )
				.replace( /\{episode\}/g,  episode || '' );
			// lazy: the URL is resolved by the server on demand (Embed Scraper, TV) when this server is first loaded.
			return { label: s.label || 'Backup', embedUrl: url, nosandbox: !! s.nosandbox, lazy: s.lazy || '' };
		} ).filter( function( s ) { return s.embedUrl || s.lazy; } );
	} )();

	// Priority embed servers — same sandboxed-iframe mechanism as backup servers,
	// but tried FIRST, automatically, before any primary worker/direct source is
	// even fetched (see startLoad() below). Only populated server-side when the
	// admin has "Priority Servers" enabled AND a matching URL is configured for
	// this title's type — otherwise this is just an empty array and playback
	// starts with the normal primary-source flow, unaffected.
	// Each entry: { label, embedUrl, nosandbox }  (same shape as backupServers)
	const priorityServers = ( () => {
		const raw = settings.priorityServers || [];
		return raw.map( function( s ) {
			let url = s.url || '';
			url = url
				.replace( /\{tmdb_id\}/g,  tmdbId  || '' )
				.replace( /\{season_pad\}/g,  String( season  || '' ).padStart( 2, '0' ) )
				.replace( /\{episode_pad\}/g, String( episode || '' ).padStart( 2, '0' ) )
				.replace( /\{season\}/g,   season  || '' )
				.replace( /\{episode\}/g,  episode || '' );
			return { label: s.label || 'Priority', embedUrl: url, nosandbox: !! s.nosandbox };
		} ).filter( function( s ) { return s.embedUrl; } );
	} )();

	// Embed API Source — per-title servers resolved server-side from a resolver URL
	// (inc/embed-api-source.php), e.g. HD-2 then HD-1 dub embeds. They use the exact same
	// sandboxed iframe as backup/priority servers (no popups, no top navigation).
	//   priority ON : prepended to priorityServers[] and booted immediately in startLoad(),
	//                 without waiting for the /stream (scraper) call.
	//   priority OFF: prepended to backupServers[] as extra choices in the Servers menu.
	// A per-title Custom MP4 / M3U8 ("Pro Server") ALWAYS plays before any other priority
	// mechanism (Embed API priority, Client Extract priority, site-wide Priority Servers).
	// Known up front from the page settings; /stream also confirms it (custom_direct_first).
	const customDirectFirst = !! settings.customDirectFirst;
	// Set once the viewer picks a server themselves (probe list / Servers menu) so a
	// late-arriving /stream response never overrides their choice.
	let manualPick = false;
	// Embed (iframe) rows only appear on the loading screen once the direct sources (Pro Server,
	// workers, Client Extract…) have been tried and none were found — i.e. when the player is about
	// to fall back to embeds anyway — or once an embed is already in use.
	let primarySettled = false;
	let embedApiPriority = false;
	( () => {
		const ea = settings.embedApi;
		if ( ! ea || ! Array.isArray( ea.servers ) ) return;
		const list = ea.servers
			.map( ( s ) => ( { label: String( s.label || 'Server' ), embedUrl: String( s.url || '' ), nosandbox: false } ) )
			.filter( ( s ) => /^https?:\/\//i.test( s.embedUrl ) );
		if ( ! list.length ) return;
		if ( ea.priority && ! customDirectFirst ) {
			priorityServers.unshift( ...list );
			embedApiPriority = true;
		} else {
			backupServers.unshift( ...list );
		}
	} )();

	// Index of the currently loaded backup server (-1 = none loaded yet)
	let backupIndex = -1;
	let lazySeq = 0; // cancels a stale on-demand (Embed Scraper) resolve

	// Index of the currently loaded priority server (-1 = none loaded yet).
	// Mutually exclusive with backupIndex — only one of the two is ever >= 0
	// at a time, since both drive the same single embed iframe/toolbar.
	let priorityIndex = -1;

	// True once a per-title Custom Source with "Load first" checked has won
	// out over the site-wide Priority Servers for THIS title (see loadSource()
	// below). When true, priority servers are still fully available — just
	// re-ranked into the backup section of the menus (after primary sources)
	// instead of listed first, since something else already claimed that slot.
	let priorityDemoted = customDirectFirst;

	// The iframe element injected for the current backup server (if any)
	let backupIframe = null;

	// Last primary mirror index before we fell back to a backup embed.
	// Used by "← Primary" button to resume the right mirror.
	let lastPrimaryMirrorIndex = 0;

	/* ---- Global volume/mute persistence ---- */
	// Keys stored in localStorage so mute preference survives quality/server
	// switches, page navigation, and embed loads.
	const VOLUME_KEY = 'fstream_volume';
	const MUTED_KEY  = 'fstream_muted';

	function loadVolumePrefs() {
		try {
			const savedVol   = parseFloat( localStorage.getItem( VOLUME_KEY ) );
			const savedMuted = localStorage.getItem( MUTED_KEY );
			if ( ! isNaN( savedVol ) && savedVol >= 0 && savedVol <= 1 ) {
				video.volume = savedVol;
				lastVolume   = savedVol > 0 ? savedVol : 1;
			}
			if ( savedMuted !== null ) {
				video.muted = savedMuted === '1';
			}
		} catch ( e ) { /* storage unavailable — non-fatal */ }
	}

	function saveVolumePrefs() {
		try {
			localStorage.setItem( VOLUME_KEY, String( video.volume ) );
			localStorage.setItem( MUTED_KEY,  video.muted ? '1' : '0' );
		} catch ( e ) { /* non-fatal */ }
	}
	const progressKey = `fstream_progress_${type}_${tmdbId}${ type === 'tv' ? `_s${season}e${episode}` : '' }`;

	/* ---- Unavailable state UI ---- */
	const unavailableBox   = document.getElementById( 'fs-player-unavailable' );
	const unavailableTitle = document.getElementById( 'fs-player-unavailable-title' );
	const unavailableMsg   = document.getElementById( 'fs-player-unavailable-msg' );
	const tryAgainBtn      = document.getElementById( 'fs-player-try-again' );
	const tryServer2Btn    = document.getElementById( 'fs-player-try-server2' );

	// Messages for different failure reasons
	const UNAVAILABLE_MSGS = {
		no_source: {
			title: 'Video Not Yet Available',
			msg:   'We couldn\'t find a playable source for this title right now. It may not have been released yet or the source is temporarily unavailable.',
		},
		not_configured: {
			title: 'Player Not Configured',
			msg:   'The video player has not been set up yet. Please check back later.',
		},
		all_mirrors_failed: {
			title: 'All Servers Unavailable',
			msg:   'We tried all available servers but none could load this video. Please try again in a few minutes.',
		},
		network_error: {
			title: 'Connection Error',
			msg:   'Could not connect to the video source. Please check your internet connection and try again.',
		},
	};

	function showUnavailable( reason, extraMirrors ) {
		settlePrimary();
		// If there are backup servers available, load the first one automatically
		// instead of showing the unavailable screen. The user never sees "Try Again"
		// for no-source — backups handle it transparently.
		if ( reason === 'all_mirrors_failed' || reason === 'no_source' ) {
			const nextBackup = backupIndex + 1;
			if ( nextBackup < backupServers.length ) {
				setStatus( 'Trying backup server…' );
				loadBackupServer( nextBackup );
				return;
			}
		}

		overlay.hidden = true;
		errorBox.hidden = true;
		if ( unavailableBox ) {
			const copy = UNAVAILABLE_MSGS[ reason ] || UNAVAILABLE_MSGS.no_source;
			if ( unavailableTitle ) unavailableTitle.textContent = copy.title;
			if ( unavailableMsg )   unavailableMsg.textContent   = copy.msg;

			// "Try Server 2" is suppressed when backups exist — backups auto-load
			// so there's no need to show a manual fallback button.
			if ( tryServer2Btn ) {
				tryServer2Btn.hidden = true;
			}

			unavailableBox.hidden = false;
		}
	}

	if ( tryAgainBtn ) {
		tryAgainBtn.addEventListener( 'click', () => {
			if ( unavailableBox ) unavailableBox.hidden = true;
			// Reset and try loading from scratch
			sourceLoaded = false;
			mirrors = [];
			mirrorLabels = [];
			mirrorDirectPlay = [];
			mirrorIndex = 0;
			moreMirrorsFetched = false;
			moreMirrorsPromise = null;
			manualPick = false;
			primarySettled = false;
			resetProbe();
			startLoad( true );
		} );
	}

	/* ---------------------------- Fetch stream source ---------------------------- */

	/**
	 * Builds the query string for /stream and /stream/more requests.
	 *
	 * When the server has provided an encrypted token (FSTREAM_PLAYER_SETTINGS.streamTok)
	 * the request sends only ?tok=<opaque-string> — no visible tmdb_id, type, season
	 * or episode parameters appear in the Network tab.
	 *
	 * Falls back to plain params only when no token was supplied (legacy / dev mode).
	 */
	/* ── URL decryption ──────────────────────────────────────────────────────
	   The server XOR-encrypts every /play?t=… URL in the JSON response and
	   prefixes it with "enc:".  We reverse that here before using any URL so
	   that DevTools never shows recognisable endpoint paths or token patterns.
	   ───────────────────────────────────────────────────────────────────── */

	function hexToBytes( hex ) {
		const bytes = [];
		for ( let i = 0; i < hex.length; i += 2 ) {
			bytes.push( parseInt( hex.substr( i, 2 ), 16 ) );
		}
		return bytes;
	}

	function decryptUrl( str ) {
		if ( typeof str !== 'string' || ! str.startsWith( 'enc:' ) ) return str;
		const hexKey = window.FSTREAM_PLAYER_SETTINGS?.urlKey || '';
		if ( ! hexKey ) return str.slice( 4 );
		const b64      = str.slice( 4 ).replace( /-/g, '+' ).replace( /_/g, '/' );
		const raw      = atob( b64 );
		const keyBytes = hexToBytes( hexKey );
		let result = '';
		for ( let i = 0; i < raw.length; i++ ) {
			result += String.fromCharCode( raw.charCodeAt( i ) ^ keyBytes[ i % keyBytes.length ] );
		}
		return result;
	}

	/** Decrypts all enc: URLs in a stream JSON response object in-place. */
	function decryptStreamResponse( data ) {
		if ( ! data ) return;
		if ( data.hls_url )             data.hls_url = decryptUrl( data.hls_url );
		if ( Array.isArray( data.mirrors ) ) data.mirrors = data.mirrors.map( decryptUrl );
	}

	/* ─────────────────────────────────────────────────────────────────── */

	function buildStreamQuery() {
		const tok = window.FSTREAM_PLAYER_SETTINGS?.streamTok;
		if ( tok ) {
			return 'tok=' + encodeURIComponent( tok );
		}
		// Legacy fallback — plain params (still nonce-gated server-side)
		const params = new URLSearchParams( { tmdb_id: tmdbId, type } );
		if ( type === 'tv' ) {
			params.set( 'season', season );
			params.set( 'episode', episode );
		}
		return params.toString();
	}

	/* ─────────────────────────────────────────────────────────────────────
	 * Client Embed Source — extraction runs in the VISITOR'S browser.
	 *
	 * Configured per title (wp-admin → Client Embed Source) and handed over as
	 * FSTREAM_PLAYER_SETTINGS.clientExtract = { url, priority, proxy, proxyMedia }.
	 * On Play the browser fetches the embed page, pulls the HLS/MP4 source and
	 * subtitle tracks out of it, and adds them as the "Client Server" mirror.
	 * Nothing is stored server-side, so IP-bound tokens stay valid for the viewer.
	 *
	 *   priority ON : extraction runs in parallel with the /stream call; on success
	 *                 the extracted source is mirror #0 and plays first.
	 *   priority OFF: runs in the background after /stream; added as an extra
	 *                 mirror (and as a last resort before "unavailable").
	 * Any failure is silent — normal playback is never affected.
	 * ──────────────────────────────────────────────────────────────────── */
	const cx = ( settings.clientExtract && ( settings.clientExtract.url || settings.clientExtract.auto ) ) ? settings.clientExtract : null;
	if ( cx && customDirectFirst ) cx.priority = false; // custom MP4/M3U8 owns slot #1
	let cxAutoUrl = false;           // true when cx.url came from server-side auto-discovery
	const CX_LABEL = ( cx && cx.label ) || 'Client Server'; // admin-configurable (FStream → Client Extract)
	let cxMirrorAdded = false;
	let cxMirrorUrl = '';           // exact URL of the Client mirror (changes when the stream is refreshed)
	let cxRefreshCount = 0;
	let cxRefreshing = false;
	let cxPromise = null;            // single extraction run per page load
	let cxPending = null;            // non-priority add still outstanding (see playMirror)
	let cxPriorityPromise = Promise.resolve();
	let clientPriorityWon = false;   // priority extraction succeeded — beats site-wide Priority Servers
	let restDoneResolve = null;
	const restDone = new Promise( ( r ) => { restDoneResolve = r; } );
	let serverSubsApplied = false;

	function cxProxyUrl( url ) {
		const t = cx.proxy || '';
		if ( ! t ) return url;
		return t.indexOf( '{url}' ) !== -1 ? t.replace( '{url}', encodeURIComponent( url ) ) : t + encodeURIComponent( url );
	}

	function cxFetchWithTimeout( url, ms ) {
		const ctl = new AbortController();
		const timer = setTimeout( () => ctl.abort(), ms );
		return fetch( url, { signal: ctl.signal, credentials: 'omit' } )
			.then( ( r ) => { if ( ! r.ok ) throw new Error( 'HTTP ' + r.status ); return r.text(); } )
			.finally( () => clearTimeout( timer ) );
	}

	/** Direct fetch first (works when the host allows CORS); proxy as fallback. */
	function cxFetchText( url ) {
		return cxFetchWithTimeout( url, 8000 ).catch( ( err ) => {
			if ( ! cx || ! cx.proxy ) throw err;
			return cxFetchWithTimeout( cxProxyUrl( url ), 12000 );
		} );
	}

	/** Like cxFetchWithTimeout but also returns the final URL after redirects (or the proxy's X-Final-Url). */
	function cxFetchPage( url, ms, viaProxy ) {
		const ctl = new AbortController();
		const timer = setTimeout( () => ctl.abort(), ms );
		return fetch( viaProxy ? cxProxyUrl( url ) : url, { signal: ctl.signal, credentials: 'omit' } )
			.then( ( r ) => {
				if ( ! r.ok ) throw new Error( 'HTTP ' + r.status );
				const finalUrl = viaProxy ? ( r.headers.get( 'X-Final-Url' ) || url ) : ( r.url || url );
				return r.text().then( ( text ) => ( { text, finalUrl } ) );
			} )
			.finally( () => clearTimeout( timer ) );
	}

	/**
	 * Loads an embed/page URL, following redirects. Order:
	 *  1. direct from the browser (best: the stream token is issued to the viewer's own IP);
	 *  2. via the proxy, which follows redirects server-side. If that revealed a different
	 *     final URL (e.g. 0123movie.space/vms/… → kaembed.net/embed-….html), retry THAT
	 *     directly from the browser, and keep the proxied copy only as a fallback.
	 */
	function cxLoadPage( url ) {
		return cxFetchPage( url, 8000, false ).catch( ( err ) => {
			if ( ! cx.proxy ) throw err;
			return cxFetchPage( url, 12000, true ).then( ( proxied ) => {
				if ( proxied.finalUrl && proxied.finalUrl !== url ) {
					return cxFetchPage( proxied.finalUrl, 8000, false ).catch( () => proxied );
				}
				return proxied;
			} );
		} );
	}

	/** Next hop for pages that redirect in HTML/JS rather than HTTP: meta refresh, location=, or an iframe. */
	function cxNextHop( html, base ) {
		const pats = [
			/<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*?url=([^"'>\s]+)/i,
			/(?:window\.|document\.|top\.|self\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i,
			/location\.(?:replace|assign)\(\s*["']([^"']+)["']/i,
			/<iframe[^>]+src=["']([^"']+)["']/i,
		];
		for ( const re of pats ) {
			const m = html.match( re );
			if ( m ) {
				const u = cxAbs( cxUnesc( m[ 1 ] ), base );
				if ( /^https?:/i.test( u ) && u !== base ) return u;
			}
		}
		return '';
	}

	// Dean Edwards p.a.c.k.e.r unpacker — many embed pages hide the player config in one.
	function cxUnpack( src ) {
		const re = /eval\(function\(p,a,c,k,e,[dr]\)\{.*?\}\('((?:[^'\\]|\\.)*)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/gs;
		let out = src, m;
		while ( ( m = re.exec( src ) ) ) {
			try {
				let p = m[ 1 ].replace( /\\'/g, "'" ).replace( /\\\\/g, '\\' );
				const a = +m[ 2 ]; let c = +m[ 3 ]; const k = m[ 4 ].split( '|' );
				const enc = ( n ) => ( n < a ? '' : enc( Math.floor( n / a ) ) ) + ( ( n = n % a ) > 35 ? String.fromCharCode( n + 29 ) : n.toString( 36 ) );
				const d = {};
				while ( c-- ) d[ enc( c ) ] = k[ c ] || enc( c );
				p = p.replace( /\b\w+\b/g, ( w ) => d[ w ] || w );
				out += '\n' + p;
			} catch ( e ) { /* skip this packed block */ }
		}
		return out;
	}

	function cxUnesc( s ) { return s.replace( /\\\//g, '/' ).replace( /\\u0026/g, '&' ).replace( /&amp;/g, '&' ); }
	function cxAbs( u, base ) { try { return new URL( u, base ).href; } catch ( e ) { return u; } }

	function cxExtract( html, base ) {
		const text = cxUnpack( html );
		const srcs = [];
		const addSrc = ( u ) => { if ( /^https?:/i.test( u ) && srcs.indexOf( u ) === -1 ) srcs.push( u ); };

		const block = text.match( /sources\s*:\s*\[([\s\S]*?)\]/ );
		if ( block ) {
			for ( const m of block[ 1 ].matchAll( /file\s*:\s*["']([^"']+)["']/g ) ) addSrc( cxAbs( cxUnesc( m[ 1 ] ), base ) );
		}
		for ( const m of text.matchAll( /https?:(?:\\?\/){2}[^\s"'<>\\]+?\.(?:m3u8|mp4|webm)(?:\?[^\s"'<>\\]*)?/gi ) ) addSrc( cxUnesc( m[ 0 ] ) );
		for ( const m of text.matchAll( /<(?:source|video)[^>]+src=["']([^"']+)["']/gi ) ) addSrc( cxAbs( m[ 1 ], base ) );
		// HLS first
		srcs.sort( ( a, b ) => ( /\.m3u8/i.test( b ) ? 1 : 0 ) - ( /\.m3u8/i.test( a ) ? 1 : 0 ) );

		const subs = [];
		const addSub = ( url, label, def ) => {
			if ( url && ! subs.some( ( s ) => s.url === url ) ) subs.push( { url, label: label || 'Subtitle', def: !! def } );
		};
		for ( const m of text.matchAll( /\{[^{}]*?file\s*:\s*["']([^"']+)["'][^{}]*?\}/g ) ) {
			const blk = m[ 0 ];
			const kind = ( blk.match( /kind\s*:\s*["']([^"']+)["']/ ) || [] )[ 1 ];
			const label = ( blk.match( /label\s*:\s*["']([^"']+)["']/ ) || [] )[ 1 ];
			const file = cxAbs( cxUnesc( m[ 1 ] ), base );
			if ( kind === 'captions' || kind === 'subtitles' || ( /\.(vtt|srt)(\?|$)/i.test( file ) && kind !== 'thumbnails' ) ) {
				addSub( file, label, /["']?default["']?\s*:\s*true/.test( blk ) );
			}
		}
		for ( const m of text.matchAll( /https?:(?:\\?\/){2}[^\s"'<>\\]+?\.(?:vtt|srt)(?:\?[^\s"'<>\\]*)?/gi ) ) addSub( cxUnesc( m[ 0 ] ), '', false );
		return { sources: srcs, subs };
	}

	/** ?subget=<json url> — JSON array/object of subtitle entries. */
	function cxSubget( embedUrl ) {
		let sg = null;
		try { sg = new URL( embedUrl ).searchParams.get( 'subget' ); } catch ( e ) { /* ignore */ }
		if ( ! sg ) return Promise.resolve( [] );
		return cxFetchText( sg ).then( ( txt ) => {
			const data = JSON.parse( txt );
			const arr = Array.isArray( data ) ? data : ( data.subtitles || data.tracks || data.data || Object.values( data ) );
			return arr.map( ( x ) => typeof x === 'string'
				? { url: x, label: 'Subtitle', def: false }
				: { url: x.file || x.url || x.src || '', label: x.label || x.lang || x.language || x.name || 'Subtitle', def: !! x.default }
			).filter( ( x ) => /^https?:/i.test( x.url ) );
		} ).catch( () => [] );
	}

	const CX_LANGS = { english: 'en', arabic: 'ar', chinese: 'zh', croatian: 'hr', czech: 'cs', danish: 'da', dutch: 'nl', finnish: 'fi', french: 'fr', german: 'de', greek: 'el', hebrew: 'he', hungarian: 'hu', indonesian: 'id', italian: 'it', japanese: 'ja', korean: 'ko', malay: 'ms', norwegian: 'no', polish: 'pl', portuguese: 'pt', romanian: 'ro', russian: 'ru', spanish: 'es', swedish: 'sv', thai: 'th', turkish: 'tr', ukrainian: 'uk', vietnamese: 'vi', filipino: 'tl', tagalog: 'tl' };
	function cxLang( label ) {
		const first = String( label || '' ).toLowerCase().split( /[\s\-(]/ ).filter( Boolean )[ 0 ] || '';
		return CX_LANGS[ first ] || 'und';
	}

	/** Turns a remote subtitle into a local blob: URL (CORS-safe, SRT → VTT). Called lazily on selection. */
	function cxResolveSub( sub ) {
		if ( sub.resolved ) return Promise.resolve();
		if ( sub.resolving ) return sub.resolving;
		sub.resolving = ( sub.fetcher ? sub.fetcher( sub.remoteUrl ) : cxFetchText( sub.remoteUrl ) ).then( ( t ) => {
			if ( ! /^\s*WEBVTT/.test( t ) ) {
				t = 'WEBVTT\n\n' + t.replace( /\r/g, '' ).replace( /(\d+:\d+:\d+),(\d+)/g, '$1.$2' );
			}
			sub.url = URL.createObjectURL( new Blob( [ t ], { type: 'text/vtt' } ) );
			sub.resolved = true;
		} ).catch( () => { sub.failed = true; } ).finally( () => { sub.resolving = null; } );
		return sub.resolving;
	}

	/** "English - English (SDH)" / "English #2" / "Arabic - [Ara] 4" → "english" / "english" / "arabic" */
	function cxBaseLang( sub ) {
		const base = String( sub.label || '' ).replace( /\s+#\d+$/, '' ).split( /\s+[-–—]\s+|\s*[([]/ )[ 0 ].trim().toLowerCase();
		return base || String( sub.lang || '' ).toLowerCase();
	}

	/**
	 * Subtitle menu order — grouped by language, English first, the rest A→Z.
	 * Inside a language every variation is kept (a track that is out of sync is
	 * common, so the viewer needs the other ones to try): Client Embed Source tracks
	 * come first (natural-sorted by label), then the other sources in their own order.
	 */
	function cxSortSubtitles( list ) {
		return list
			.map( ( sub, i ) => ( { sub, i, g: cxBaseLang( sub ) } ) )
			.sort( ( a, b ) => {
				if ( a.g !== b.g ) {
					if ( a.g === 'english' ) return -1;
					if ( b.g === 'english' ) return 1;
					return a.g.localeCompare( b.g );
				}
				const ar = a.sub.remote ? 0 : 1, br = b.sub.remote ? 0 : 1;
				if ( ar !== br ) return ar - br;
				if ( a.sub.remote && b.sub.remote && ( a.sub.rank || 0 ) !== ( b.sub.rank || 0 ) ) return ( a.sub.rank || 0 ) - ( b.sub.rank || 0 );
				if ( a.sub.remote ) {
					const c = String( a.sub.label ).localeCompare( String( b.sub.label ), undefined, { numeric: true, sensitivity: 'base' } );
					if ( c ) return c;
				}
				return a.i - b.i;
			} )
			.map( ( x ) => x.sub );
	}

	/** Replaces the list with its sorted form, rebuilds the menu and keeps the viewer's current track selected. */
	function cxApplySubtitleList( list ) {
		const active = activeSubtitleIndex !== 'off' ? subtitles[ activeSubtitleIndex ] : null;
		subtitles = cxSortSubtitles( list );
		buildSubtitleMenu(); // resets the selection (to the default language, or off)
		if ( active ) {
			const i = subtitles.indexOf( active );
			if ( i !== -1 ) setActiveSubtitle( i );
		}
	}

	function cxAddSubtitles( list ) {
		const fresh = list
			.filter( ( s ) => ! subtitles.some( ( e ) => e.remoteUrl === s.url ) )
			.map( ( s ) => ( {
				lang: cxLang( s.label ), label: s.label + ( cx.subSuffix ? ' ' + cx.subSuffix : '' ), url: s.url, remoteUrl: s.url, format: 'vtt', remote: true,
			} ) );
		if ( ! fresh.length ) return;
		cxApplySubtitleList( subtitles.concat( fresh ) );
	}

	function cxAddMirror( url, atFront ) {
		const finalUrl = cx.proxyMedia ? cxProxyUrl( url ) : url;
		if ( cxMirrorAdded ) return;
		cxMirrorAdded = true;
		cxMirrorUrl = finalUrl;
		const direct = isDirectPlayUrl( url );
		if ( atFront ) {
			mirrors.unshift( finalUrl ); mirrorLabels.unshift( CX_LABEL ); mirrorDirectPlay.unshift( direct );
		} else {
			mirrors.push( finalUrl ); mirrorLabels.push( CX_LABEL ); mirrorDirectPlay.push( direct );
		}
		regExtra( finalUrl, 40, 0, !! atFront ); // Embed pages
		buildMirrorMenu();
		highlightActiveMirror();
	}

	/** Asks the server for the remembered/auto-discovered embed URL (cached there — one cheap call). */
	function cxDiscover() {
		const ctl = new AbortController();
		const timer = setTimeout( () => ctl.abort(), 5000 );
		return fetch( `${cfg.restUrl}cx?${buildStreamQuery()}`, { headers: { 'X-WP-Nonce': cfg.nonce }, signal: ctl.signal } )
			.then( ( r ) => ( r.ok ? r.json() : {} ) )
			.then( ( d ) => ( d && typeof d.url === 'string' ? d.url : '' ) )
			.catch( () => '' )
			.finally( () => clearTimeout( timer ) );
	}

	/** Tells the server the remembered URL no longer yields a source, so it gets re-checked. */
	function cxReportFailure() {
		if ( ! cxAutoUrl ) return;
		fetch( `${cfg.restUrl}cx?${buildStreamQuery()}&failed=1`, { headers: { 'X-WP-Nonce': cfg.nonce } } ).catch( () => {} );
	}

	/**
	 * Fetches the embed (following redirects / hops) and returns { url, subs } — or null on any
	 * failure (which also reports a remembered URL as broken so the server re-checks it).
	 * Used for the first extraction and for refreshing an expired stream.
	 */
	async function cxResolveSource() {
		try {
			if ( ! cx.url ) {
				const discovered = await cxDiscover();
				if ( ! discovered ) return null; // no embed known for this title — normal playback
				cx.url = discovered;
				cxAutoUrl = true;
			}
			// Follow up to 2 extra hops (HTTP redirects are handled inside cxLoadPage).
			let pageUrl = cx.url, finalUrl = cx.url, found = null;
			for ( let hop = 0; hop < 3; hop++ ) {
				const page = await cxLoadPage( pageUrl );
				finalUrl = page.finalUrl || pageUrl;
				found = cxExtract( page.text, finalUrl );
				if ( found.sources.length ) break;
				const next = cxNextHop( page.text, finalUrl );
				if ( ! next || next === pageUrl ) break;
				pageUrl = next;
			}
			if ( ! found || ! found.sources.length ) { cxReportFailure(); return null; }
			// ?subget= lives on the FINAL embed URL (after any redirect); fall back to the one we started with.
			let extra = await cxSubget( finalUrl );
			if ( ! extra.length && finalUrl !== cx.url ) extra = await cxSubget( cx.url );
			const subList = found.subs.slice();
			extra.forEach( ( e ) => { if ( ! subList.some( ( x ) => x.url === e.url ) ) subList.push( e ); } );
			return { url: found.sources[ 0 ], subs: subList };
		} catch ( e ) {
			cxReportFailure();
			return null;
		}
	}

	/** Runs the extraction once. Resolves true when a playable source was added. */
	function runClientExtract() {
		if ( ! cx ) return Promise.resolve( false );
		if ( cxPromise ) return cxPromise;
		cxPromise = ( async () => {
			const r = await cxResolveSource();
			if ( ! r ) return false;
			if ( ! cx.priority ) await restDone; // never jump ahead of the normal sources
			cxAddMirror( r.url, !! cx.priority );
			cxAddSubtitles( r.subs );
			return true;
		} )();
		return cxPromise;
	}

	/**
	 * The Client stream stopped loading (typically its time-limited token expired, or a segment
	 * answered 403). Fetch a fresh link once or twice per page, swap it into the same server slot
	 * and resume from where the viewer was. Returns true when a refresh was started, so the caller
	 * must NOT fall through to the next server yet.
	 */
	function cxTryRefresh() {
		if ( ! cx || ! cx.url || cxRefreshing || cxRefreshCount >= 2 ) return false;
		const idx = mirrors.indexOf( cxMirrorUrl );
		if ( idx === -1 || idx !== mirrorIndex ) return false;

		cxRefreshCount++;
		cxRefreshing = true;
		const resumeAt   = video.currentTime || 0;
		const wasPlaying = ! video.paused;
		setStatus( 'Refreshing stream…' );

		cxResolveSource().then( ( r ) => {
			cxRefreshing = false;
			if ( ! r ) {
				cxRefreshCount = 2; // don't loop on a dead embed
				setProbeState( idx, 'fail' );
				mirrors.splice( idx, 1 ); mirrorLabels.splice( idx, 1 ); mirrorDirectPlay.splice( idx, 1 );
				cxMirrorUrl = '';
				buildMirrorMenu();
				if ( idx < mirrors.length ) playMirror( idx ); else tryNextMirror();
				return;
			}
			const fresh = cx.proxyMedia ? cxProxyUrl( r.url ) : r.url;
			moveExtra( mirrors[ idx ], fresh );
			mirrors[ idx ] = fresh;
			mirrorDirectPlay[ idx ] = isDirectPlayUrl( r.url );
			cxMirrorUrl = fresh;
			playAfterLoad = wasPlaying;
			const resume = () => {
				video.removeEventListener( 'loadedmetadata', resume );
				if ( resumeAt > 1 ) { try { video.currentTime = resumeAt; } catch ( e ) { /* ignore */ } }
				if ( wasPlaying ) video.play().catch( () => {} );
			};
			video.addEventListener( 'loadedmetadata', resume );
			attachHls( fresh, mirrorDirectPlay[ idx ] );
		} );
		return true;
	}

	/* ─────────────────────────────────────────────────────────────────────
	 * Direct API Source — FStream → Client Extract → "Direct API" tab.
	 *
	 * Config: FSTREAM_PLAYER_SETTINGS.directExtract = { auto, priority, label, subSuffix, gate }.
	 * For resolver APIs that hand back a DIRECT stream source instead of an embed page, e.g.
	 *   { status:'client', clientResolve:{ gate:'opaque-origin', url:'https://cno.to/api/s/21/movie/131634?v=3' } }
	 * The server remembers that URL (GET /cxd); on Play the VISITOR'S browser fetches it — from an
	 * opaque-origin sandboxed iframe when gate = 'opaque-origin' — reads the HLS/MP4 source and
	 * subtitles from the response and adds them as its own server (own label, own priority).
	 * Fully separate from Client Embed Source state; failures are silent.
	 * ──────────────────────────────────────────────────────────────────── */
	const dx = ( settings.directExtract && ( settings.directExtract.source || settings.directExtract.subs ) ) ? settings.directExtract : null;
	const dxSource = !! ( dx && dx.source ); // video source on (subtitles may be on without it)
	if ( dx && customDirectFirst ) dx.priority = false; // custom MP4/M3U8 owns slot #1
	const DX_LABEL = ( dx && dx.label ) || 'Direct Server';
	// Troubleshooting: add ?fsdebug=1 to the page URL (or run localStorage.fsdebug='1' once) and open the browser console.
	const fsDbg = ( () => { try { return /[?&]fsdebug=1/.test( location.search ) || localStorage.getItem( 'fsdebug' ) === '1'; } catch ( e ) { return false; } } )();
	const dxLog = ( ...a ) => { if ( fsDbg ) console.info( '[FStream]', ...a ); };
	const sleep = ( ms ) => new Promise( ( r ) => setTimeout( r, ms ) );
	/** Priority sources must never hold the player's start-up hostage: after `ms` the normal servers go ahead (a late source is still added to the menu). */
	let priCapExpired = false; // once true, late sources are appended (never inserted in front of what is already playing)
	const capPriority = ( p, ms ) => Promise.race( [ p, new Promise( ( r ) => setTimeout( () => { priCapExpired = true; r( false ); }, ms ) ) ] );
	const mirrorAlt = new Map(); // url → automatic fallback URL (Multi-audio / VidSync R2 fallbackProxyUrl), used once if the URL fails
	const manualOnlyUrls = new Set(); // mirrors that are picked by hand only — automatic fail-over skips them (e.g. other-language dubs)
	let dxInfo = null;               // { url, gate, subs[], direct } from the server
	let dxMirrorAdded = false;
	let dxMirrorUrl = '';
	let dxRefreshCount = 0;
	let dxRefreshing = false;
	let dxPromise = null;
	let dxMode = 'direct';           // 'opaque' → every playlist/segment request goes through the sandbox bridge (see DxLoader)
	let dxMasterAt = 0;              // when dxMasterText was fetched
	let dxMasterText = '';           // master playlist already fetched during resolve — served once to hls.js, not fetched twice
	let dxBridge = null;             // { frame, ready, pending, seq } — the one hidden opaque-origin iframe

	/** Plain fetch from the page; resolves { text, finalUrl }. */
	function dxFetchDirect( url, ms ) {
		const ctl = new AbortController();
		const timer = setTimeout( () => ctl.abort(), ms );
		return fetch( url, { signal: ctl.signal, credentials: 'omit', headers: { Accept: 'application/json, text/plain, */*' } } )
			.then( ( r ) => {
				if ( ! r.ok ) throw new Error( 'HTTP ' + r.status );
				return r.text().then( ( text ) => ( { text, finalUrl: r.url || url } ) );
			} )
			.finally( () => clearTimeout( timer ) );
	}

	/** Same request, made from a sandboxed iframe without allow-same-origin → the request carries Origin: null. */
	function dxFetchOpaque( url, ms ) {
		return new Promise( ( resolve, reject ) => {
			const id = 'dx' + Math.random().toString( 36 ).slice( 2 );
			const frame = document.createElement( 'iframe' );
			frame.setAttribute( 'sandbox', 'allow-scripts' );
			frame.setAttribute( 'aria-hidden', 'true' );
			frame.tabIndex = -1;
			frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';
			let timer = null;
			const done = ( err, val ) => {
				clearTimeout( timer );
				window.removeEventListener( 'message', onMsg );
				if ( frame.parentNode ) frame.parentNode.removeChild( frame );
				if ( err ) reject( err ); else resolve( val );
			};
			const onMsg = ( e ) => {
				if ( e.source !== frame.contentWindow ) return;
				const d = e.data;
				if ( ! d || d.id !== id ) return;
				if ( d.ok ) done( null, { text: String( d.text || '' ), finalUrl: d.finalUrl || url } );
				else done( new Error( d.err || 'failed' ) );
			};
			timer = setTimeout( () => done( new Error( 'timeout' ) ), ms );
			window.addEventListener( 'message', onMsg );
			const lit = ( v ) => JSON.stringify( v ).replace( /</g, '\\u003c' );
			frame.srcdoc = '<script>(async()=>{var id=' + lit( id ) + ',u=' + lit( url ) + ';try{var r=await fetch(u,{credentials:"omit",headers:{Accept:"application/json, text/plain, */*"}});var t=await r.text();parent.postMessage({id:id,ok:r.ok,text:t,finalUrl:r.url,err:"HTTP "+r.status},"*")}catch(e){parent.postMessage({id:id,ok:false,err:String(e)},"*")}})()<\/script>';
			( document.body || document.documentElement ).appendChild( frame );
		} );
	}

	/** 'opaque' | 'direct' — the admin's setting wins, otherwise the API's gate value decides. */
	function dxEffectiveMode( gate ) {
		if ( dx.gate && dx.gate !== 'auto' ) return dx.gate === 'opaque' ? 'opaque' : 'direct';
		return /opaque/i.test( gate || '' ) ? 'opaque' : 'direct';
	}

	/** Fetches the source URL the way the API's gate asks for; the other method is the fallback. */
	function dxFetchSource( url, gate ) {
		const opaque = dxEffectiveMode( gate ) === 'opaque';
		const first  = opaque ? dxFetchOpaque : dxFetchDirect;
		const second = opaque ? dxFetchDirect : dxFetchOpaque;
		return first( url, 10000 ).catch( () => second( url, 10000 ) );
	}

	/**
	 * One hidden, script-only sandboxed iframe (no allow-same-origin → Origin: null). It does the actual
	 * network requests for hls.js (see DxLoader) and hands the bytes back with postMessage. This is what
	 * the "opaque-origin" gate needs: the stream host refuses a normal site origin (403, no CORS header)
	 * on playlists AND segments, not just on the first URL.
	 */
	function dxGetBridge() {
		if ( dxBridge ) return dxBridge;
		const frame = document.createElement( 'iframe' );
		frame.setAttribute( 'sandbox', 'allow-scripts' );
		frame.setAttribute( 'aria-hidden', 'true' );
		frame.tabIndex = -1;
		frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';
		const pending = new Map();
		let readyResolve = null;
		const ready = new Promise( ( r ) => { readyResolve = r; } );
		window.addEventListener( 'message', ( e ) => {
			if ( e.source !== frame.contentWindow ) return;
			const d = e.data;
			if ( ! d ) return;
			if ( d.t === 'ready' ) { readyResolve(); return; }
			if ( d.t === 'r' ) { const cb = pending.get( d.id ); if ( cb ) cb( d ); }
		} );
		frame.srcdoc = [
			'<script>',
			'var ctl={};',
			'addEventListener("message",function(e){var m=e.data;if(!m)return;',
			'if(m.t==="a"){if(ctl[m.id])ctl[m.id].abort();return}',
			'if(m.t!=="f")return;',
			'var c=new AbortController();ctl[m.id]=c;var h={};if(m.range)h.Range=m.range;',
			'fetch(m.url,{credentials:"omit",referrerPolicy:"no-referrer",headers:h,signal:c.signal})',
			'.then(function(r){return r.arrayBuffer().then(function(b){delete ctl[m.id];',
			'parent.postMessage({t:"r",id:m.id,ok:r.ok,status:r.status,url:r.url,buf:b},"*",[b])})})',
			'.catch(function(x){delete ctl[m.id];parent.postMessage({t:"r",id:m.id,ok:false,status:0,err:String(x)},"*")})});',
			'parent.postMessage({t:"ready"},"*");',
			'<\/script>',
		].join( '' );
		( document.body || document.documentElement ).appendChild( frame );
		dxBridge = { frame, ready, pending, seq: 0 };
		return dxBridge;
	}

	/** One request through the bridge. onDone gets { ok, status, url, buf, err } or { timeout:true }. Returns { abort }. */
	function dxBridgeFetch( url, range, ms, onDone ) {
		const b = dxGetBridge();
		const id = ++b.seq;
		let finished = false;
		let timer = null;
		const finish = ( d ) => {
			if ( finished ) return;
			finished = true;
			clearTimeout( timer );
			b.pending.delete( id );
			onDone( d );
		};
		timer = setTimeout( () => { try { b.frame.contentWindow.postMessage( { t: 'a', id }, '*' ); } catch ( e ) { /* ignore */ } finish( { timeout: true } ); }, ms );
		b.pending.set( id, finish );
		b.ready.then( () => {
			if ( finished ) return;
			try { b.frame.contentWindow.postMessage( { t: 'f', id, url, range }, '*' ); } catch ( e ) { finish( { ok: false, status: 0, err: String( e ) } ); }
		} );
		return {
			abort() {
				if ( finished ) return;
				finished = true;
				clearTimeout( timer );
				b.pending.delete( id );
				try { b.frame.contentWindow.postMessage( { t: 'a', id }, '*' ); } catch ( e ) { /* ignore */ }
			},
		};
	}

	/** hls.js (v1) loader that performs every request from the opaque-origin bridge. */
	function dxMakeLoader() {
		const newStats = () => ( {
			aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
			loading: { start: 0, first: 0, end: 0 }, parsing: { start: 0, end: 0 }, buffering: { start: 0, first: 0, end: 0 },
		} );
		return class DxLoader {
			constructor() { this.ctx = null; this.req = null; this.stats = newStats(); }
			get context() { return this.ctx; }
			abort() {
				if ( this.req ) { this.req.abort(); this.req = null; }
				if ( ! this.stats.loading.end ) this.stats.aborted = true;
			}
			destroy() { this.abort(); this.ctx = null; }
			load( context, config, callbacks ) {
				this.ctx = context;
				const st = this.stats;
				st.loading.start = performance.now();

				// The master playlist was already fetched while resolving the source — hand it over once.
				// Only if it is fresh (stream tokens are short-lived) — an older copy is simply fetched again.
				if ( dxMasterText && dxInfo && context.url === dxInfo.url && Date.now() - dxMasterAt < 45000 ) {
					const t = dxMasterText;
					dxMasterText = '';
					// Deliver ASYNC: hls.js calls load() from inside loadSource(), BEFORE attachMedia(). An instant
					// answer makes it parse the manifest with no media attached and it then never starts fetching
					// segments (the "stuck on Checking until you click again" bug). A real network reply is always later.
					setTimeout( () => {
						if ( st.aborted || this.ctx !== context ) return;
						st.loading.first = st.loading.end = performance.now();
						st.loaded = st.total = t.length;
						callbacks.onSuccess( { url: context.url, data: t }, st, context, null );
					}, 30 );
					return;
				}
				dxMasterText = '';

				const range = ( typeof context.rangeStart === 'number' && context.rangeEnd )
					? `bytes=${ context.rangeStart }-${ context.rangeEnd - 1 }` : '';
				const ms = ( config && config.loadPolicy && config.loadPolicy.maxLoadTimeMs ) || 30000;
				this.req = dxBridgeFetch( context.url, range, ms, ( d ) => {
					this.req = null;
					if ( d.timeout ) { callbacks.onTimeout( st, context, null ); return; }
					if ( ! d.ok ) { callbacks.onError( { code: d.status || 0, text: d.err || ( 'HTTP ' + d.status ) }, context, null, st ); return; }
					st.loading.first = st.loading.end = performance.now();
					st.loaded = st.total = d.buf.byteLength;
					const data = context.responseType === 'arraybuffer' ? d.buf : new TextDecoder().decode( d.buf );
					callbacks.onSuccess( { url: d.url || context.url, data }, st, context, null );
				} );
			}
		};
	}

	/** Turns a URL-ish string into an absolute http(s) URL, or ''. */
	function dxUrl( v, base ) {
		if ( typeof v !== 'string' ) return '';
		const s = cxUnesc( v.trim() );
		if ( ! s || s.length > 2048 || /\s/.test( s ) ) return '';
		if ( /^https?:\/\//i.test( s ) ) return s;
		if ( /^\/\//.test( s ) || /^\/[^\/]/.test( s ) /* \/ escaped inside the class — some JS minifiers (LiteSpeed's) mis-read a bare / there */ || /\.(m3u8|mp4|webm|vtt|srt)(\?|#|$)/i.test( s ) ) return cxAbs( s, base );
		return '';
	}

	/** Pulls HLS/MP4 sources + subtitle tracks out of a JSON (or HTML/JS) response. */
	function dxParse( text, base ) {
		let data = null;
		try { data = JSON.parse( text ); } catch ( e ) { /* not JSON */ }
		if ( data === null ) return cxExtract( text, base ); // HTML / JS page — reuse the embed extractor

		const media = /\.(m3u8|mp4|webm)(\?|#|$)/i, sub = /\.(vtt|srt)(\?|#|$)/i;
		const SRC_KEYS = /^(hls|m3u8|playlist|stream|streamurl|source|src|file|url|link|video|master)$/i;
		const srcs = [], loose = [], subs = [];
		const add = ( arr, u ) => { if ( u && arr.indexOf( u ) === -1 ) arr.push( u ); };
		const addSub = ( u, label, def ) => { if ( u && ! subs.some( ( s ) => s.url === u ) ) subs.push( { url: u, label: label || 'Subtitle', def: !! def } ); };

		( function walk( node, key, inSubs ) {
			if ( typeof node === 'string' ) {
				const u = dxUrl( node, base );
				if ( ! u ) return;
				if ( sub.test( u ) || inSubs ) { if ( ! /\.(jpe?g|png|webp|gif)(\?|#|$)/i.test( u ) ) addSub( u, '', false ); return; }
				if ( media.test( u ) ) add( srcs, u );
				else if ( SRC_KEYS.test( key || '' ) && /^https?:/i.test( u ) && ! /\.(jpe?g|png|webp|gif|svg|json|html?)(\?|#|$)/i.test( u ) ) add( loose, u );
				return;
			}
			if ( Array.isArray( node ) ) { node.forEach( ( n ) => walk( n, key, inSubs ) ); return; }
			if ( ! node || typeof node !== 'object' ) return;
			const subsHere = inSubs || /^(subtitles?|captions?|tracks?|subs)$/i.test( key || '' );
			const u = dxUrl( node.file || node.url || node.src || node.link || '', base );
			if ( u && ( subsHere || sub.test( u ) || /^(captions?|subtitles?)$/i.test( String( node.kind || '' ) ) ) ) {
				addSub( u, String( node.label || node.lang || node.language || node.name || '' ), node.default );
				return;
			}
			Object.keys( node ).forEach( ( k ) => walk( node[ k ], k, subsHere ) );
		}( data, '', false ) );

		const list = srcs.length ? srcs : loose;
		list.sort( ( a, b ) => ( /\.m3u8/i.test( b ) ? 1 : 0 ) - ( /\.m3u8/i.test( a ) ? 1 : 0 ) ); // HLS first
		return { sources: list, subs };
	}

	function dxAddSubtitles( list ) {
		const fresh = ( list || [] )
			.filter( ( s ) => s && s.url && ! subtitles.some( ( e ) => e.remoteUrl === s.url ) )
			.map( ( s ) => {
				const label = String( s.label || 'Subtitle' );
				return { lang: cxLang( label ), label: label + ( dx.subSuffix ? ' ' + dx.subSuffix : '' ), url: s.url, remoteUrl: s.url, format: 'vtt', remote: true };
			} );
		if ( fresh.length ) cxApplySubtitleList( subtitles.concat( fresh ) );
	}

	/** Subtitle API tracks (listed + served by our own server — see /cxd?subs=1 and ?sub=<id>). Silent on any failure. */
	function dxLoadSubs() {
		const hdr = { 'X-WP-Nonce': cfg.nonce };
		const q = buildStreamQuery();
		return fetch( `${cfg.restUrl}cxd?${q}&subs=1`, { headers: hdr } )
			.then( ( r ) => ( r.ok ? r.json() : {} ) )
			.then( ( d ) => {
				const fetcher = ( u ) => fetch( u, { headers: hdr } ).then( ( r ) => { if ( ! r.ok ) throw new Error( 'HTTP ' + r.status ); return r.text(); } );
				const fresh = ( Array.isArray( d.subs ) ? d.subs : [] )
					.filter( ( s ) => s && s.id )
					.map( ( s ) => {
						const url = `${cfg.restUrl}cxd?${q}&sub=${ encodeURIComponent( s.id ) }`;
						const label = String( s.label || 'Subtitle' );
						return { lang: s.lang || cxLang( label ), label: label + ( dx.subSuffix ? ' ' + dx.subSuffix : '' ), url, remoteUrl: url, format: 'vtt', remote: true, fetcher };
					} )
					.filter( ( s ) => ! subtitles.some( ( e ) => e.remoteUrl === s.remoteUrl ) );
				if ( fresh.length ) cxApplySubtitleList( subtitles.concat( fresh ) );
			} )
			.catch( () => {} );
	}

	function dxAddMirror( url, atFront ) {
		if ( dxMirrorAdded ) return;
		dxMirrorAdded = true;
		dxMirrorUrl = url;
		let label = DX_LABEL;
		if ( mirrorLabels.indexOf( label ) !== -1 ) label += ' 2'; // labels must stay unique
		const direct = isDirectPlayUrl( url );
		if ( atFront ) {
			mirrors.unshift( url ); mirrorLabels.unshift( label ); mirrorDirectPlay.unshift( direct );
		} else {
			mirrors.push( url ); mirrorLabels.push( label ); mirrorDirectPlay.push( direct );
		}
		regExtra( url, 10, 0, !! atFront ); // Direct API
		buildMirrorMenu();
		highlightActiveMirror();
	}

	function dxAsk( failed ) {
		const ctl = new AbortController();
		const timer = setTimeout( () => ctl.abort(), 14000 ); // cold titles make the server ask the resolver first
		return fetch( `${cfg.restUrl}cxd?${buildStreamQuery()}${failed ? '&failed=1' : ''}`, { headers: { 'X-WP-Nonce': cfg.nonce }, signal: ctl.signal } )
			.then( ( r ) => ( r.ok ? r.json() : {} ) )
			.catch( () => ( {} ) )
			.finally( () => clearTimeout( timer ) );
	}

	/** Returns { url, subs } or null (silently). Reused for the first run and for refreshing an expired stream. */
	async function dxResolveSource() {
		try {
			if ( ! dxInfo ) {
				let d = await dxAsk( false );
				for ( let i = 0; i < 3 && d && d.retry && ! d.url && ! d.direct; i++ ) { // resolver busy / hiccup — ask again shortly
					dxLog( 'Direct API: resolver busy or errored, retrying…' );
					await sleep( 3000 );
					d = await dxAsk( false );
				}
				if ( ! d || ( ! d.url && ! d.direct ) ) { dxLog( 'Direct API: the resolver has nothing for this title' ); return null; }
				dxInfo = d;
				dxLog( 'Direct API: source URL', dxInfo.url || dxInfo.direct, 'gate:', dxInfo.gate );
			}
			const apiSubs = Array.isArray( dxInfo.subs ) ? dxInfo.subs : [];
			if ( ! dxInfo.url ) {
				return dxInfo.direct ? { url: dxInfo.direct, subs: apiSubs } : null;
			}
			dxMode = dxEffectiveMode( dxInfo.gate );
			const page = await dxFetchSource( dxInfo.url, dxInfo.gate );
			// The URL itself answers with an HLS playlist (e.g. cno.to/api/s/21/movie/55?v=3): play THAT URL so
			// hls.js keeps the whole master playlist (all qualities) instead of one pre-picked variant.
			if ( /^\s*#EXTM3U/.test( page.text ) ) {
				dxMasterText = page.text;
				dxMasterAt = Date.now();
				return { url: dxInfo.url, subs: apiSubs };
			}
			const found = dxParse( page.text, page.finalUrl || dxInfo.url );
			if ( ! found || ! found.sources.length ) {
				dxLog( 'Direct API: the source URL answered but contained no stream — first 200 chars:', String( page.text ).slice( 0, 200 ) );
				dxAsk( true );
				return null;
			}
			const subList = apiSubs.slice();
			found.subs.forEach( ( e ) => { if ( ! subList.some( ( x ) => x.url === e.url ) ) subList.push( e ); } );
			return { url: found.sources[ 0 ], subs: subList };
		} catch ( e ) {
			dxLog( 'Direct API: could not fetch the source URL —', e && e.message ? e.message : e );
			dxAsk( true );
			return null;
		}
	}

	function runDirectExtract() {
		if ( ! dxSource ) return Promise.resolve( false );
		if ( dxPromise ) return dxPromise;
		dxPromise = ( async () => {
			const r = await dxResolveSource();
			if ( ! r ) return false;
			if ( ! dx.priority ) await restDone; // never jump ahead of the normal sources
			dxAddMirror( r.url, !! dx.priority && ! priCapExpired );
			dxAddSubtitles( r.subs );
			return true;
		} )();
		return dxPromise;
	}

	/** The Direct stream stopped loading (token expired / 403): fetch a fresh link in place, like cxTryRefresh(). */
	function dxTryRefresh() {
		if ( ! dx || ! dxMirrorUrl || dxRefreshing || dxRefreshCount >= 2 ) return false;
		const idx = mirrors.indexOf( dxMirrorUrl );
		if ( idx === -1 || idx !== mirrorIndex ) return false;

		dxRefreshCount++;
		dxRefreshing = true;
		const resumeAt   = video.currentTime || 0;
		const wasPlaying = ! video.paused;
		setStatus( 'Refreshing stream…' );

		dxResolveSource().then( ( r ) => {
			dxRefreshing = false;
			if ( ! r ) {
				dxRefreshCount = 2; // don't loop on a dead source
				setProbeState( idx, 'fail' );
				mirrors.splice( idx, 1 ); mirrorLabels.splice( idx, 1 ); mirrorDirectPlay.splice( idx, 1 );
				dxMirrorUrl = '';
				buildMirrorMenu();
				if ( idx < mirrors.length ) playMirror( idx ); else tryNextMirror();
				return;
			}
			moveExtra( mirrors[ idx ], r.url );
			mirrors[ idx ] = r.url;
			mirrorDirectPlay[ idx ] = isDirectPlayUrl( r.url );
			dxMirrorUrl = r.url;
			playAfterLoad = wasPlaying;
			const resume = () => {
				video.removeEventListener( 'loadedmetadata', resume );
				if ( resumeAt > 1 ) { try { video.currentTime = resumeAt; } catch ( e ) { /* ignore */ } }
				if ( wasPlaying ) video.play().catch( () => {} );
			};
			video.addEventListener( 'loadedmetadata', resume );
			attachHls( r.url, mirrorDirectPlay[ idx ] );
		} );
		return true;
	}

	/* ─────────────────────────────────────────────────────────────────────
	 * Stream API Source — FStream → Client Extract → "Stream API" tab.
	 *
	 * Config: FSTREAM_PLAYER_SETTINGS.directStream = { source, priority, label }.
	 * A resolver API that answers with a READY HLS URL (e.g. …/direct/robin/movie/{id} → { status:'ready', url:'…/master.m3u8' }).
	 * The server looks it up once and remembers it (GET /cxd?src=stream); here it is simply added as its own server
	 * (own label, own priority) and played by the normal HLS engine — no gate, no proxy. Its subtitles are listed
	 * and served by our own server (/cxd?sub=<id>). Separate from Client Embed / Direct API state; failures are silent.
	 * ──────────────────────────────────────────────────────────────────── */
	const sx = ( settings.directStream && settings.directStream.source ) ? settings.directStream : null;
	if ( sx && customDirectFirst ) sx.priority = false; // custom MP4/M3U8 owns slot #1
	const SX_LABEL = ( sx && sx.label ) || 'Stream Server';
	let sxPromise = null;

	function sxAddSubs( list, q, hdr ) {
		const suffix = ( settings.directExtract && settings.directExtract.subSuffix ) || '';
		const fetcher = ( u ) => fetch( u, { headers: hdr } ).then( ( r ) => { if ( ! r.ok ) throw new Error( 'HTTP ' + r.status ); return r.text(); } );
		const used = {};
		subtitles.forEach( ( e ) => { used[ e.label ] = ( used[ e.label ] || 0 ) + 1; } );
		const fresh = ( Array.isArray( list ) ? list : [] )
			.filter( ( s ) => s && s.id )
			.map( ( s ) => {
				const url = `${cfg.restUrl}cxd?${q}&sub=${ encodeURIComponent( s.id ) }`;
				let label = String( s.label || 'Subtitle' ) + ( suffix ? ' ' + suffix : '' );
				used[ label ] = ( used[ label ] || 0 ) + 1;
				if ( used[ label ] > 1 ) label += ' #' + used[ label ]; // keep every variant selectable
				return { lang: s.lang || cxLang( label ), label, url, remoteUrl: url, format: 'vtt', remote: true, fetcher };
			} )
			.filter( ( s ) => ! subtitles.some( ( e ) => e.remoteUrl === s.remoteUrl ) );
		if ( fresh.length ) cxApplySubtitleList( subtitles.concat( fresh ) );
	}

	function runStreamApi() {
		if ( ! sx ) return Promise.resolve( false );
		if ( sxPromise ) return sxPromise;
		sxPromise = ( async () => {
			try {
				const hdr = { 'X-WP-Nonce': cfg.nonce };
				const q = buildStreamQuery();
				const ctl = new AbortController();
				const timer = setTimeout( () => ctl.abort(), 14000 );
				const ask = () => fetch( `${cfg.restUrl}cxd?${q}&src=stream`, { headers: hdr, signal: ctl.signal } ).then( ( r ) => ( r.ok ? r.json() : {} ) );
				let d = await ask().finally( () => clearTimeout( timer ) );
				for ( let i = 0; i < 2 && d && d.retry && ! d.url; i++ ) { // resolver busy / hiccup — ask again shortly
					dxLog( 'Stream API: resolver busy or errored, retrying…' );
					await sleep( 3000 );
					d = await fetch( `${cfg.restUrl}cxd?${q}&src=stream`, { headers: hdr } ).then( ( r ) => ( r.ok ? r.json() : {} ) );
				}
				if ( ! d || ! d.url ) { dxLog( 'Stream API: the resolver has nothing for this title' ); return false; }
				if ( mirrors.indexOf( d.url ) !== -1 ) return false;
				if ( ! sx.priority ) await restDone; // never jump ahead of the normal sources
				let label = SX_LABEL;
				if ( mirrorLabels.indexOf( label ) !== -1 ) label += ' 2'; // labels must stay unique
				const direct = isDirectPlayUrl( d.url );
				if ( sx.priority && ! priCapExpired ) {
					mirrors.unshift( d.url ); mirrorLabels.unshift( label ); mirrorDirectPlay.unshift( direct );
				} else {
					mirrors.push( d.url ); mirrorLabels.push( label ); mirrorDirectPlay.push( direct );
				}
				regExtra( d.url, 20, 0, sx.priority && ! priCapExpired ); // Stream API
				buildMirrorMenu();
				highlightActiveMirror();
				sxAddSubs( d.subs, q, hdr );
				return true;
			} catch ( e ) {
				dxLog( 'Stream API: failed —', e && e.message ? e.message : e );
				return false;
			}
		} )();
		return sxPromise;
	}

	/* ─────────────────────────────────────────────────────────────────────
	 * Multi-audio API Source — FStream → Client Extract → "Multi-audio API" tab.
	 *
	 * Config: FSTREAM_PLAYER_SETTINGS.directMulti = { source, priority, label }.
	 * A resolver API with one ready HLS source per audio language (dubs) + its own subtitles. The server looks the title up
	 * (GET /cxd?src=multi): one source per language, default language first, the rest A–Z. Here each becomes a server named
	 * "<group> · <Language>", shown as a tidy group in the Servers menu. Only the default-language source is used for priority and
	 * automatic fail-over; the other dubs are manual picks (manualOnlyUrls), so a failure never silently changes the audio language.
	 * Subtitles: loaded directly by the browser; if the host blocks that, through our server (/cxd?sub=<id>).
	 * ──────────────────────────────────────────────────────────────────── */
	const mx = ( settings.directMulti && settings.directMulti.source ) ? settings.directMulti : null;
	if ( mx && customDirectFirst ) mx.priority = false; // custom MP4/M3U8 owns slot #1
	const MX_SEP = ' \u00b7 ';
	let mxPromise = null;

	function mxAddSubs( list, q, hdr ) {
		const used = {};
		subtitles.forEach( ( e ) => { used[ e.label ] = ( used[ e.label ] || 0 ) + 1; } );
		const fresh = ( Array.isArray( list ) ? list : [] )
			.filter( ( s ) => s && s.id && s.url )
			.map( ( s ) => {
				const relay = `${cfg.restUrl}cxd?${q}&sub=${ encodeURIComponent( s.id ) }`;
				// Direct first (the host may allow it); otherwise via our server.
				const fetcher = ( u ) => fetch( u, { credentials: 'omit' } )
					.then( ( r ) => { if ( ! r.ok ) throw new Error( 'HTTP ' + r.status ); return r.text(); } )
					.catch( () => fetch( relay, { headers: hdr } ).then( ( r ) => { if ( ! r.ok ) throw new Error( 'HTTP ' + r.status ); return r.text(); } ) );
				let label = String( s.label || 'Subtitle' );
				used[ label ] = ( used[ label ] || 0 ) + 1;
				if ( used[ label ] > 1 ) label += ' #' + used[ label ]; // keep every variant selectable
				return { lang: s.lang || cxLang( label ), label, url: s.url, remoteUrl: s.url, format: s.fmt === 'vtt' ? 'vtt' : 'srt', remote: true, fetcher };
			} )
			.filter( ( s ) => ! subtitles.some( ( e ) => e.remoteUrl === s.remoteUrl ) );
		if ( fresh.length ) cxApplySubtitleList( subtitles.concat( fresh ) );
	}

	function runMultiAudio() {
		if ( ! mx ) return Promise.resolve( false );
		if ( mxPromise ) return mxPromise;
		mxPromise = ( async () => {
			try {
				const hdr = { 'X-WP-Nonce': cfg.nonce };
				const q = buildStreamQuery();
				const ask = ( ms ) => {
					const ctl = new AbortController();
					const timer = setTimeout( () => ctl.abort(), ms );
					return fetch( `${cfg.restUrl}cxd?${q}&src=multi`, { headers: hdr, signal: ctl.signal } )
						.then( ( r ) => ( r.ok ? r.json() : {} ) ).finally( () => clearTimeout( timer ) );
				};
				let d = await ask( 18000 ); // a cold title makes the server ask the resolver first
				for ( let i = 0; i < 2 && d && d.retry && ! ( d.sources && d.sources.length ); i++ ) { // resolver busy / hiccup — ask again shortly
					dxLog( 'Multi-audio API: resolver busy or errored, retrying…' );
					await sleep( 3000 );
					d = await ask( 18000 );
				}
				const srcs = ( d && Array.isArray( d.sources ) ? d.sources : [] ).filter( ( x ) => x && x.url && mirrors.indexOf( x.url ) === -1 );
				if ( ! srcs.length ) { dxLog( 'Multi-audio API: the resolver has no sources for this title' ); return false; }
				if ( ! mx.priority ) await restDone; // never jump ahead of the normal sources

				const base = mx.label || 'Multi Audio';
				const hasPref = !! srcs[ 0 ].pref; // the server puts the default-language source first
				const items = srcs.map( ( x ) => {
					let label = base + MX_SEP + ( x.language || 'Original' ) + ( x.quality && ! /^1080p?$/i.test( x.quality ) ? ' ' + x.quality : '' );
					while ( mirrorLabels.indexOf( label ) !== -1 ) label += ' 2'; // labels must stay unique
					return { url: x.url, label, direct: isDirectPlayUrl( x.url ), alt: x.alt || '' };
				} );
				items.forEach( ( it ) => { if ( it.alt ) mirrorAlt.set( it.url, it.alt ); } );
				// Only the default-language source takes part in automatic fail-over; the rest are manual picks.
				items.forEach( ( it, i ) => { if ( ! ( hasPref && i === 0 ) ) manualOnlyUrls.add( it.url ); } );

				const front = hasPref && mx.priority && ! priCapExpired;
				if ( front ) {
					for ( let i = items.length - 1; i >= 0; i-- ) {
						mirrors.unshift( items[ i ].url ); mirrorLabels.unshift( items[ i ].label ); mirrorDirectPlay.unshift( items[ i ].direct );
					}
				} else {
					items.forEach( ( it ) => { mirrors.push( it.url ); mirrorLabels.push( it.label ); mirrorDirectPlay.push( it.direct ); } );
				}
				items.forEach( ( it, i ) => regExtra( it.url, 50, i, front ) ); // Multi-audio API — the group moves together, default language first
				buildMirrorMenu();
				highlightActiveMirror();
				mxAddSubs( d.subs, q, hdr );
				return front; // only a front-of-queue win counts as "priority succeeded"
			} catch ( e ) {
				dxLog( 'Multi-audio API: failed —', e && e.message ? e.message : e );
				return false;
			}
		} )();
		return mxPromise;
	}

	/* ─────────────────────────────────────────────────────────────────────
	 * Worker Extract — castle / embedwave / vixsrc through the admin's Cloudflare Worker.
	 *
	 * Config: FSTREAM_PLAYER_SETTINGS.workerExtract = { api, worker, workers[], mode, sources[], subs } (inc/worker-extract.php).
	 *
	 * Worker POOL (v2.22.19): any number of fallback Workers. Each call/segment that needs a Worker walks the pool —
	 * random order (spreads the free request quota) or the admin's listed order — and fails over to the next Worker on
	 * HTTP 429 / 5xx / network error (e.g. the free daily request limit). A failing Worker is put on a cooldown
	 * (remembered in localStorage) and only used again as a last resort until it recovers.
	 * Everything runs in the VISITOR'S browser, nothing is stored server-side. DIRECT FIRST, Worker as fallback:
	 *   1. POST {api}/player/api/extract  → master playlist + the provider's own subtitle files. Sent as
	 *                                       text/plain so the browser needs no CORS preflight. The upstream
	 *                                       refuses Cloudflare Worker IPs but answers visitors' browsers.
	 *                                       If the direct call fails, {worker}/extract is tried.
	 *   2. wxMakeLoader()                 → hls.js loads playlists AND segments directly, and routes only a
	 *                                       host/request that refuses direct access through the Worker
	 *                                       (remembered per tab).
	 *   3. Subtitles join the normal CC menu: grouped by language, English first, labelled per server.
	 *
	 * Priority sources play first — but never ahead of a Pro Server (customDirectFirst turns the flag off,
	 * exactly like Client Extract). Any failure is silent; normal playback is never affected.
	 * ──────────────────────────────────────────────────────────────────── */
	const wx = ( settings.workerExtract
		&& ( settings.workerExtract.api || settings.workerExtract.worker
			|| ( Array.isArray( settings.workerExtract.workers ) && settings.workerExtract.workers.length ) )
		&& Array.isArray( settings.workerExtract.sources ) && settings.workerExtract.sources.length )
		? settings.workerExtract : null;
	const WX_API = wx && wx.api    ? String( wx.api ).replace( /\/+$/, '' )    : ''; // upstream API, called directly
	// Fallback Worker pool (optional). Old configs only carry a single `worker`.
	const WX_WORKERS = ( () => {
		if ( ! wx ) return [];
		const raw = ( Array.isArray( wx.workers ) && wx.workers.length ) ? wx.workers : ( wx.worker ? [ wx.worker ] : [] );
		return raw
			.map( ( w ) => String( w || '' ).replace( /\/+$/, '' ) )
			.filter( ( w, i, a ) => /^https:\/\//i.test( w ) && a.indexOf( w ) === i );
	} )();
	const WX_RANDOM    = !! wx && wx.mode !== 'ordered'; // random start order (default) or the admin's listed order
	const WX_MAX_TRIES = 3;                              // Workers tried per call before giving up (bounds the wait)
	const wxOwned = new Set(); // playlist URLs of our mirrors → get the direct-first loader
	const WX_PRIORITY_WAIT_MS = 14000; // priority sources that are slower than this are added behind the normal servers
	const wxSources  = wx ? wx.sources.map( ( s ) => Object.assign( {}, s, { priority: !! s.priority && ! customDirectFirst } ) ) : [];
	const wxPriority = wxSources.filter( ( s ) => s.priority );
	const wxNormal   = wxSources.filter( ( s ) => ! s.priority );
	const wxSubOpts  = ( wx && wx.subs ) || {};
	let wxPhaseOpen    = wxPriority.length > 0; // priority sources may still jump to the front
	let wxPriorityWon  = false;                 // at least one priority source is playing first
	const wxRuns       = { p: null, n: null };  // one run per kind per page load
	const wxEntries    = [];                    // { src, label, url } — the mirrors we added
	const wxSubsSeen   = {};                    // dedupe keys of subtitle tracks already added
	const wxLabelCount = {};                    // "English (Server A)" → how many so far (for "#2")
	let wxLibraryStarted = false;

	const wxSleep = ( ms ) => new Promise( ( r ) => setTimeout( r, ms ) );

	/** { status, data }: status 0 = network error / timeout / blocked (CORS), data = parsed JSON or null. */
	function wxJsonStatus( url, init, ms ) {
		const ctl = new AbortController();
		const timer = setTimeout( () => ctl.abort(), ms );
		return fetch( url, Object.assign( { signal: ctl.signal, credentials: 'omit' }, init || {} ) )
			.then( ( r ) => ( r.ok
				? r.json().then( ( data ) => ( { status: r.status, data } ), () => ( { status: 502, data: null } ) )
				: { status: r.status, data: null } ) )
			.catch( () => ( { status: 0, data: null } ) )
			.finally( () => clearTimeout( timer ) );
	}

	function wxJson( url, init, ms ) {
		return wxJsonStatus( url, init, ms ).then( ( r ) => r.data );
	}

	/* ---------- Worker pool: random / ordered, automatic failover, cooldown ---------- */

	const WX_COOL_KEY = 'fs_wx_cool';
	const wxCool = {}; // worker base → timestamp until which it is skipped (used only as a last resort)
	try {
		const saved = JSON.parse( localStorage.getItem( WX_COOL_KEY ) || '{}' );
		const now = Date.now();
		Object.keys( saved ).forEach( ( k ) => { if ( saved[ k ] > now && WX_WORKERS.indexOf( k ) !== -1 ) wxCool[ k ] = saved[ k ]; } );
	} catch ( e ) { /* storage unavailable (sandboxed iframe) */ }
	function wxCoolSave() {
		try { localStorage.setItem( WX_COOL_KEY, JSON.stringify( wxCool ) ); } catch ( e ) { /* ignore */ }
	}

	/** True when the Worker itself is the problem (limit reached, down, unreachable) — not the request. */
	function wxIsWorkerFault( status ) {
		return ! status || status === 408 || status === 429 || status >= 500;
	}

	/** Puts a Worker on cooldown: 30 min on an explicit 429, 10 min when unreachable/blocked, 3 min on a 5xx. */
	function wxWorkerFail( base, status ) {
		if ( ! base || WX_WORKERS.indexOf( base ) === -1 ) return;
		const min = status === 429 ? 30 : ( ! status ? 10 : 3 );
		wxCool[ base ] = Date.now() + min * 60000;
		wxCoolSave();
	}

	function wxWorkerGood( base ) {
		if ( base && wxCool[ base ] ) { delete wxCool[ base ]; wxCoolSave(); }
	}

	/** Workers to try, best first: healthy ones (shuffled in random mode), then cooling ones, soonest-to-recover first. */
	function wxWorkerOrder( skip ) {
		const now = Date.now();
		const ok = [], cool = [];
		WX_WORKERS.forEach( ( b ) => {
			if ( b === skip ) return;
			( ( wxCool[ b ] || 0 ) > now ? cool : ok ).push( b );
		} );
		if ( WX_RANDOM ) {
			for ( let i = ok.length - 1; i > 0; i-- ) {
				const j = Math.floor( Math.random() * ( i + 1 ) );
				const t = ok[ i ]; ok[ i ] = ok[ j ]; ok[ j ] = t;
			}
		}
		cool.sort( ( a, b ) => wxCool[ a ] - wxCool[ b ] );
		return ok.concat( cool );
	}

	/** Which pool Worker a URL belongs to ('' = none). */
	function wxWorkerOf( url ) {
		const u = String( url || '' );
		for ( let i = 0; i < WX_WORKERS.length; i++ ) {
			if ( u.indexOf( WX_WORKERS[ i ] + '/' ) === 0 ) return WX_WORKERS[ i ];
		}
		return '';
	}

	/** JSON call through the pool: next Worker on 429 / 5xx / network error; a 4xx (bad request) is final. */
	async function wxWorkersJson( path, init, ms ) {
		const tries = wxWorkerOrder().slice( 0, WX_MAX_TRIES );
		for ( let i = 0; i < tries.length; i++ ) {
			const r = await wxJsonStatus( tries[ i ] + path, init, ms );
			if ( r.data ) { wxWorkerGood( tries[ i ] ); return r.data; }
			if ( wxIsWorkerFault( r.status ) || r.status === 200 ) { wxWorkerFail( tries[ i ], r.status === 200 ? 502 : r.status ); continue; }
			return null;
		}
		return null;
	}

	/** Embed page URL for this title, from the admin's template ({tmdb_id} {season} {episode}). */
	function wxTpl( src ) {
		return String( ( type === 'tv' ? src.tv : src.movie ) || '' )
			.replace( /\{tmdb_id\}/g, tmdbId || '' )
			.replace( /\{season\}/g, season || '' )
			.replace( /\{episode\}/g, episode || '' );
	}

	/** One extract call: direct from the browser (text/plain = no preflight), else through the Worker pool. */
	async function wxExtractCall( body ) {
		let data = null;
		if ( WX_API ) data = await wxJson( `${ WX_API }/player/api/extract`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body }, 30000 );
		if ( ! data && WX_WORKERS.length ) data = await wxWorkersJson( '/extract', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }, 30000 );
		return data;
	}

	/** Extracts one source. Handles the "pending, retry shortly" answers. */
	async function wxExtract( src ) {
		const body = JSON.stringify( { url: wxTpl( src ), source: src.id, strictSource: true, waitMs: 5000, nativeHls: false } );
		for ( let attempt = 0; attempt < 4; attempt++ ) {
			const data = await wxExtractCall( body );
			if ( ! data ) return null;
			if ( data.pending ) {
				await wxSleep( Math.max( 2000, Math.min( 15000, data.retryAfterMs || 5000 ) ) );
				continue;
			}
			return ( data.success && Array.isArray( data.found ) && data.found.length ) ? data : null;
		}
		return null;
	}

	/** The playlist must really be HLS before we offer it as a server. */
	async function wxValidate( url, workerBase ) {
		const ctl = new AbortController();
		const timer = setTimeout( () => ctl.abort(), 15000 );
		try {
			const r = await fetch( url, { signal: ctl.signal, credentials: 'omit' } );
			if ( ! r.ok ) {
				if ( workerBase && wxIsWorkerFault( r.status ) ) wxWorkerFail( workerBase, r.status );
				return false;
			}
			const ok = ( await r.text() ).trim().indexOf( '#EXTM3U' ) === 0;
			if ( ok ) wxWorkerGood( workerBase );
			return ok;
		} catch ( e ) {
			if ( workerBase ) wxWorkerFail( workerBase, 0 );
			return false;
		} finally {
			clearTimeout( timer );
		}
	}

	/* ---------- mirrors ---------- */

	function wxAddMirror( src, url ) {
		let label = src.label || 'Server';
		if ( mirrorLabels.indexOf( label ) !== -1 ) label += ' ' + ( wxEntries.length + 2 ); // labels must stay unique
		wxEntries.push( { src, label, url } );
		const front = src.priority && wxPhaseOpen && ! manualPick;
		if ( front ) {
			mirrors.unshift( url ); mirrorLabels.unshift( label ); mirrorDirectPlay.unshift( false );
			wxPriorityWon = true;
		} else {
			mirrors.push( url ); mirrorLabels.push( label ); mirrorDirectPlay.push( false );
		}
		regExtra( url, 30, src.order || 0, front ); // Worker Extract — admin's Order inside the group
		buildMirrorMenu();
		highlightActiveMirror();
	}

	/** Ends the priority window and puts the priority servers at the very front, in the admin's Order. */
	function wxClosePriority() {
		if ( ! wxPhaseOpen ) return;
		wxPhaseOpen = false;
		if ( manualPick ) return;
		const pri = wxEntries
			.filter( ( e ) => e.src.priority && mirrors.indexOf( e.url ) !== -1 )
			.sort( ( a, b ) => a.src.order - b.src.order );
		if ( ! pri.length ) return;
		pri.forEach( ( e ) => {
			const i = mirrors.indexOf( e.url );
			mirrors.splice( i, 1 ); mirrorLabels.splice( i, 1 ); mirrorDirectPlay.splice( i, 1 );
		} );
		for ( let k = pri.length - 1; k >= 0; k-- ) {
			mirrors.unshift( pri[ k ].url ); mirrorLabels.unshift( pri[ k ].label ); mirrorDirectPlay.unshift( false );
		}
		buildMirrorMenu();
		highlightActiveMirror();
	}

	/* ---------- subtitles ---------- */

	const WX_LANG_FIX = { iw: 'he', in: 'id', ji: 'yi', nb: 'no', nn: 'no' };
	const wxLangNames = ( () => { try { return new Intl.DisplayNames( [ 'en' ], { type: 'language' } ); } catch ( e ) { return null; } } )();

	// The upstream API sometimes mislabels a track (e.g. Arabic tagged "Albanian"), so the name comes from the language code.
	function wxLangName( code, fallback ) {
		const c = WX_LANG_FIX[ code ] || code;
		try {
			const n = wxLangNames && c && wxLangNames.of( c );
			if ( n && n !== c ) return n;
		} catch ( e ) { /* invalid code → fallback */ }
		return fallback || code || 'Subtitle';
	}

	/** File name of a track plus qualifiers read from it ("forced narrative", "[CC]", "SDH"). */
	function wxSubInfo( url ) {
		let name = '';
		try { name = decodeURIComponent( String( url ).split( '?' )[ 0 ].split( '/' ).pop() ); } catch ( e ) { name = String( url ); }
		const tags = [];
		if ( /forced/i.test( name ) ) tags.push( 'Forced' );
		if ( /\bsdh\b|\[cc\]|\(cc\)/i.test( name ) ) tags.push( 'CC' );
		return { name, tags };
	}

	// Direct first (the upstream and its CDNs allow CORS on subtitle files); the Worker only if that fails.
	function wxFetchSub( u ) {
		const abs = /^https?:/i.test( u ) ? u : ( WX_API ? WX_API + u : '' );
		const viaWorker = async () => {
			const tries = wxWorkerOrder().slice( 0, WX_MAX_TRIES );
			let lastErr = new Error( 'no fallback' );
			for ( let i = 0; i < tries.length; i++ ) {
				try {
					const text = await cxFetchWithTimeout( `${ tries[ i ] }/?url=${ encodeURIComponent( u ) }`, 12000 );
					wxWorkerGood( tries[ i ] );
					return text;
				} catch ( e ) {
					lastErr = e;
					const m = /^HTTP (\d+)/.exec( ( e && e.message ) || '' );
					const status = m ? parseInt( m[ 1 ], 10 ) : 0;
					if ( ! wxIsWorkerFault( status ) ) throw e; // the file itself is missing — another Worker will not help
					wxWorkerFail( tries[ i ], status );
				}
			}
			throw lastErr;
		};
		return abs ? cxFetchWithTimeout( abs, 8000 ).catch( viaWorker ) : viaWorker();
	}

	/**
	 * Adds tracks to the CC menu. Labels keep the language name FIRST and put qualifiers in
	 * parentheses — "English (Server A)", "French (Forced · Server A)", "English (Server A · Alt)" —
	 * which is what the menu's language grouping reads. Library tracks (isLibrary) rank after the
	 * provider's own tracks, because those are timed to the video.
	 */
	function wxAddSubs( src, list, isLibrary ) {
		if ( ! wxSubOpts.enabled ) return;
		const fresh = [];
		list.forEach( ( s ) => {
			const u = s && s.url;
			if ( ! u ) return;
			const code = String( s.code || s.lang || '' ).toLowerCase();
			const info = wxSubInfo( u );
			const key  = /\.(vtt|srt)$/i.test( info.name ) ? `${ code }|${ info.name.toLowerCase() }` : u; // mirrors of one file collapse
			if ( wxSubsSeen[ key ] ) return;
			wxSubsSeen[ key ] = true;

			const parts = info.tags.slice();
			if ( wxSubOpts.tag ) parts.push( src.label );
			if ( isLibrary ) parts.push( 'Alt' );
			const base = wxLangName( code, s.label );
			let label  = parts.length ? `${ base } (${ parts.join( ' · ' ) })` : base;
			const n = wxLabelCount[ label ] = ( wxLabelCount[ label ] || 0 ) + 1;
			if ( n > 1 ) label += ' #' + n;

			fresh.push( {
				lang: WX_LANG_FIX[ code ] || code || 'und', label, url: u, remoteUrl: u,
				format: 'vtt', remote: true, rank: isLibrary ? 1 : 0, fetcher: wxFetchSub,
			} );
		} );
		if ( fresh.length ) cxApplySubtitleList( subtitles.concat( fresh ) );
	}

	/** Extra tracks from the Worker's subtitle library — fetched once per page, after a first source works. */
	function wxLoadLibrary( src ) {
		if ( wxLibraryStarted || ! wxSubOpts.enabled || ! wxSubOpts.library ) return;
		wxLibraryStarted = true;
		( async () => {
			const qs = new URLSearchParams( { type, tmdb: tmdbId } );
			if ( type === 'tv' ) { qs.set( 'season', season ); qs.set( 'episode', episode ); }
			for ( let i = 0; i < 3; i++ ) {
				const q  = qs.toString();
				const sd = ( WX_API ? await wxJson( `${ WX_API }/player/api/subtitles/library?${ q }`, null, 12000 ) : null )
					|| ( WX_WORKERS.length ? await wxWorkersJson( `/subtitles?${ q }`, null, 12000 ) : null );
				if ( ! sd ) return;
				if ( sd.success && ! sd.pending ) {
					wxAddSubs( src, ( sd.found || [] ).filter( ( f ) => f && f.url ), true );
					return;
				}
				if ( ! sd.pending ) return;
				await wxSleep( Math.max( 1500, Math.min( 8000, sd.retryAfterMs || 3000 ) ) );
			}
		} )();
	}

	/* ---------- one source, end to end ---------- */

	async function wxRunSource( src ) {
		const data = await wxExtract( src );
		if ( ! data ) return false;
		const master = data.found.find( ( f ) => f.type === 'master' )
			|| data.found.find( ( f ) => f.type !== 'subtitle' && f.type !== 'media' && f.url );
		if ( ! master || ! master.url ) return false;

		// The master playlist: direct from the browser first, through the Worker only if that fails.
		const rel    = master.url;
		const direct = /^https?:/i.test( rel ) ? rel : ( WX_API ? WX_API + rel : '' );
		let url = '';
		if ( direct && await wxValidate( direct, '' ) ) url = direct;
		else {
			// Direct was refused: walk the Worker pool until one serves a real HLS playlist.
			const tries = wxWorkerOrder().slice( 0, WX_MAX_TRIES );
			for ( let i = 0; i < tries.length && ! url; i++ ) {
				const viaW = `${ tries[ i ] }/?url=${ encodeURIComponent( rel ) }&direct=1`;
				if ( await wxValidate( viaW, tries[ i ] ) ) url = viaW;
			}
		}
		if ( ! url ) return false;
		wxOwned.add( url );

		// Normal sources wait for the regular servers so they append behind them; a priority source
		// that arrives inside its window goes straight to the front.
		if ( ! ( src.priority && wxPhaseOpen ) ) await restDone;
		wxAddMirror( src, url );
		wxAddSubs( src, data.found.filter( ( f ) => f.type === 'subtitle' ), false );
		wxLoadLibrary( src );
		return true;
	}

	/** Runs all priority (true) or all normal (false) sources once, in parallel. Resolves true when a priority source won. */
	function runWorkerExtract( priority ) {
		if ( ! wx ) return Promise.resolve( false );
		const key = priority ? 'p' : 'n';
		if ( wxRuns[ key ] ) return wxRuns[ key ];
		const runs = ( priority ? wxPriority : wxNormal ).map( ( src ) => wxRunSource( src ).catch( () => false ) );
		if ( priority ) {
			// Playback is never held up longer than WX_PRIORITY_WAIT_MS by a slow source.
			wxRuns[ key ] = Promise.race( [ Promise.all( runs ), wxSleep( WX_PRIORITY_WAIT_MS ) ] )
				.then( () => { wxClosePriority(); return wxPriorityWon; } );
		} else {
			wxRuns[ key ] = Promise.all( runs ).then( ( r ) => r.some( Boolean ) );
		}
		return wxRuns[ key ];
	}

	/* ---------- direct-first segment loader (hls.js) ---------- */

	// Hosts that refused direct access; remembered for this tab so later segments / titles skip the failed try.
	const wxBadHosts = new Set();
	try { JSON.parse( sessionStorage.getItem( 'fs_wx_bad' ) || '[]' ).forEach( ( h ) => wxBadHosts.add( h ) ); } catch ( e ) { /* storage unavailable (sandboxed iframe) */ }
	function wxRememberBad( host ) {
		wxBadHosts.add( host );
		try { sessionStorage.setItem( 'fs_wx_bad', JSON.stringify( Array.from( wxBadHosts ) ) ); } catch ( e ) { /* ignore */ }
	}

	function wxOwns( url ) {
		return wxOwned.has( url ) || !! wxWorkerOf( url );
	}

	/**
	 * Ordered list of URLs to try for one hls.js request: { url, base, direct }.
	 *  - A URL that already points at a pool Worker (a rewritten playlist): that Worker first (unless it is on
	 *    cooldown), then the same path on the other Workers — they all run the same code.
	 *  - Any other URL: direct first (unless its host refused before), then the pool in random / listed order.
	 */
	function wxPlan( url, isFrag, host ) {
		const cur = wxWorkerOf( url );
		if ( cur ) {
			const rest = url.slice( cur.length );
			const others = wxWorkerOrder( cur );
			const bases = ( wxCool[ cur ] || 0 ) > Date.now() ? others.concat( cur ) : [ cur ].concat( others );
			return bases.map( ( b ) => ( { url: b + rest, base: b, direct: false } ) );
		}
		const viaPool = wxWorkerOrder().map( ( b ) => ( {
			url: `${ b }/?url=${ encodeURIComponent( url ) }` + ( isFrag ? '' : '&direct=1' ), // playlists: Worker rewrites only the playlist, segments stay direct
			base: b,
			direct: false,
		} ) );
		return wxBadHosts.has( host ) ? viaPool : [ { url, base: '', direct: true } ].concat( viaPool );
	}

	function wxMakeLoader() {
		const Base = window.Hls.DefaultConfig.loader;
		return class WxLoader {
			constructor( hlsCfg ) { this.cfg = hlsCfg; this.inner = new Base( hlsCfg ); this.stopped = false; }
			get stats() { return this.inner.stats; }
			get context() { return this.inner.context; }
			load( ctx, conf, cb ) {
				// No Worker configured: plain load.
				if ( ! WX_WORKERS.length ) return this.inner.load( ctx, conf, cb );

				let host = '';
				try { host = new URL( ctx.url ).hostname; } catch ( e ) { /* ignore */ }
				const plans = wxPlan( ctx.url, !! ctx.frag, host );
				let i = 0;

				const attempt = () => {
					const plan = plans[ i++ ];
					const last = i >= plans.length;
					const c = plan.url === ctx.url ? ctx : Object.assign( {}, ctx, { url: plan.url } );
					// No hls.js-internal retries until the last candidate, so a refusing host / limited Worker is skipped at once.
					const cf = last ? conf : Object.assign( {}, conf, {
						loadPolicy: Object.assign( {}, conf.loadPolicy, { errorRetry: null, timeoutRetry: null } ),
					} );
					// status: HTTP code, 0 = network error / timeout / blocked. Returns true when the next candidate is tried.
					const failed = ( status ) => {
						if ( plan.direct ) wxRememberBad( host );
						else if ( wxIsWorkerFault( status ) ) wxWorkerFail( plan.base, status );
						else if ( status >= 400 ) return false; // the file itself is refused/missing on a Worker — final
						if ( last || this.stopped ) return false;
						try { this.inner.destroy(); } catch ( e ) { /* ignore */ }
						this.inner = new Base( this.cfg );
						attempt();
						return true;
					};
					this.inner.load( c, cf, Object.assign( {}, cb, {
						onSuccess: ( ...a ) => { wxWorkerGood( plan.base ); cb.onSuccess( ...a ); },
						onError: ( err, ...rest ) => { if ( ! failed( err && err.code ) ) cb.onError( err, ...rest ); },
						onTimeout: ( ...a ) => { if ( ! failed( 0 ) ) cb.onTimeout( ...a ); },
					} ) );
				};
				attempt();
			}
			abort() { this.stopped = true; this.inner.abort(); }
			destroy() { this.stopped = true; this.inner.destroy(); }
		};
	}


	function loadSource() {
		setStatus( 'Checking available servers…' );
		errorBox.hidden = true;
		if ( unavailableBox ) unavailableBox.hidden = true;

		// Pre-populate the mirror menu with backup/priority servers immediately —
		// they're always available regardless of whether the REST call succeeds,
		// and the user can select them manually while primary sources are still loading.
		if ( backupServers.length > 0 || priorityServers.length > 0 ) {
			buildMirrorMenu();
		}

		fetch( `${cfg.restUrl}stream?${buildStreamQuery()}`, {
			headers: { 'X-WP-Nonce': cfg.nonce },
		} )
			.then( ( r ) => r.json().then( ( data ) => ( { status: r.status, data } ) ) )
			.then( ( res ) => cxPriorityPromise.then( () => res ) ) // Client Embed Source (priority) lands first
			.then( ( { status, data } ) => {
				if ( restDoneResolve ) restDoneResolve(); // lets a non-priority client mirror append AFTER the normal ones

				// Decrypt enc:… play URLs before doing anything with them
				decryptStreamResponse( data );

				// Custom MP4/M3U8 present (confirmed by the server): it outranks every
				// priority mechanism below. Demote site-wide priority servers to the backup section.
				const proWins = customDirectFirst || !! ( data && data.custom_direct_first );
				// Nothing direct to try (error / no source and no Client mirror) → embeds are next.
				if ( mirrors.length === 0 && ( ! data || data.error === true || ! data.hls_url ) ) settlePrimary();
				if ( ( proWins || wxPriorityWon ) && priorityServers.length > 0 && ! priorityDemoted ) priorityDemoted = true;

				// The viewer already picked an embed server while we were loading — keep it;
				// just fill the menus with the primary sources.
				if ( manualPick && ( backupIndex !== -1 || priorityIndex !== -1 ) ) {
					if ( data && ! data.error && data.hls_url ) {
						applyStreamData( data );
						buildBackupDropdown();
						fetchMoreMirrors( data );
					}
					return;
				}

				// Merge a per-title custom embed source (set in wp-admin on
				// this stream_page) into the mirror list and backup-servers list.
				//
				// When the embed URL contains a parseable direct video source
				// (MP4 / HLS — e.g. ?source=https://…/video.m3u8), that URL is
				// extracted server-side and returned as custom_backup.direct_url.
				// We inject it at position 0 of mirrors[] so the native HLS
				// player tries it first — ahead of every scraped source — rather
				// than loading it inside an iframe sandbox.  The iframe embed URL
				// is kept in backupServers[] as the last-resort fallback for when
				// the direct URL itself fails (same behaviour as before for
				// embeds that have no extractable source param).
				if ( data && data.custom_backup && data.custom_backup.embedUrl ) {
					const cb        = data.custom_backup;
					const proLabel  = cb.label || 'Pro Server';
					const directUrl = cb.direct_url || '';

					if ( directUrl && mirrorLabels.indexOf( proLabel ) === -1 ) {
						// Prepend as the highest-priority native source.
						// isDirect = true for plain MP4s (native <video> src),
						// false for M3U8 / other streams (hls.js).
						const isDirect = /\.mp4(\?.*)?$/i.test( directUrl );
						mirrors.unshift( directUrl );
						mirrorLabels.unshift( proLabel );
						mirrorDirectPlay.unshift( isDirect );
						proUrls.add( directUrl );
					}

					backupServers.unshift( {
						label:      proLabel,
						embedUrl:   cb.embedUrl,
						nosandbox:  !! cb.nosandbox,
					} );

					// A per-title "Load first" override always wins over the
					// site-wide Priority Servers — but those shouldn't just
					// vanish for this title, so demote them into the backup
					// section of the menus (after primary sources) instead of
					// dropping them. See priorityDemoted's declaration above.
					if ( cb.load_first && priorityServers.length > 0 ) {
						priorityDemoted = true;
					}
					buildMirrorMenu();

					// Admin explicitly wants this embed to load automatically
					// before scraped/worker sources are ever tried — typically
					// a genuinely sandboxed embed with no extractable direct
					// URL (directUrl above would already have taken priority
					// otherwise). Boot straight into it, same as a forced
					// backup; scraped sources remain the fallback via the
					// normal "← Primary" flow if the viewer leaves it.
					if ( cb.load_first && ! proWins && ! manualPick ) {
						// Still populate the scraped mirrors/subtitles into
						// state — applyStreamData() never plays anything
						// itself, it only fills mirrors[]/subtitles and
						// rebuilds the menus — so "← Primary" and the
						// Servers dropdown both have the direct sources
						// available immediately, not just the embed backups.
						if ( data.hls_url ) applyStreamData( data );
						setStatus( 'Loading Pro Server…' );
						loadBackupServer( 0 );
						fetchMoreMirrors( data ); // fills the dropdown in the background
						return;
					}
				}

				// Site-wide Priority Servers — only reaches here when no per-title
				// Custom Source just claimed the "load first" slot above (that
				// always wins and returns early). This is the actual trigger point
				// for auto-loading a priority server: deferred until now, after the
				// /stream response is in, specifically so a per-title override can
				// always be checked and given precedence first. Primary sources
				// from this same response are populated via applyStreamData() so
				// "← Primary" and the Servers menu have real data immediately,
				// exactly like the forced-backup and custom-load-first paths above.
				if ( priorityServers.length > 0 && ! clientPriorityWon && ! proWins && ! manualPick ) {
					if ( data.hls_url ) applyStreamData( data );
					setStatus( 'Loading priority server…' );
					loadPriorityServer( 0 );
					fetchMoreMirrors( data );
					return;
				}

				// Handle structured error responses from the REST API
				if ( data && data.error === true ) {
					const code = data.error_code || 'no_source';
					// If a direct native source was extracted from the custom
					// embed URL, play it now instead of showing the unavailable
					// screen — the viewer gets native playback and the iframe
					// embed is still reachable via the Servers dropdown as a
					// fallback.  Without a direct_url, fall through to the
					// normal unavailable flow so backupServers (iframe) is used.
					if ( mirrors.length > 0 ) {
						// Even on an error response (no hls_url — every scraper
						// failed) the server can still have sent subtitles, since
						// they're fetched by TMDB id alone, independent of which
						// source ends up playing. applyStreamData() only touches
						// subtitles[] when data.subtitles is present, and only
						// touches mirrors[] for URLs that are actually present —
						// safe to call here even though data.hls_url is empty.
						applyStreamData( data );
						promoteCustomFirst( data );
						setStatus( 'Loading Pro Server…' );
						if ( ! manualPick ) playMirror( 0 );
						return;
					}
					// Don't cache "not available" — the title may become available soon.
					// The REST endpoint already skips caching on error paths.
					showUnavailable( code, [] );
					return;
				}

				// Valid source response
				if ( ! data || ! data.hls_url ) {
					showUnavailable( 'no_source', [] );
					return;
				}

				applyStreamData( data );
				promoteCustomFirst( data );

				if ( manualPick ) {
					// Viewer already chose a server from the loading screen — don't override it.
					fetchMoreMirrors( data );
					return;
				}
				setStatus( `Loading Server 1 of ${ mirrors.length }…` );
				playMirror( mirrorIndex );

				// Playback is already starting on the first mirror — fetch
				// the rest of the sources in a second, non-blocking request
				// so the "other servers" menu fills in without the user
				// ever having to wait for it.
				fetchMoreMirrors( data );
			} )
			.catch( () => {
				if ( restDoneResolve ) restDoneResolve();
				if ( mirrors.length === 0 ) settlePrimary();
				// /stream failed, but a Client Embed Source may still be playable on its own.
				if ( clientPriorityWon && mirrors.length > 0 ) {
					playMirror( mirrorIndex );
					return;
				}
				showUnavailable( 'network_error', [] );
			} );
	}

	/**
	 * When the server says a custom MP4/M3U8 owns slot #1 (data.custom_direct_first; its label is
	 * data.labels[0]), make sure it really is mirror #0 even if something else (e.g. a Client
	 * Extract mirror) was already inserted at the front. Only ever called BEFORE auto-playback
	 * starts, so no playing index can shift.
	 */
	function promoteCustomFirst( data ) {
		if ( ! data || ! data.custom_direct_first || manualPick ) return;
		const label = ( data.labels || [] )[ 0 ];
		const i = label ? mirrorLabels.indexOf( label ) : -1;
		if ( i <= 0 ) return;
		const u = mirrors.splice( i, 1 )[ 0 ];
		const l = mirrorLabels.splice( i, 1 )[ 0 ];
		const d = mirrorDirectPlay.splice( i, 1 )[ 0 ];
		mirrors.unshift( u ); mirrorLabels.unshift( l ); mirrorDirectPlay.unshift( d );
		proUrls.add( u );
		mirrorIndex = 0;
		buildMirrorMenu();
	}

	/**
	 * Applies a /stream (or /stream/more) response's mirrors + labels,
	 * de-duplicated by URL. Safe to call more than once — only NEW mirrors
	 * are appended, so it never disturbs whichever one is currently playing.
	 *
	 * Also reads direct_play[] (PHP-set, parallel to [hls_url, ...mirrors])
	 * so the player knows whether each token URL resolves to an MP4 (native
	 * <video> src) or an HLS stream (hls.js).
	 */
	function applyStreamData( data ) {
		const incomingUrls   = [ data.hls_url, ...( data.mirrors || [] ) ];
		const incomingLabels = data.labels      || [];
		const incomingDirect = data.direct_play || []; // boolean[], parallel to incomingUrls
		let added = false;

		incomingUrls.forEach( ( url, i ) => {
			if ( ! url ) return;
			const label    = incomingLabels[ i ] || `Server ${ mirrors.length + 1 }`;
			const isDirect = !! incomingDirect[ i ];
			// Deduplicate by label — token URLs are always unique per response
			// (each is freshly minted), so URL-dedup would never fire here.
			if ( mirrorLabels.indexOf( label ) !== -1 ) return;
			mirrors.push( url );
			mirrorLabels.push( label );
			mirrorDirectPlay.push( isDirect );
			added = true;
		} );

		if ( added ) {
			buildMirrorMenu();
			highlightActiveMirror();
		}

		// Subtitles only ever come from the initial /stream response (see
		// PHP-side comment in fstream_rest_stream) — /stream/more never
		// touches them, so this is a no-op on the second call.
		if ( data.subtitles && data.subtitles.length && ! serverSubsApplied ) {
			serverSubsApplied = true;
			// Keep any client-extracted tracks already in the list (they were added first).
			if ( cx || wx || dx || sx || mx ) {
				cxApplySubtitleList( subtitles.concat( data.subtitles ) ); // merged, language-grouped, Client tracks first per language
			} else {
				subtitles = subtitles.concat( data.subtitles );
				buildSubtitleMenu();
			}
		}
	}

	/**
	 * Calls /stream/more once, in the background, to fill in every other
	 * configured source. Never blocks or interrupts whatever is currently
	 * playing — failures here are silent since the user is already watching.
	 */
	function fetchMoreMirrors( initialData ) {
		if ( moreMirrorsFetched ) return;
		if ( initialData && initialData.complete ) return; // /stream already had everything
		moreMirrorsFetched = true;

		moreMirrorsPromise = fetch( `${cfg.restUrl}stream/more?${buildStreamQuery()}`, {
			headers: { 'X-WP-Nonce': cfg.nonce },
		} )
			.then( ( r ) => r.json() )
			.then( ( data ) => {
				decryptStreamResponse( data ); // decrypt enc:… play URLs
				if ( ! data || data.error || ! data.hls_url ) return;
				applyStreamData( data );
			} )
			.catch( () => { /* background nice-to-have — playback already started */ } );
	}

	function playMirror( index, manual ) {
		if ( index >= mirrors.length ) {
			// A non-priority Client Embed Source may still be extracting — give it a chance first.
			if ( cxPending ) {
				const waitingCx = cxPending;
				cxPending = null; // only wait once
				setStatus( 'Looking for more sources…' );
				waitingCx.then( () => playMirror( index ) );
				return;
			}
			// All current mirrors exhausted. If /stream/more is still in-flight,
			// wait for it — it may add more mirrors (Apollo, Cinevaro, Nextbox etc.)
			// before we give up and fall back to the iframe embed.
			if ( moreMirrorsPromise ) {
				const waitingPromise = moreMirrorsPromise;
				moreMirrorsPromise = null; // only wait once
				setStatus( 'Looking for more sources…' );
				waitingPromise.then( () => {
					if ( mirrors.length > index ) {
						// New mirrors arrived — continue trying them.
						playMirror( index );
					} else {
						// Still nothing — fall through to iframe.
						showUnavailable( 'all_mirrors_failed', [] );
					}
				} );
				return;
			}
			showUnavailable( 'all_mirrors_failed', [] );
			return;
		}
		// Mark the previous server as failed (if any). A manual pick isn't a failure:
		// the server we're leaving just goes back to idle.
		if ( manual ) {
			if ( mirrorIndex !== index && probeStateOf( mirrorIndex ) === 'loading' ) setProbeState( mirrorIndex, 'idle' );
		} else if ( index > 0 ) {
			setProbeState( index - 1, 'fail' );
		}
		// Mark the current server as loading
		setProbeState( index, 'loading' );

		mirrorIndex = index;
		mirrorActiveUrl = mirrors[ index ] || null;
		const serverNum  = index + 1;
		const totalNum   = mirrors.length;
		setStatus( `Connecting to Server ${ serverNum } of ${ totalNum }…` );
		overlay.hidden = false;
		if ( unavailableBox ) unavailableBox.hidden = true;
		// Pass the server-set direct_play flag so attachHls() knows whether
		// the token URL will redirect to an MP4 (native) or HLS (hls.js).
		attachHls( mirrors[ index ], !! mirrorDirectPlay[ index ] );
		highlightActiveMirror();
	}

	/**
	 * True when the URL points to a directly playable media file (MP4, WebM,
	 * etc.) that should NOT be run through hls.js. The Soap Worker returns
	 * signed MP4 URLs from proxy.youwantsee.shop — they play natively in every
	 * modern browser via <video src> without any media-source extension.
	 *
	 * Matches: anything with .mp4 / .webm / .ogg / .mov before an optional
	 * query string, OR a URL whose path explicitly contains /v3/mp4/ (the
	 * pattern used by proxy.youwantsee.shop signed URLs).
	 */
	/**
	 * True when the URL points to a directly playable media file (MP4, WebM,
	 * etc.) that should NOT be run through hls.js.
	 * Only used as a fallback for bare URLs (e.g. in embed mode).
	 * For tokenised /play URLs the server-supplied direct_play[] flag is used
	 * instead (passed as forceDirectPlay to attachHls).
	 */
	function isDirectPlayUrl( url ) {
		if ( ! url ) return false;
		// Explicit file extension
		if ( /\.(mp4|webm|ogg|mov)(\?|#|$)/i.test( url ) ) return true;
		// proxy.youwantsee.shop signed MP4 paths (/v3/mp4/?file=...)
		if ( /\/v3\/mp4\//i.test( url ) ) return true;
		return false;
	}

	/**
	 * Load a URL into the player.
	 *
	 * @param {string}  url              - Source URL or /play?t=<token> URL.
	 * @param {boolean} [forceDirectPlay] - When true, treat as MP4/native even
	 *                                      though the URL is an opaque token.
	 *                                      Set from server's direct_play[] flag.
	 */
	let loadToken = 0;             // bumped on every attach/embed mount — stale handlers compare against it
	let overlayWaitCancel = null;  // cancels the previous source's "wait for first frame" overlay timer
	let staleDirect = null;        // listeners of the previous direct-play attempt
	function invalidateLoad() {
		loadToken++;
		if ( overlayWaitCancel ) overlayWaitCancel();
		if ( staleDirect ) {
			video.removeEventListener( 'loadedmetadata', staleDirect.m );
			video.removeEventListener( 'error', staleDirect.e );
			staleDirect = null;
		}
	}

	function attachHls( url, forceDirectPlay = false ) {
		invalidateLoad();
		const myToken = loadToken;
		if ( hls ) {
			hls.destroy();
			hls = null;
		}
		// hls.destroy() detaches the video element which drops all <track> nodes.
		// Clear the cache so setActiveSubtitle() re-creates them fresh on the new source.
		subtitleTrackEls.clear();

		currentSourceUrl = url;
		currentSourceIsDirectPlay = forceDirectPlay || isDirectPlayUrl( url );

		// ── Direct-play path (MP4 / WebM / signed proxy URLs) ───────────────
		// Use the server-supplied flag (forceDirectPlay) when available, since
		// token URLs are opaque and isDirectPlayUrl() can't detect their type.
		if ( forceDirectPlay || isDirectPlayUrl( url ) ) {
			video.src = url;
			const onMeta = () => {
				if ( myToken !== loadToken ) { video.removeEventListener( 'loadedmetadata', onMeta ); return; }
				setProbeState( mirrorIndex, 'ok' );
				finishSourceLoad();
				restoreProgress();
				if ( activeSubtitleIndex !== 'off' ) {
					setActiveSubtitle( activeSubtitleIndex );
				}
				if ( playAfterLoad ) {
					video.play().catch( () => {} );
				} else if ( settings.autoplay ) {
					video.muted = true;
					syncVolumeUI();
					video.play().catch( () => {} );
				}
				video.removeEventListener( 'loadedmetadata', onMeta );
			};
			const onErr = () => {
				if ( myToken !== loadToken ) { video.removeEventListener( 'error', onErr ); return; }
				if ( cxTryRefresh() || dxTryRefresh() ) { video.removeEventListener( 'error', onErr ); return; }
				setStatus( `Server ${ mirrorIndex + 1 } failed, trying next…` );
				tryNextMirror();
				video.removeEventListener( 'error', onErr );
			};
			video.addEventListener( 'loadedmetadata', onMeta );
			video.addEventListener( 'error', onErr );
			staleDirect = { m: onMeta, e: onErr };
			return;
		}

		if ( window.Hls && window.Hls.isSupported() ) {
			// TV browsers have very little MSE memory; a big buffer makes them evict/re-append
			// audio, heard as crackle/static. Keep it small there and bridge tiny gaps.
			const hlsCfg = IS_TV ? {
				maxBufferLength: 20,
				maxMaxBufferLength: 30,
				maxBufferSize: 30 * 1000 * 1000,
				backBufferLength: 20,
				maxBufferHole: 0.5,
				nudgeMaxRetry: 6,
				enableWorker: false,
			} : {
				maxBufferLength: 30,
				enableWorker: true,
			};
			// Worker Extract mirrors: playlists + segments load directly, via the Worker only where a request is refused.
			if ( wx && wxOwns( url ) ) hlsCfg.loader = wxMakeLoader();
			// Direct API source with an opaque-origin gate: playlists + segments are fetched from the sandbox bridge.
			if ( dx && dxMode === 'opaque' && dxMirrorUrl && url === dxMirrorUrl ) hlsCfg.loader = dxMakeLoader();
			hls = new window.Hls( hlsCfg );
			hls.loadSource( url );
			hls.attachMedia( video );

			hls.on( window.Hls.Events.MANIFEST_PARSED, () => {
				if ( myToken !== loadToken ) return;
				setProbeState( mirrorIndex, 'ok' );
				finishSourceLoad();
				errorBox.hidden = true;
				buildQualityMenu( hls.levels );
				restoreProgress();
				// Re-apply the subtitle the user had selected before the mirror switch.
				// subtitleTrackEls was cleared above so this re-creates the <track> node
				// fresh and attached to the newly loaded video element.
				if ( activeSubtitleIndex !== 'off' ) {
					setActiveSubtitle( activeSubtitleIndex );
				}
				if ( playAfterLoad ) {
					video.play().catch( () => {} );
				} else if ( settings.autoplay ) {
					video.muted = true;
					syncVolumeUI();
					video.play().catch( () => {} );
				}
			} );

			hls.on( window.Hls.Events.ERROR, ( evt, data ) => {
				if ( myToken !== loadToken ) return;
				if ( ! data.fatal ) return;
				// Client Embed Source: an expired/forbidden stream is refreshed in place (even mid-playback,
				// when buffered data would otherwise hide the problem until the picture freezes).
				if ( data.type === window.Hls.ErrorTypes.NETWORK_ERROR && ( cxTryRefresh() || dxTryRefresh() ) ) return;
				if ( isPlaybackHealthy() ) return;
				switch ( data.type ) {
					case window.Hls.ErrorTypes.NETWORK_ERROR:
						setStatus( `Server ${ mirrorIndex + 1 } unavailable, trying next…` );
						// Brief retry then move to next mirror
						hls.startLoad();
						setTimeout( () => {
							if ( myToken === loadToken && ! isPlaybackHealthy() ) tryNextMirror();
						}, 4000 );
						break;
					case window.Hls.ErrorTypes.MEDIA_ERROR:
						hls.recoverMediaError();
						break;
					default:
						tryNextMirror();
						break;
				}
			} );
		} else if ( video.canPlayType( 'application/vnd.apple.mpegurl' ) ) {
			// Safari / iOS native HLS
			video.src = url;
			video.addEventListener( 'loadedmetadata', () => {
				if ( myToken !== loadToken ) return;
				setProbeState( mirrorIndex, 'ok' );
				finishSourceLoad();
				restoreProgress();
				// Re-apply subtitle on Safari native HLS mirror switch too.
				if ( activeSubtitleIndex !== 'off' ) {
					setActiveSubtitle( activeSubtitleIndex );
				}
				if ( playAfterLoad ) {
					video.play().catch( () => {} );
				} else if ( settings.autoplay ) {
					video.muted = true;
					syncVolumeUI();
					video.play().catch( () => {} );
				}
			}, { once: true } );
			video.addEventListener( 'error', () => {
				if ( myToken !== loadToken ) return;
				setStatus( `Server ${ mirrorIndex + 1 } failed, trying next…` );
				tryNextMirror();
			}, { once: true } );
		} else {
			showUnavailable( 'no_source', [] );
		}
	}

	/**
	 * Load a backup embed server by index. Replaces the <video> element with a
	 * sandboxed <iframe> pointing at the external embed URL. Popups and top-
	 * level navigation are blocked (allow-popups omitted). The nosandbox flag
	 * removes the sandbox attribute entirely for sources that require it.
	 *
	 * @param {number} index - index into backupServers[]
	 */
	function loadBackupServer( index ) {
		if ( index < 0 || index >= backupServers.length ) {
			// All backups exhausted — show the normal unavailable screen
			showUnavailable( 'all_mirrors_failed', [] );
			return;
		}

		// Remember the last primary mirror so "← Primary" can resume it
		if ( backupIndex === -1 && priorityIndex === -1 ) {
			lastPrimaryMirrorIndex = mirrorIndex;
		}

		const bs = backupServers[ index ];
		backupIndex   = index;
		priorityIndex = -1; // mutually exclusive with an active priority server

		if ( bs.lazy && ! bs.embedUrl ) {
			// Resolve this episode's embed URL on the server (cached there), then mount it.
			// A newer click/fallback while we wait cancels this one.
			const seq = ++lazySeq;
			setStatus( 'Loading server…' );
			const q = new URLSearchParams( { tmdb_id: tmdbId, type: type, season: season || '', episode: episode || '' } );
			fetch( `${cfg.restUrl}escrape?${q}`, { headers: { 'X-WP-Nonce': cfg.nonce } } )
				.then( ( r ) => ( r.ok ? r.json() : { url: '' } ) )
				.catch( () => ( { url: '' } ) )
				.then( ( d ) => {
					if ( seq !== lazySeq || backupIndex !== index ) return;
					if ( d && /^https?:\/\//i.test( d.url || '' ) ) {
						bs.embedUrl = d.url;
						mountEmbedIframe( bs );
					} else {
						bs.dead = true;
						loadBackupServer( index + 1 ); // nothing for this title/episode → next backup
					}
				} );
			return;
		}

		mountEmbedIframe( bs );
	}

	/**
	 * Load a priority embed server by index. Same sandboxed-iframe mechanism
	 * as loadBackupServer(), but tried FIRST — before any primary worker/
	 * direct source is fetched — rather than as a last resort. See the
	 * priorityServers block above and the startLoad() call site.
	 *
	 * @param {number} index - index into priorityServers[]
	 */
	function loadPriorityServer( index ) {
		if ( index < 0 || index >= priorityServers.length ) {
			// No (more) priority servers to try — fall through to the normal
			// primary-source flow instead of an error screen: priority servers
			// are a preference, not the only option.
			priorityIndex = -1;
			loadSource();
			return;
		}

		if ( backupIndex === -1 && priorityIndex === -1 ) {
			lastPrimaryMirrorIndex = mirrorIndex;
		}

		const bs = priorityServers[ index ];
		priorityIndex = index;
		backupIndex   = -1; // mutually exclusive with an active backup server

		mountEmbedIframe( bs );
	}

	/**
	 * Shared iframe-mount logic for both loadBackupServer() and
	 * loadPriorityServer() — identical sandboxing/DOM handling either way,
	 * only the caller differs in which index/tier it just set.
	 */
	function mountEmbedIframe( bs ) {
		invalidateLoad(); // an in-flight native attempt must not fail over on top of the embed
		// Stop HLS/MP4 playback
		if ( hls ) { hls.destroy(); hls = null; }
		video.pause();
		video.removeAttribute( 'src' );
		video.style.display = 'none';
		overlay.hidden = true;
		if ( unavailableBox ) unavailableBox.hidden = true;

		// Remove any previous embed iframe (backup or priority)
		if ( backupIframe ) {
			backupIframe.remove();
			backupIframe = null;
		}

		const frame = document.createElement( 'iframe' );
		frame.src             = bs.embedUrl;
		frame.allow           = 'autoplay; fullscreen; picture-in-picture; encrypted-media';
		frame.allowFullscreen = true;
		// z-index 3 via inline style: sits ABOVE the video (auto) but BELOW the
		// native controls bar (z-index:6) and tap zones (z-index:5).
		// The controls bar is stripped to mirror + fullscreen in backup mode (CSS),
		// so there is minimal overlap with the external embed's own controls.
		frame.className       = 'fs-backup-iframe';
		frame.style.cssText   = 'position:absolute;inset:0;width:100%;height:100%;border:0;background:#000;z-index:3';
		frame.title           = bs.label;

		if ( ! bs.nosandbox ) {
			frame.sandbox = 'allow-scripts allow-same-origin allow-presentation allow-forms';
		}

		const playerFrame = root.querySelector( '.fs-player__frame' );
		playerFrame.appendChild( frame );
		backupIframe = frame;

		// Enter backup UI mode: show the floating toolbar, hide native controls
		enterBackupMode( bs );
		highlightActiveMirror();
	}

	/** Show the backup-mode floating toolbar and populate its server dropdown. */
	function enterBackupMode( bs ) {
		root.classList.add( 'fs-player--backup' );
		updateCenterToggleVisibility(); // our pause button belongs to us, not the backup iframe

		// Top-right floating badge
		if ( backupBar ) {
			backupBar.hidden = false;
			if ( backupBarName ) backupBarName.textContent = bs.label;
		}

		// Inline label inside the stripped controls bar (fallback / reinforcement)
		const inlineLabel = document.getElementById( 'fs-backup-label' );
		if ( inlineLabel ) {
			inlineLabel.textContent = '⟳ ' + bs.label;
			inlineLabel.hidden = false;
		}

		buildBackupDropdown();
	}

	/**
	 * Exit backup mode: remove the iframe, restore the video element,
	 * hide the floating toolbar, and return to native controls.
	 * Does NOT trigger playback — caller decides which mirror to resume.
	 */
	function exitBackupMode() {
		root.classList.remove( 'fs-player--backup' );
		updateCenterToggleVisibility();
		if ( backupBar )      backupBar.hidden = true;
		if ( backupDropdown ) backupDropdown.hidden = true;
		if ( backupServersBtn ) backupServersBtn.setAttribute( 'aria-expanded', 'false' );

		const inlineLabel = document.getElementById( 'fs-backup-label' );
		if ( inlineLabel ) inlineLabel.hidden = true;

		if ( backupIframe ) {
			backupIframe.remove();
			backupIframe = null;
		}
		backupIndex   = -1;
		priorityIndex = -1;
		video.style.display = '';
	}

	/** Rebuild the servers dropdown inside the backup toolbar. */
	function buildBackupDropdown() {
		if ( ! backupDropdown ) return;
		backupDropdown.innerHTML = '';

		const priorityAtTop = priorityServers.length > 0 && ! priorityDemoted;

		function appendPriorityItems() {
			priorityServers.forEach( ( serverPs, i ) => {
				const btn = document.createElement( 'button' );
				btn.type      = 'button';
				btn.className = 'fs-backup-bar__drop-item' + ( i === priorityIndex ? ' is-active' : '' );

				const nameSpan = document.createElement( 'span' );
				nameSpan.textContent = serverPs.label;
				btn.appendChild( nameSpan );

				const badge = document.createElement( 'span' );
				badge.className   = 'fs-backup-bar__drop-badge';
				badge.textContent = 'Priority';
				btn.appendChild( badge );

				btn.addEventListener( 'click', () => {
					loadPriorityServer( i );
					backupDropdown.hidden = true;
					backupServersBtn && backupServersBtn.setAttribute( 'aria-expanded', 'false' );
				} );
				backupDropdown.appendChild( btn );
			} );
		}

		// Priority embed servers — listed first, unless a per-title Custom
		// Source with "Load first" checked has demoted them for this title
		// (see priorityDemoted), in which case they're appended to the
		// backup section below instead.
		if ( priorityAtTop ) {
			appendPriorityItems();
		}

		// Divider between priority and primary sections
		if ( priorityAtTop && mirrors.length > 0 ) {
			const hr = document.createElement( 'hr' );
			hr.className = 'fs-backup-bar__drop-divider';
			hr.setAttribute( 'aria-hidden', 'true' );
			backupDropdown.appendChild( hr );
		}

		// Primary mirrors
		mirrors.forEach( ( _url, i ) => {
			const btn = document.createElement( 'button' );
			btn.type      = 'button';
			btn.className = 'fs-backup-bar__drop-item';
			btn.textContent = mirrorLabels[ i ] || `Server ${ i + 1 }`;
			btn.addEventListener( 'click', () => {
				manualPick = true;
				exitBackupMode();
				playAfterLoad = true;
				playMirror( i, true );
				backupDropdown.hidden = true;
				backupServersBtn && backupServersBtn.setAttribute( 'aria-expanded', 'false' );
			} );
			backupDropdown.appendChild( btn );
		} );

		// Divider between primary and backup sections
		if ( mirrors.length > 0 && ( backupServers.length > 0 || ( priorityServers.length > 0 && priorityDemoted ) ) ) {
			const hr = document.createElement( 'hr' );
			hr.className = 'fs-backup-bar__drop-divider';
			hr.setAttribute( 'aria-hidden', 'true' );
			backupDropdown.appendChild( hr );
		}

		// Demoted priority servers show up here instead, ahead of the regular
		// backup servers — still after primary sources either way.
		if ( priorityServers.length > 0 && priorityDemoted ) {
			appendPriorityItems();
		}

		// Backup embed servers
		backupServers.forEach( ( serverBs, i ) => {
			const btn = document.createElement( 'button' );
			btn.type      = 'button';
			btn.className = 'fs-backup-bar__drop-item' + ( i === backupIndex ? ' is-active' : '' );

			const nameSpan = document.createElement( 'span' );
			nameSpan.textContent = serverBs.label;
			btn.appendChild( nameSpan );

			const badge = document.createElement( 'span' );
			badge.className   = 'fs-backup-bar__drop-badge';
			badge.textContent = 'Embed';
			btn.appendChild( badge );

			btn.addEventListener( 'click', () => {
				loadBackupServer( i );
				backupDropdown.hidden = true;
				backupServersBtn && backupServersBtn.setAttribute( 'aria-expanded', 'false' );
			} );
			backupDropdown.appendChild( btn );
		} );
	}

	// Wire up backup toolbar buttons once (they stay in the DOM)
	if ( backupServersBtn && backupDropdown ) {
		backupServersBtn.addEventListener( 'click', ( e ) => {
			e.stopPropagation();
			const isOpen = ! backupDropdown.hidden;
			backupDropdown.hidden = isOpen;
			backupServersBtn.setAttribute( 'aria-expanded', String( ! isOpen ) );
			if ( ! isOpen && e.detail === 0 ) { // opened with remote OK / Enter: move focus into the list
				const first = backupDropdown.querySelector( 'button:not([hidden])' );
				if ( first ) first.focus();
			}
		} );
		// Close dropdown on outside click
		document.addEventListener( 'click', ( e ) => {
			if ( backupDropdown && ! backupDropdown.hidden ) {
				if ( ! backupDropdown.contains( e.target ) && e.target !== backupServersBtn ) {
					backupDropdown.hidden = true;
					backupServersBtn.setAttribute( 'aria-expanded', 'false' );
				}
			}
		} );
	}

	if ( backupExitBtn ) {
		backupExitBtn.addEventListener( 'click', () => {
			exitBackupMode();

			// Primary sources were never fetched — this happens when the
			// embed booted straight into a forced backup (?source=backup)
			// or an auto-loaded priority server, and the visitor is now
			// asking for our own player instead. Fetch them now, on demand;
			// loadSource() plays the first mirror itself once the response
			// arrives.
			if ( mirrors.length === 0 ) {
				setStatus( 'Loading primary servers…' );
				overlay.hidden = false;
				loadSource();
				return;
			}

			// Resume the last playing primary mirror (or mirror 0 as safe default)
			const targetMirror = ( lastPrimaryMirrorIndex >= 0 && lastPrimaryMirrorIndex < mirrors.length )
				? lastPrimaryMirrorIndex : 0;
			playMirror( targetMirror );
		} );
	}

	function tryNextMirror() {
		if ( isPlaybackHealthy() ) return;
		// This server has a fallback URL (VidSync R2 fallbackProxyUrl): swap it in place and retry the SAME server (same audio language) once.
		const failedUrl = mirrors[ mirrorIndex ];
		const altUrl = failedUrl ? mirrorAlt.get( failedUrl ) : '';
		if ( altUrl && mirrors.indexOf( altUrl ) === -1 ) {
			mirrorAlt.delete( failedUrl );
			moveExtra( failedUrl, altUrl );
			if ( manualOnlyUrls.has( failedUrl ) ) { manualOnlyUrls.delete( failedUrl ); manualOnlyUrls.add( altUrl ); }
			mirrors[ mirrorIndex ] = altUrl;
			mirrorDirectPlay[ mirrorIndex ] = isDirectPlayUrl( altUrl );
			dxLog( 'Multi-audio API: primary link failed, trying its fallback proxy' );
			setStatus( 'Trying fallback link…' );
			playMirror( mirrorIndex );
			return;
		}
		let nextIndex = mirrorIndex + 1;
		while ( nextIndex < mirrors.length && manualOnlyUrls.has( mirrors[ nextIndex ] ) ) nextIndex++; // never auto-switch audio language
		if ( nextIndex < mirrors.length ) {
			setStatus( `Server ${ mirrorIndex + 1 } failed — trying Server ${ nextIndex + 1 }…` );
			playMirror( nextIndex );
		} else if ( backupServers.length > 0 ) {
			// All primary mirrors failed — fall through to first backup
			settlePrimary();
			setStatus( 'Trying backup server…' );
			loadBackupServer( 0 );
		} else {
			showUnavailable( 'all_mirrors_failed', [] );
		}
	}

	/**
	 * True once the <video> element actually has usable data for the
	 * current source. Used to make sure we never show the "failed to
	 * load" overlay (or jump mirrors) on top of a stream that is, in
	 * fact, already fetched and playing.
	 */
	function isPlaybackHealthy() {
		return video.readyState >= 2 || video.currentTime > 0;
	}

	function showError() {
		showUnavailable( 'all_mirrors_failed', [] );
	}

	/**
	 * Safety net: once video actually produces a frame, clear all error/loading UI.
	 */
	function clearErrorState() {
		overlay.hidden = true;
		errorBox.hidden = true;
		if ( unavailableBox ) unavailableBox.hidden = true;
	}
	video.addEventListener( 'playing', clearErrorState );
	video.addEventListener( 'canplay', clearErrorState );

	retryBtn.addEventListener( 'click', () => {
		errorBox.hidden = true;
		if ( unavailableBox ) unavailableBox.hidden = true;
		overlay.hidden = false;
		setStatus( 'Retrying…' );
		playMirror( mirrorIndex + 1 < mirrors.length ? mirrorIndex + 1 : 0 );
	} );

	function setStatus( text ) {
		if ( statusEl ) statusEl.textContent = text;
	}

	/**
	 * Root cause of the black-screen-during-switch issue: every source path
	 * used to hide the loading overlay at MANIFEST_PARSED (hls.js) or
	 * 'loadedmetadata' (direct MP4 / Safari native HLS) — both of which fire
	 * once the *manifest* basic metadata is known, well before any actual
	 * media has downloaded and decoded. Between that moment and the first
	 * real frame, the overlay was already gone but nothing was on screen
	 * yet — a bare black <video> element for however long segment buffering
	 * took (the exact gap in the reported bug).
	 *
	 * This keeps the overlay (with a "Buffering…" status, not silence) up
	 * until the video's own 'playing' event — genuine first-frame playback —
	 * for every source type, only when we're actually about to attempt
	 * playback (playAfterLoad or autoplay). When neither is true (site has
	 * autoplay off and this wasn't a user-initiated switch), hides
	 * immediately as before — a paused, ready-to-play state has nothing to
	 * wait for and shouldn't sit behind "Buffering…" text.
	 *
	 * Falls back to hiding after OVERLAY_HIDE_TIMEOUT_MS regardless, so a
	 * source that never actually starts playing (stuck stream) can't leave
	 * the loading overlay on screen forever.
	 */
	const OVERLAY_HIDE_TIMEOUT_MS = 15000;
	function finishSourceLoad() {
		if ( unavailableBox ) unavailableBox.hidden = true;

		const willAttemptPlay = playAfterLoad || settings.autoplay;
		if ( ! willAttemptPlay ) {
			overlay.hidden = true;
			return;
		}

		setStatus( 'Buffering…' );
		if ( overlayWaitCancel ) overlayWaitCancel();
		let done = false;
		const timer = setTimeout( hideNow, OVERLAY_HIDE_TIMEOUT_MS );
		function hideNow() {
			if ( done ) return;
			done = true;
			overlay.hidden = true;
			video.removeEventListener( 'playing', hideNow );
			clearTimeout( timer );
			overlayWaitCancel = null;
		}
		// Switching servers mid-load cancels this so it can't hide the NEW source's overlay.
		overlayWaitCancel = () => {
			done = true;
			video.removeEventListener( 'playing', hideNow );
			clearTimeout( timer );
			overlayWaitCancel = null;
		};
		video.addEventListener( 'playing', hideNow, { once: true } );
	}

	/* ---------------------------- Mirror menu ---------------------------- */

	function buildMirrorMenu() {
		reorderExtras();
		const priorityAtTop = priorityServers.length > 0 && ! priorityDemoted;

		// Priority server buttons — normally first (tried first); demoted to
		// the backup section (after primary sources) when a per-title Custom
		// Source with "Load first" checked has already claimed the top slot
		// for this title (see priorityDemoted).
		// Labels can originate from remote API/worker responses, so they are HTML-escaped before
		// being concatenated into innerHTML below (defence against stored/reflected XSS via a label).
		const escLabel = ( v ) => String( v == null ? '' : v ).replace( /[&<>"']/g, ( c ) => ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ c ] ) );

		let priorityHtml = '';
		if ( priorityAtTop ) {
			const divider = mirrors.length > 0 || backupServers.length > 0
				? '<div class="fs-player__menu-divider" style="border-top:1px solid rgba(255,255,255,.05);margin:4px 0"></div>'
				: '';
			priorityHtml = priorityServers
				.map( ( ps, i ) =>
					`<button type="button" class="fs-player__menu-item fs-player__menu-item--priority" data-priority="${i}" ` +
					`title="Priority embed server">${ escLabel( ps.label ) }</button>`
				)
				.join( '' ) + divider;
		}

		// Primary mirror buttons
		// Labels like "Multi Audio · English" form a group: a divider is drawn wherever the group changes.
		const labelGroup = ( l ) => ( l && l.indexOf( ' \u00b7 ' ) > 0 ) ? l.split( ' \u00b7 ' )[ 0 ] : '';
		const primaryHtml = mirrors
			.map( ( m, i ) => {
				const sep = ( i > 0 && labelGroup( mirrorLabels[ i ] ) !== labelGroup( mirrorLabels[ i - 1 ] ) )
					? '<div class="fs-player__menu-divider" style="border-top:1px solid rgba(255,255,255,.05);margin:4px 0"></div>' : '';
				return `${ sep }<button type="button" class="fs-player__menu-item" data-mirror="${i}">${ escLabel( mirrorLabels[ i ] || `Server ${i + 1}` ) }</button>`;
			} )
			.join( '' );

		// Backup section: demoted priority servers (if any) first, then the
		// regular backup servers — always last, separated by a divider if
		// primaries exist.
		let backupHtml = '';
		if ( backupServers.length > 0 || ( priorityServers.length > 0 && priorityDemoted ) ) {
			const divider = mirrors.length > 0
				? '<div class="fs-player__menu-divider" style="border-top:1px solid rgba(255,255,255,.05);margin:4px 0"></div>'
				: '';
			const demotedPriorityHtml = priorityDemoted
				? priorityServers
					.map( ( ps, i ) =>
						`<button type="button" class="fs-player__menu-item fs-player__menu-item--priority" data-priority="${i}" ` +
						`title="Priority embed server">${ escLabel( ps.label ) }</button>`
					)
					.join( '' )
				: '';
			backupHtml = divider + demotedPriorityHtml + backupServers
				.map( ( bs, i ) =>
					`<button type="button" class="fs-player__menu-item fs-player__menu-item--backup" data-backup="${i}" ` +
					`title="Backup embed server">${ escLabel( bs.label ) }</button>`
				)
				.join( '' );
		}

		mirrorPanel.innerHTML = priorityHtml + primaryHtml + backupHtml;

		// Priority server click handlers (same handler regardless of section)
		mirrorPanel.querySelectorAll( '[data-priority]' ).forEach( ( btn ) => {
			btn.addEventListener( 'click', () => {
				switchServerLive( 'priority', parseInt( btn.dataset.priority, 10 ) );
			} );
		} );

		// Primary mirror click handlers
		mirrorPanel.querySelectorAll( '[data-mirror]' ).forEach( ( btn ) => {
			btn.addEventListener( 'click', () => {
				switchServerLive( 'mirror', parseInt( btn.dataset.mirror, 10 ) );
			} );
		} );

		// Backup server click handlers
		mirrorPanel.querySelectorAll( '[data-backup]' ).forEach( ( btn ) => {
			btn.addEventListener( 'click', () => {
				switchServerLive( 'backup', parseInt( btn.dataset.backup, 10 ) );
			} );
		} );

		// Build the probe rows now that we know how many servers exist
		buildProbeRows();
		// Keep backup dropdown in sync (primary mirrors may have just been added)
		if ( backupIndex !== -1 || priorityIndex !== -1 ) buildBackupDropdown();
	}

	/* ---- Probe UI: server check rows ---- */
	// Each row is a button: the viewer can jump to any server while the current one is still
	// connecting/buffering. States are remembered per source URL (not per index) so rebuilding the
	// list when new servers arrive — or when one is inserted at the front — never loses them.
	const probeRowEls = [];          // indexed by mirror index
	const probeStateByUrl = {};      // url -> 'loading' | 'ok' | 'fail'

	function probeStateOf( index ) {
		return probeStateByUrl[ mirrors[ index ] ] || 'idle';
	}

	function makeProbeRow( kind, i, label, badgeText ) {
		const row = document.createElement( 'button' );
		row.type = 'button';
		row.className = 'fs-probe__row' + ( kind === 'mirror' ? '' : ' fs-probe__row--embed' );
		row.dataset.kind = kind;
		row.dataset.server = i;
		row.setAttribute( 'aria-label', `Switch to ${ label }` );
		const name = document.createElement( 'span' );
		name.className = 'fs-probe__name';
		name.textContent = label;
		const badge = document.createElement( 'span' );
		badge.className = 'fs-probe__badge';
		badge.textContent = badgeText;
		row.appendChild( name );
		row.appendChild( badge );
		return row;
	}

	function buildProbeRows() {
		if ( ! probeList ) return;
		probeList.innerHTML = '';
		probeRowEls.length = 0;

		mirrors.forEach( ( _url, i ) => {
			const row = makeProbeRow( 'mirror', i, mirrorLabels[ i ] || `Server ${ i + 1 }`, '—' );
			probeList.appendChild( row );
			probeRowEls.push( row );
		} );
		mirrors.forEach( ( _url, i ) => setProbeState( i, probeStateOf( i ) ) );

		// Embed (iframe) servers are switchable too — but only after the direct sources came up
		// empty (or an embed is already active), so they never show while we're still looking.
		if ( primarySettled || backupIndex !== -1 || priorityIndex !== -1 ) {
			priorityServers.forEach( ( ps, i ) => probeList.appendChild( makeProbeRow( 'priority', i, ps.label, 'Embed' ) ) );
			backupServers.forEach( ( bs, i ) => probeList.appendChild( makeProbeRow( 'backup', i, bs.label, 'Embed' ) ) );
		}

		// Switch from plain spinner to probe list — only once there is something to list
		const hasRows = probeList.children.length > 0;
		const loaderDiv = overlay && overlay.querySelector( '.fs-player__loader' );
		if ( loaderDiv ) loaderDiv.hidden = hasRows;
		if ( probeEl )   probeEl.hidden = ! hasRows;
	}

	if ( probeList ) {
		probeList.addEventListener( 'click', ( e ) => {
			const row = e.target.closest( '.fs-probe__row' );
			if ( ! row ) return;
			e.preventDefault();
			e.stopPropagation();
			switchServerLive( row.dataset.kind, parseInt( row.dataset.server, 10 ) );
		} );
		// Keep pointer/touch input on the list from toggling the player's idle/controls handlers.
		probeList.addEventListener( 'pointerdown', ( e ) => e.stopPropagation() );
	}

	/**
	 * Switch server right now — from the loading/buffering screen or the Servers menu — even while
	 * the current server is still connecting. Supersedes the in-flight attempt (stale handlers are
	 * ignored via loadToken) and stops any later /stream response from overriding the choice.
	 *
	 * @param {'mirror'|'priority'|'backup'} kind
	 * @param {number} i index within that list
	 */
	/* ---- "Taking long? Switch server" hint ----
	 * After HINT_AFTER_S seconds of loading/buffering a small, dismissible bubble points at the
	 * Servers button (the circular-arrows icon). Works on touch and desktop; the bubble re-aims
	 * itself at the real button position so it is correct at any screen size / fullscreen.
	 * Closing it (×) or opening the Servers menu silences it for the rest of the session. */
	const HINT_AFTER_S = 5;
	const HINT_KEY = 'fstream_server_hint_off';
	let hintEl = null;
	let hintOff = false;
	let hintWait = 0;
	try { hintOff = sessionStorage.getItem( HINT_KEY ) === '1'; } catch ( e ) { /* storage blocked */ }

	function hintLoading() {
		return sourceLoaded && ( ! overlay.hidden || root.classList.contains( 'is-buffering' ) )
			&& ! root.classList.contains( 'fs-player--backup' ) && video.style.display !== 'none';
	}

	function positionHint() {
		if ( ! hintEl || ! mirrorToggle ) return;
		const frame = root.querySelector( '.fs-player__frame' ) || root;
		const fr = frame.getBoundingClientRect();
		const tr = mirrorToggle.getBoundingClientRect();
		if ( ! tr.width ) return;
		hintEl.style.bottom = Math.max( 8, fr.bottom - tr.top + 12 ) + 'px';
		const hr = hintEl.getBoundingClientRect();
		const cx = tr.left + tr.width / 2;
		// keep the bubble inside the frame, then aim the arrow at the button
		const left = Math.min( Math.max( cx - hr.width / 2, fr.left + 8 ), fr.right - hr.width - 8 );
		hintEl.style.left = ( left - fr.left ) + 'px';
		const ax = Math.min( Math.max( cx - left, 16 ), hr.width - 16 );
		hintEl.style.setProperty( '--fs-hint-arrow', ax + 'px' );
	}

	function showHint() {
		if ( hintOff || ! mirrorToggle ) return;
		if ( ! hintEl ) {
			hintEl = document.createElement( 'div' );
			hintEl.className = 'fs-server-hint';
			hintEl.setAttribute( 'role', 'status' );
			const txt = document.createElement( 'span' );
			txt.className = 'fs-server-hint__text';
			txt.textContent = 'Taking long? Tap the servers icon below to switch server.';
			const close = document.createElement( 'button' );
			close.type = 'button';
			close.className = 'fs-server-hint__close';
			close.setAttribute( 'aria-label', 'Dismiss' );
			close.textContent = '×';
			close.addEventListener( 'click', ( e ) => { e.stopPropagation(); dismissHint(); } );
			hintEl.addEventListener( 'pointerdown', ( e ) => e.stopPropagation() );
			hintEl.appendChild( txt );
			hintEl.appendChild( close );
			( root.querySelector( '.fs-player__frame' ) || root ).appendChild( hintEl );
		}
		hintEl.hidden = false;
		root.classList.add( 'fs-hint-active' );  // keeps the controls bar visible while we point at it
		mirrorToggle.classList.add( 'is-hint' );
		positionHint();
	}

	function hideHint() {
		if ( hintEl && ! hintEl.hidden ) hintEl.hidden = true;
		root.classList.remove( 'fs-hint-active' );
		if ( mirrorToggle ) mirrorToggle.classList.remove( 'is-hint' );
	}

	function dismissHint() {
		hintOff = true;
		try { sessionStorage.setItem( HINT_KEY, '1' ); } catch ( e ) { /* ignore */ }
		hideHint();
	}

	if ( mirrorToggle ) {
		mirrorToggle.addEventListener( 'click', () => { if ( hintEl && ! hintEl.hidden ) dismissHint(); } );
		setInterval( () => {
			if ( hintOff ) return;
			if ( hintLoading() ) {
				hintWait++;
				if ( hintWait >= HINT_AFTER_S ) { showHint(); positionHint(); }
			} else {
				hintWait = 0;
				hideHint();
			}
		}, 1000 );
		window.addEventListener( 'resize', positionHint );
		video.addEventListener( 'playing', () => { hintWait = 0; hideHint(); } );
	}

	function settlePrimary() {
		if ( primarySettled ) return;
		primarySettled = true;
		buildMirrorMenu(); // reveals the embed rows
	}

	function switchServerLive( kind, i ) {
		manualPick = true;
		closeMenus();
		if ( kind === 'priority' ) { loadPriorityServer( i ); return; }
		if ( kind === 'backup' )   { loadBackupServer( i );   return; }
		if ( i < 0 || i >= mirrors.length ) return;
		if ( backupIframe ) exitBackupMode();
		if ( unavailableBox ) unavailableBox.hidden = true;
		errorBox.hidden = true;
		playAfterLoad = true;
		video.pause();
		if ( ! hls ) { video.removeAttribute( 'src' ); video.load(); } // drop the old native download
		playMirror( i, true );
	}

	function setProbeState( index, state ) {
		// state: 'idle' | 'loading' | 'ok' | 'fail'
		if ( mirrors[ index ] !== undefined ) {
			if ( state === 'idle' ) delete probeStateByUrl[ mirrors[ index ] ];
			else probeStateByUrl[ mirrors[ index ] ] = state;
		}
		const row = probeRowEls[ index ];
		if ( ! row ) return;
		row.className = 'fs-probe__row';
		const badge = row.querySelector( '.fs-probe__badge' );
		switch ( state ) {
			case 'loading':
				row.classList.add( 'is-loading' );
				if ( badge ) badge.textContent = 'Checking';
				break;
			case 'ok':
				row.classList.add( 'is-ok' );
				if ( badge ) badge.textContent = '✓ Ready';
				break;
			case 'fail':
				row.classList.add( 'is-fail' );
				if ( badge ) badge.textContent = '✗ Failed';
				break;
			default:
				if ( badge ) badge.textContent = '—';
		}
	}

	function resetProbe() {
		const loaderDiv = overlay && overlay.querySelector( '.fs-player__loader' );
		if ( loaderDiv ) loaderDiv.hidden = false;
		if ( probeEl )   probeEl.hidden = true;
		probeRowEls.length = 0;
		Object.keys( probeStateByUrl ).forEach( ( k ) => delete probeStateByUrl[ k ] );
		if ( probeList ) probeList.innerHTML = '';
	}

	function highlightActiveMirror() {
		mirrorPanel.querySelectorAll( '[data-mirror]' ).forEach( ( btn ) => {
			// Active when this primary mirror is playing AND no embed (priority or backup) is active
			btn.classList.toggle( 'is-active',
				backupIndex === -1 && priorityIndex === -1 && parseInt( btn.dataset.mirror, 10 ) === mirrorIndex
			);
		} );
		mirrorPanel.querySelectorAll( '[data-priority]' ).forEach( ( btn ) => {
			btn.classList.toggle( 'is-active', parseInt( btn.dataset.priority, 10 ) === priorityIndex );
		} );
		mirrorPanel.querySelectorAll( '[data-backup]' ).forEach( ( btn ) => {
			btn.classList.toggle( 'is-active', parseInt( btn.dataset.backup, 10 ) === backupIndex );
		} );
	}

	/* ---------------------------- Subtitle menu (lazy-loaded) ---------------------------- */
	// <track> elements are ONLY created (and therefore only fetched/downloaded)
	// the moment the user actually selects that language — never upfront.
	// This matters doubly now that providers can return several variations
	// per language: pre-loading all of them would mean downloading every
	// single one on every page load, most of which nobody ever picks.

	const subtitleTrackEls = new Map(); // index -> <track> element, created on first use only
	let   activeSubtitleIndex = 'off';  // remembered across mirror switches
	const OFFSET_STEP         = 0.5;    // seconds per +/- press (Shift+click = 5 s)
	// The sync offset lives ON each subtitle object (sub._offset, seconds, + = later), so every
	// track keeps its own value — trying another English track starts from 0, and rebuilding the
	// menu (e.g. when more subtitles arrive) never loses it.

	function buildSubtitleMenu() {
		Array.from( video.querySelectorAll( 'track' ) ).forEach( ( t ) => t.remove() );
		subtitleTrackEls.clear();
		subtitlePanel.querySelectorAll( '[data-index]' ).forEach( ( el ) => el.remove() );
		subtitleSearch.value = '';
		subtitleNoMatch.hidden = true;

		if ( ! subtitles.length ) {
			subtitleEmpty.hidden = false;
			subtitleSearch.hidden = true;
			return;
		}
		subtitleEmpty.hidden = true;
		// Only worth showing the search box once there's a meaningful list to filter.
		subtitleSearch.hidden = subtitles.length < 6;

		// The backend already groups every variation of a language together
		// and sorts alphabetically with English first (see
		// FStream_Subtitles::group_and_sort() in inc/subtitles.php), so the
		// menu just renders subtitles[] in the order it arrives.
		subtitles.forEach( ( sub, i ) => {
			const btn = document.createElement( 'button' );
			btn.type = 'button';
			btn.className = 'fs-player__menu-item';
			btn.dataset.index = i;
			btn.dataset.searchText = ( sub.label + ' ' + sub.lang ).toLowerCase();
			btn.textContent = sub.label;
			btn.addEventListener( 'click', () => {
				setActiveSubtitle( i );
				closeMenus();
			} );
			subtitlePanel.appendChild( btn );
		} );

		const defaultLang = settings.defaultSubtitle && settings.defaultSubtitle !== 'off' ? settings.defaultSubtitle : null;
		const defaultIndex = defaultLang ? subtitles.findIndex( ( s ) => s.lang === defaultLang ) : -1;
		if ( defaultIndex !== -1 ) {
			setActiveSubtitle( defaultIndex ); // an explicit default is itself the "user asked for it" trigger
		} else {
			setActiveSubtitle( 'off' );
		}
	}

	function filterSubtitleMenu( query ) {
		const q = query.trim().toLowerCase();
		let visibleCount = 0;

		subtitlePanel.querySelectorAll( '[data-index]' ).forEach( ( btn ) => {
			const match = ! q || btn.dataset.searchText.includes( q );
			btn.hidden = ! match;
			if ( match ) visibleCount++;
		} );

		subtitleNoMatch.hidden = visibleCount > 0 || ! q;
	}

	subtitleSearch.addEventListener( 'input', ( e ) => filterSubtitleMenu( e.target.value ) );
	// Typing "en" shouldn't also toggle the player's keyboard shortcuts (space = play/pause, etc).
	subtitleSearch.addEventListener( 'keydown', ( e ) => {
		// Let D-pad navigation / Back keys reach the remote handler; swallow typing only.
		if ( [ 'ArrowUp', 'ArrowDown', 'Escape', 'GoBack', 'BrowserBack' ].includes( e.key ) ) return;
		e.stopPropagation();
	} );
	subtitleSearch.addEventListener( 'click', ( e ) => e.stopPropagation() );

	/* ---- Subtitle sync -------------------------------------------------------------
	 * The offset is applied by moving the loaded cues' start/end times in place.
	 * (The old approach rebuilt the file as a blob and swapped <track>.src; browsers keep
	 * the already-parsed cues of a loaded track, so the shifted copy never replaced them,
	 * and the +/- buttons also moved the cues the wrong way.)
	 * Original times are remembered on each cue (_fsS/_fsE), so any offset — including 0 —
	 * is always computed from the file's own timing, never accumulated.
	 * Positive = subtitles appear LATER, matching the "+" button ("Subtitle later").
	 * -------------------------------------------------------------------------- */

	function subOffset( index ) {
		const sub = subtitles[ index ];
		return sub && sub._offset ? sub._offset : 0;
	}

	/** Moves every cue of a track by `offset` seconds. Returns false while the cues haven't loaded yet. */
	function shiftTrackCues( trackEl, offset ) {
		const cues = trackEl && trackEl.track && trackEl.track.cues;
		if ( ! cues || ! cues.length ) return false;
		for ( let i = 0; i < cues.length; i++ ) {
			const cue = cues[ i ];
			if ( cue._fsS === undefined ) {
				cue._fsS = cue.startTime;
				cue._fsE = cue.endTime;
			}
			const start = Math.max( 0, cue._fsS + offset );
			const end   = Math.max( start + 0.05, cue._fsE + offset );
			// keep start <= end at every step while moving later or earlier
			if ( start > cue.endTime ) { cue.endTime = end; cue.startTime = start; }
			else                       { cue.startTime = start; cue.endTime = end; }
		}
		return true;
	}

	/** Update the offset number shown in the panel, and show/hide the row. */
	function updateSyncDisplay( subtitleActive ) {
		const syncRow = subtitlePanel.querySelector( '.fs-sync-row' );
		const display = subtitlePanel.querySelector( '.fs-sync-value' );
		if ( ! syncRow || ! display ) return;

		// Show sync row only when a subtitle track is active
		const isOn = subtitleActive !== undefined ? subtitleActive : ( activeSubtitleIndex !== 'off' );
		syncRow.classList.toggle( 'is-visible', isOn );

		const offset = isOn ? subOffset( activeSubtitleIndex ) : 0;
		const sign = offset > 0 ? '+' : '';
		display.textContent = sign + offset.toFixed( 1 ) + 's';
		display.classList.toggle( 'is-offset', offset !== 0 );
	}

	/** + / − / Reset: change the active track's offset and apply it to its cues right away. */
	function nudgeSubtitle( delta, reset ) {
		if ( activeSubtitleIndex === 'off' || ! subtitles[ activeSubtitleIndex ] ) return;
		const sub = subtitles[ activeSubtitleIndex ];
		sub._offset = reset ? 0 : Math.round( ( ( sub._offset || 0 ) + delta ) * 10 ) / 10;
		const trackEl = subtitleTrackEls.get( activeSubtitleIndex );
		if ( trackEl ) shiftTrackCues( trackEl, sub._offset ); // not loaded yet? its 'load' handler applies sub._offset
		updateSyncDisplay();
	}

	function setActiveSubtitle( index ) {
		// Remember the choice so mirror switches can re-apply it automatically.
		activeSubtitleIndex = index;

		// Client-extracted subtitle: fetch it (direct → proxy) into a blob: URL first,
		// then re-run this function. Done only on selection, never for the whole list.
		if ( index !== 'off' && subtitles[ index ] && subtitles[ index ].remote && ! subtitles[ index ].resolved && ! subtitles[ index ].failed ) {
			const pendingSub = subtitles[ index ];
			cxResolveSub( pendingSub ).then( () => {
				if ( activeSubtitleIndex === index && subtitles[ index ] === pendingSub && pendingSub.resolved ) setActiveSubtitle( index );
			} );
			return;
		}
		// Turn everything off first (cheap — no network, just toggles mode on
		// whatever tracks have already been created from a previous selection).
		subtitleTrackEls.forEach( ( trackEl ) => ( trackEl.track.mode = 'disabled' ) );

		if ( index !== 'off' && subtitles[ index ] ) {
			let trackEl = subtitleTrackEls.get( index );
			if ( ! trackEl ) {
				// First time this language is selected — fetch it now, not before.
				trackEl = document.createElement( 'track' );
				trackEl.kind = 'subtitles';
				trackEl.label = subtitles[ index ].label;
				trackEl.srclang = subtitles[ index ].lang;
				trackEl.src = subtitles[ index ].url;
				// Cues arrive asynchronously; apply this track's saved offset the moment they do.
				trackEl.addEventListener( 'load', () => {
					const off = subOffset( index );
					if ( off !== 0 ) shiftTrackCues( trackEl, off );
				} );
				video.appendChild( trackEl );
				subtitleTrackEls.set( index, trackEl );
			}
			trackEl.track.mode = 'showing';
			if ( subOffset( index ) !== 0 ) shiftTrackCues( trackEl, subOffset( index ) ); // already-loaded track
		}

		subtitlePanel.querySelectorAll( '[data-index], [data-lang="off"]' ).forEach( ( el ) => {
			const isOffBtn = el.dataset.lang === 'off';
			el.classList.toggle( 'is-active', isOffBtn ? index === 'off' : parseInt( el.dataset.index, 10 ) === index );
		} );

		// Highlight the CC button itself when subtitles are on
		if ( subtitleToggle ) {
			subtitleToggle.classList.toggle( 'is-cc-on', index !== 'off' );
			subtitleToggle.setAttribute( 'aria-label', index === 'off'
				? 'Subtitles / Closed Captions (Off)'
				: 'Subtitles / Closed Captions (On)'
			);
		}
		// Show or hide the sync row depending on whether a subtitle is now active
		updateSyncDisplay( index !== 'off' );
	}

	subtitlePanel.addEventListener( 'click', ( e ) => {
		const offBtn = e.target.closest( '[data-lang="off"]' );
		if ( offBtn ) {
			setActiveSubtitle( 'off' );
			closeMenus();
		}

		// Sync +/- / Reset buttons (Shift+click = 5 s steps)
		const step = e.shiftKey ? 5 : OFFSET_STEP;
		if ( e.target.closest( '.fs-sync-plus' ) )  nudgeSubtitle( step );
		if ( e.target.closest( '.fs-sync-minus' ) ) nudgeSubtitle( -step );
		if ( e.target.closest( '.fs-sync-reset' ) ) nudgeSubtitle( 0, true );
	} );

	/* ---------------------------- Quality menu ---------------------------- */

	function buildQualityMenu( levels ) {
		qualityPanel.querySelectorAll( '[data-level]:not([data-level="-1"])' ).forEach( ( el ) => el.remove() );
		if ( ! levels || ! levels.length ) return;

		// Insert new level buttons right after "Auto" — appendChild would otherwise
		// drop them at the very end of the panel, after the Audio Boost section.
		let insertAfter = qualityPanel.querySelector( '[data-level="-1"]' );

		levels.forEach( ( level, i ) => {
			const btn = document.createElement( 'button' );
			btn.type = 'button';
			btn.className = 'fs-player__menu-item';
			btn.dataset.level = i;
			btn.textContent = `${level.height}p`;
			btn.addEventListener( 'click', () => {
				hls.currentLevel = i;
				highlightQuality( i );
				closeMenus();
			} );
			insertAfter.insertAdjacentElement( 'afterend', btn );
			insertAfter = btn; // keep list order: Auto, level0, level1, level2…
		} );

		qualityPanel.querySelector( '[data-level="-1"]' ).onclick = () => {
			hls.currentLevel = -1;
			highlightQuality( -1 );
			closeMenus();
		};
	}

	function highlightQuality( level ) {
		qualityPanel.querySelectorAll( '[data-level]' ).forEach( ( el ) => {
			el.classList.toggle( 'is-active', parseInt( el.dataset.level, 10 ) === level );
		} );
	}

	/* ---------------------------- Audio boost (Web Audio gain) ----------------------------
	 * <video>.volume caps at 1.0 by spec, so boosting past 100% requires routing the
	 * element's audio through a Web Audio GainNode. createMediaElementSource() can only
	 * ever be called ONCE per <video> for its lifetime — calling it twice throws — so the
	 * graph is built lazily on first use and reused after that.
	 *
	 * Requires the video element to be CORS-clean (crossorigin="anonymous" is set in
	 * player.php) and, for direct-play MP4 mirrors, that the actual response sends
	 * Access-Control-Allow-Origin. If the source taints the element, .connect()/graph
	 * construction still succeeds but audio may go silent — we catch and fall back to
	 * "Normal" rather than leaving playback broken.
	 */
	const BOOST_KEY = 'fstream_audio_boost';
	let audioCtx = null;
	let gainNode = null;
	let boostGraphReady = false;
	let boostGraphFailed = false;

	function ensureBoostGraph() {
		if ( boostGraphReady || boostGraphFailed ) return boostGraphReady;
		try {
			const AudioCtx = window.AudioContext || window.webkitAudioContext;
			if ( ! AudioCtx ) { boostGraphFailed = true; return false; }
			audioCtx = new AudioCtx();
			const source = audioCtx.createMediaElementSource( video );
			gainNode = audioCtx.createGain();
			// Compressor after the gain stage so boosted audio doesn't clip/distort at 200-300%.
			const compressor = audioCtx.createDynamicsCompressor();
			// Browser defaults (-24dB threshold, 12:1) squash ordinary dialogue and make audio
			// pump/crackle, worst on weak TV decoders. Use it purely as a peak limiter.
			compressor.threshold.value = -2;
			compressor.knee.value      = 0;
			compressor.ratio.value     = 20;
			compressor.attack.value    = 0.003;
			compressor.release.value   = 0.25;
			source.connect( gainNode );
			gainNode.connect( compressor );
			compressor.connect( audioCtx.destination );
			boostGraphReady = true;
			return true;
		} catch ( e ) {
			boostGraphFailed = true;
			return false;
		}
	}

	function applyAudioBoost( factor ) {
		if ( factor === 1 ) {
			// Stay on the plain <video> audio path until the user actually asks for a
			// boost — avoids building the Web Audio graph (and its CORS requirement)
			// for the common case where nobody touches this feature.
			if ( gainNode ) gainNode.gain.value = 1;
			highlightBoost( 1 );
			try { localStorage.setItem( BOOST_KEY, '1' ); } catch ( e ) {}
			return;
		}
		if ( ! ensureBoostGraph() ) {
			// CORS-tainted source or no Web Audio support — silently stay at 100%.
			highlightBoost( 1 );
			return;
		}
		if ( audioCtx.state === 'suspended' ) audioCtx.resume();
		gainNode.gain.value = factor;
		highlightBoost( factor );
		try { localStorage.setItem( BOOST_KEY, String( factor ) ); } catch ( e ) {}
	}

	function highlightBoost( factor ) {
		qualityPanel.querySelectorAll( '[data-boost]' ).forEach( ( el ) => {
			el.classList.toggle( 'is-active', parseFloat( el.dataset.boost ) === factor );
		} );
	}

	qualityPanel.querySelectorAll( '[data-boost]' ).forEach( ( btn ) => {
		btn.addEventListener( 'click', () => applyAudioBoost( parseFloat( btn.dataset.boost ) ) );
	} );

	// Restore a saved boost preference on load (deferred to first play via a one-time
	// 'play' listener, since AudioContext must be created/resumed off a user gesture).
	( function restoreAudioBoostPref() {
		let saved = 1;
		try { saved = parseFloat( localStorage.getItem( BOOST_KEY ) ) || 1; } catch ( e ) {}
		if ( saved === 1 || IS_TV ) return; // never auto-build the Web Audio graph on TVs
		video.addEventListener( 'play', function onFirstPlay() {
			video.removeEventListener( 'play', onFirstPlay );
			applyAudioBoost( saved );
		} );
	} )();

	/* ---------------------------- Cast (Chromecast / AirPlay) ----------------------------
	 * Two independent, mutually-exclusive browser APIs — a device only ever supports one:
	 *   - Remote Playback API (video.remote): Chrome/Edge desktop + Android, casts to
	 *     Chromecast and other Cast-capable devices via the browser's native picker.
	 *   - webkitShowPlaybackTargetPicker: Safari desktop + iOS, casts via AirPlay.
	 *
	 * Shown on CAPABILITY, not live availability. video.remote.watchAvailability() only
	 * fires "available" after the browser's mDNS device discovery finds something on the
	 * LAN — which is commonly blocked by Wi-Fi client isolation, VPNs, or corporate
	 * networks, and can just never fire even though casting works fine. Gating visibility
	 * on that left the button permanently hidden for people who could actually cast. So:
	 * show the button whenever the API exists at all, and let the browser's own native
	 * picker say "no devices found" if there's genuinely nothing nearby — same as YouTube.
	 *
	 * IMPORTANT CAVEAT (mobile Chrome specifically): when prompt() finds no device, desktop
	 * Chrome shows a native "No devices found" popup, but mobile Chrome often rejects with
	 * zero visible UI at all — so a tap that "does nothing" is frequently just "no Chromecast
	 * on this network," not a broken button. The tooltip below exists specifically to make
	 * that distinguishable instead of silently swallowing it like the previous version did.
	 */
	let castTipEl = null;
	function showCastTip( msg ) {
		if ( ! castTipEl ) {
			castTipEl = document.createElement( 'div' );
			castTipEl.className = 'fs-cast-tip';
			root.querySelector( '.fs-player__frame' ).appendChild( castTipEl );
		}
		castTipEl.textContent = msg;
		castTipEl.classList.add( 'is-visible' );
		clearTimeout( castTipEl._hideTimer );
		castTipEl._hideTimer = setTimeout( () => castTipEl.classList.remove( 'is-visible' ), 3200 );
	}

	// Lazy-loads the Google Cast Web Sender SDK (only when the user actually clicks
	// Cast, so nobody pays for this script on a normal play-and-watch visit) and
	// initializes it against the Default Media Receiver — no Google Cast developer
	// registration/app ID needed for plain HLS/MP4 playback.
	let castSdkReady = null;
	function loadCastSdk() {
		if ( castSdkReady ) return castSdkReady;
		castSdkReady = new Promise( ( resolve, reject ) => {
			if ( window.chrome && window.chrome.cast && window.chrome.cast.isAvailable ) {
				resolve();
				return;
			}
			window[ '__onGCastApiAvailable' ] = ( isAvailable ) => {
				if ( ! isAvailable ) { reject( new Error( 'Cast API unavailable' ) ); return; }
				try {
					window.cast.framework.CastContext.getInstance().setOptions( {
						receiverApplicationId: window.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
						autoJoinPolicy: window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
					} );
					resolve();
				} catch ( e ) { reject( e ); }
			};
			const s = document.createElement( 'script' );
			s.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
			s.onerror = () => reject( new Error( 'Failed to load Cast SDK' ) );
			document.head.appendChild( s );
		} );
		return castSdkReady;
	}

	// Sends the real manifest/file URL to the Chromecast hardware directly — this is
	// the piece video.remote.prompt() can never do for an hls.js stream (see comment
	// on the click handler below).
	function castCurrentSourceToChromecast() {
		return loadCastSdk().then( () => {
			const castContext = window.cast.framework.CastContext.getInstance();
			return castContext.requestSession().then( () => {
				const session = castContext.getCurrentSession();
				if ( ! session ) throw new Error( 'No active cast session' );
				if ( ! currentSourceUrl ) throw new Error( 'No source loaded yet' );
				const mediaInfo = new window.chrome.cast.media.MediaInfo(
					currentSourceUrl,
					currentSourceIsDirectPlay ? 'video/mp4' : 'application/x-mpegurl'
				);
				mediaInfo.streamType = window.chrome.cast.media.StreamType.BUFFERED;
				const request = new window.chrome.cast.media.LoadRequest( mediaInfo );
				request.currentTime = video.currentTime || 0; // resume roughly where the tab is
				return session.loadMedia( request );
			} );
		} );
	}

	if ( castBtn ) {
		if ( window.WebKitPlaybackTargetAvailabilityEvent ) {
			// Safari / AirPlay — always show; track live availability just for the
			// tooltip message, not for hiding the button (see caveat above).
			let airplayAvailable = null; // null = unknown yet, browser hasn't reported
			video.addEventListener( 'webkitplaybacktargetavailabilitychanged', ( e ) => {
				airplayAvailable = e.availability === 'available';
			} );
			castBtn.hidden = false;
			castBtn.addEventListener( 'click', () => {
				if ( typeof video.webkitShowPlaybackTargetPicker !== 'function' ) return;
				if ( airplayAvailable === false ) {
					showCastTip( 'No AirPlay devices found on this network.' );
					return;
				}
				video.webkitShowPlaybackTargetPicker();
			} );
		} else if ( video.remote && typeof video.remote.prompt === 'function' ) {
			// Chrome/Edge / Chromecast — uses the real Google Cast Sender SDK, NOT
			// video.remote.prompt(). Remote Playback API can only hand off to a
			// Chromecast when video.src is a normal http(s) URL; hls.js instead drives
			// the element through a blob: MediaSource URL that only exists in this
			// tab's memory, so prompt() reliably fails for every HLS stream regardless
			// of network/device state — that's the "Casting isn't available" toast
			// people were hitting. The Cast SDK sidesteps this entirely by sending the
			// real manifest/file URL (currentSourceUrl) straight to the Chromecast
			// hardware, which then fetches it itself — same as a native Cast button.
			castBtn.hidden = false;
			castBtn.addEventListener( 'click', () => {
				castBtn.classList.add( 'is-connecting' );
				castCurrentSourceToChromecast()
					.catch( ( err ) => {
						// eslint-disable-next-line no-console
						console.warn( '[FStream] Cast failed:', err && ( err.code || err.name ), err && ( err.description || err.message ) );
						const code = err && err.code;
						if ( code === 'cancel' ) return; // user closed the device picker — not an error
						const msg = ( code === 'receiver_unavailable' )
							? 'No cast devices found on this network.'
							: 'Casting isn\u2019t available right now.';
						showCastTip( msg );
					} )
					.finally( () => castBtn.classList.remove( 'is-connecting' ) );
			} );
		} else {
			castBtn.hidden = true; // API not supported in this browser at all
		}
	}

	/* ---------------------------- Menu open/close ---------------------------- */

	// Unified approach that works correctly on both mobile and desktop:
	//
	// OPEN:  pointerdown on the toggle button (fires before document click,
	//        so the flag is set before any close listener can react).
	//
	// CLOSE: document 'pointerdown' — fires on every tap/click OUTSIDE the
	//        panel. We check contains() so scrolling inside the panel, clicking
	//        inside it, or anything inside a toggle button never triggers a close.
	//        Using pointerdown (not click or touchstart) avoids:
	//          - the synthetic click browsers fire after a scroll/drag on mobile
	//          - the 300ms tap-delay browsers add to click events on some mobile browsers
	//          - touchstart's passive-listener limitation (can't call stopPropagation)
	//
	// IDLE:  resetIdle() guards against hiding the controls while a panel is open
	//        (see that function below).
	//
	// POSITION (mobile): on ≤640px screens the panel is position:fixed. We
	//        calculate bottom/right from the toggle button's viewport rect so
	//        the panel always appears directly above its button, regardless of
	//        what ancestor overflow:hidden rules exist on the page.

	/**
	 * Positions a fixed panel relative to its toggle button on mobile.
	 * Called AFTER panel.hidden = false so offsetWidth/offsetHeight are real.
	 *
	 * Logic:
	 *  - Measures the actual site header height so the panel never slides behind it.
	 *  - Prefer opening UPWARD (above the button) — caps max-height to the space
	 *    between the button's top edge and the bottom of the site header.
	 *  - If there isn't enough room above, open DOWNWARD (below the button) instead.
	 *  - Clamp horizontally so the panel never overflows left/right screen edges.
	 */
	function positionPanel( btn, panel ) {
		if ( window.innerWidth > 640 ) return;

		const MARGIN = 8;  // min gap from any viewport/header edge
		const GAP    = 6;  // gap between button edge and panel edge
		const vw     = window.innerWidth;
		const vh     = window.innerHeight;
		const rect   = btn.getBoundingClientRect();
		const pw     = panel.offsetWidth  || 200;
		const ph     = panel.offsetHeight || 200;

		// ── Measure the site header so we never overlap it ───────────────────────
		// Try the theme's header element first, then fall back to any <header>.
		const headerEl = document.getElementById( 'fs-header' )
			|| document.querySelector( 'header.fs-header' )
			|| document.querySelector( 'header' );
		const headerBottom = headerEl
			? headerEl.getBoundingClientRect().bottom + MARGIN
			: MARGIN;
		// topBoundary = the lowest y-coordinate the panel's top edge may reach.
		const topBoundary = Math.max( MARGIN, headerBottom );

		// ── Horizontal: align right edge to button's right edge, clamped ─────────
		const rightIdeal = vw - rect.right;
		const leftEdge   = vw - rightIdeal - pw;
		let   right;
		if ( leftEdge < MARGIN ) {
			right = Math.max( MARGIN, vw - pw - MARGIN );
		} else {
			right = Math.max( MARGIN, rightIdeal );
		}

		// ── Vertical: prefer upward, fall back to downward ───────────────────────
		// spaceAbove = room between the header's bottom edge and the button's top edge.
		const spaceAbove = rect.top - topBoundary;
		const spaceBelow = vh - rect.bottom - MARGIN;

		// Reset any previous inline overrides so we start clean each time.
		panel.style.removeProperty( 'top' );
		panel.style.removeProperty( 'bottom' );

		if ( spaceAbove >= 80 || spaceAbove >= spaceBelow ) {
			// ── Open upward ──────────────────────────────────────────────────────
			// Cap height so panel's top edge never goes above topBoundary.
			const maxH = Math.max( 80, spaceAbove - GAP );
			panel.style.maxHeight = `${maxH}px`;

			// --panel-bottom = distance from viewport bottom to the panel's bottom edge.
			// We want the panel's bottom = viewport bottom − (vh − rect.top) − GAP
			//   = rect.top − GAP  ... measured from the bottom of the viewport:
			const bottom = vh - rect.top + GAP;
			panel.style.setProperty( '--panel-bottom', `${bottom}px` );
			panel.style.top    = 'auto';
			panel.style.bottom = '';   // let CSS var handle it
		} else {
			// ── Open downward ────────────────────────────────────────────────────
			const maxH = Math.max( 80, spaceBelow - GAP );
			panel.style.maxHeight = `${maxH}px`;

			const top = rect.bottom + GAP;
			panel.style.top    = `${top}px`;
			panel.style.bottom = 'auto';
			panel.style.setProperty( '--panel-bottom', 'auto' );
		}

		panel.style.setProperty( '--panel-right', `${right}px` );
	}

	[ [ subtitleToggle, subtitlePanel ], [ qualityToggle, qualityPanel ], [ mirrorToggle, mirrorPanel ] ].forEach(
		( [ btn, panel ] ) => {
			// Opens/closes the panel. `viaKeyboard` is true for D-pad OK / Enter, where the
			// browser fires only a 'click' (never a pointerdown) — before, those menus could
			// not be opened with a TV remote at all.
			const toggleMenu = ( viaKeyboard ) => {
				const opening = panel.hidden;
				closeMenus();
				if ( opening ) {
					panel.hidden = false;
					positionPanel( btn, panel ); // must run after hidden = false so offsetWidth is available
					btn.setAttribute( 'aria-expanded', 'true' );
					root.classList.remove( 'is-idle' );
					clearTimeout( idleTimer );
					if ( viaKeyboard ) {
						const first = panel.querySelector( '.is-active:not([hidden])' ) || navItems( panel )[ 0 ];
						if ( first ) first.focus();
					}
				} else if ( viaKeyboard ) {
					btn.focus();
				}
				// Opening any menu already ran closeMenus() above, and closing/opening
				// both change which panels are hidden — either way the centre pause
				// button's visibility needs re-checking so it can't sit beneath (or
				// peek out next to) an open panel where a stray tap could hit it.
				updateCenterToggleVisibility();
			};
			btn.addEventListener( 'pointerdown', ( e ) => {
				e.stopPropagation(); // don't let document pointerdown close us immediately
				toggleMenu( false );
			} );
			btn.addEventListener( 'click', ( e ) => {
				if ( e.detail !== 0 ) return; // real pointer click: pointerdown already handled it
				toggleMenu( true );
			} );
		}
	);

	// Prevent any pointerdown inside a panel from bubbling to the document
	// close listener — this is what makes scroll work without closing the menu.
	[ subtitlePanel, qualityPanel, mirrorPanel ].forEach( ( panel ) => {
		panel.addEventListener( 'pointerdown', ( e ) => e.stopPropagation() );
	} );

	// Close when the user starts a click/tap anywhere outside a panel or its toggle.
	document.addEventListener( 'pointerdown', ( e ) => {
		const panels  = [ subtitlePanel, qualityPanel, mirrorPanel ];
		const toggles = [ subtitleToggle, qualityToggle, mirrorToggle ];
		const anyOpen = panels.some( ( p ) => ! p.hidden );
		if ( ! anyOpen ) return;

		// Is the pointer inside any open panel or its toggle button?
		const insidePanel  = panels.some( ( p ) => ! p.hidden && p.contains( e.target ) );
		const insideToggle = toggles.some( ( b ) => b.contains( e.target ) );
		if ( ! insidePanel && ! insideToggle ) {
			closeMenus();
		}
	} );

	function closeMenus() {
		[ subtitlePanel, qualityPanel, mirrorPanel ].forEach( ( p ) => ( p.hidden = true ) );
		[ subtitleToggle, qualityToggle, mirrorToggle ].forEach( ( b ) => b.setAttribute( 'aria-expanded', 'false' ) );
		updateCenterToggleVisibility();
	}

	// NOTE: closing after a selection is handled by each item's own click
	// handler calling closeMenus() directly (see mirror/backup buttons,
	// quality/level buttons, subtitle language buttons, and the subtitle
	// "Off" button). This used to be a single generic 'pointerup' listener
	// here that deferred closeMenus() by one requestAnimationFrame — but on
	// mobile, the browser's synthetic 'click' event can fire *after* that
	// frame, and a click whose target has already been hidden gets silently
	// dropped by some mobile browsers. That produced an intermittent bug
	// where a tap would close the menu without actually selecting anything.
	// Closing synchronously inside each item's own click handler removes
	// the race entirely.

	/* ---------------------------- Playback controls ---------------------------- */

	playPauseBtn.addEventListener( 'click', () => {
		const wasPlaying = ! video.paused;
		togglePlay();
		showCenterFlash( ! wasPlaying ); // flash play if was paused, pause if was playing
	} );
	// The one other deliberate way to pause mid-playback: a persistent button
	// in the middle of the video, visible whenever the controls bar is (see
	// syncPlayIcon()'s has-center-toggle class + the CSS rule on it). This
	// exists specifically so pausing is never a side effect of clicking the
	// video area itself — see the video 'click' handler below.
	if ( centerToggleBtn ) {
		centerToggleBtn.addEventListener( 'click', ( e ) => {
			e.stopPropagation();
			video.pause();
			showCenterFlash( false );
		} );
	}
	video.addEventListener( 'click', () => {
		// Paused → a click always plays immediately, same as before.
		if ( video.paused ) {
			togglePlay();
			showCenterFlash( true );
			return;
		}
		// Playing → clicking the bare video area never pauses. It only
		// reveals/refreshes the controls (and, with them, the centre pause
		// button above) — same result whether the controls were already
		// showing or had just gone idle. This is deliberate: the video area
		// doubling as a pause button meant a stray click while reaching for
		// the subtitle/quality menu — or, on TVs, any remote click at all —
		// paused the video instead of just showing the controls. Pausing
		// now only ever happens via the control-bar button or the centre
		// pause button, both explicit clicks on an actual pause control.
		resetIdle();
	} );

	function togglePlay() {
		if ( video.paused ) {
			video.play();
		} else {
			video.pause();
		}
	}

	/* ---------------------------- Seek ±10s (desktop buttons + mobile double-tap) ---------------------------- */

	function seek( deltaSeconds ) {
		if ( ! video.duration ) return;
		video.currentTime = Math.max( 0, Math.min( video.duration, video.currentTime + deltaSeconds ) );
		resetIdle(); // seeking should also reveal the controls briefly, same as any interaction
	}

	seekBackBtn.addEventListener( 'click', () => seek( -10 ) );
	seekForwardBtn.addEventListener( 'click', () => seek( 10 ) );

	// Mobile double-tap-to-seek: tap left half twice quickly = -10s, right half = +10s.
	// A single tap on either zone still falls through to the video's own 'click'
	// listener (tap zones sit directly over the video, not inside it, but a
	// single tap here should behave the same way: reveal/refresh the controls,
	// never pause) so tapping once to reveal controls keeps working.
	function setupTapZone( zoneEl, flashEl, delta ) {
		if ( ! zoneEl ) return;
		let lastTap = 0;
		let tapCount = 0;
		let singleTapTimer = null;

		function showFlash() {
			flashEl.classList.remove( 'is-flashing' );
			// Force reflow so the animation restarts on rapid consecutive taps.
			void flashEl.offsetWidth;
			flashEl.classList.add( 'is-flashing' );
		}

		zoneEl.addEventListener( 'click', ( e ) => {
			const now = Date.now();
			const isDoubleTap = now - lastTap < 350;
			lastTap = now;

			if ( isDoubleTap ) {
				clearTimeout( singleTapTimer );
				tapCount = 0;
				seek( delta );
				showFlash();
			} else {
				tapCount++;
				const myCount = tapCount;
				singleTapTimer = setTimeout( () => {
					// No second tap arrived in time — treat it as a normal single
					// tap, same as tapping anywhere else on the video: while
					// paused it resumes (rare here, since the pause cover
					// intercepts taps at that point); while playing it only
					// reveals/refreshes the controls, it never pauses.
					if ( myCount === tapCount ) {
						if ( video.paused ) {
							togglePlay();
							showCenterFlash( true );
						} else {
							resetIdle();
						}
					}
				}, 350 );
			}
		} );
	}

	setupTapZone( tapZoneLeft, tapFlashLeft, -10 );
	setupTapZone( tapZoneRight, tapFlashRight, 10 );

	/**
	 * Single source of truth for whether the persistent centre pause button
	 * should be visible/clickable. Kept separate from syncPlayIcon() because
	 * it also needs to react to the subtitle/quality/servers menus opening
	 * and closing, not just play/pause state — otherwise the button stays
	 * showing (and clickable) underneath those panels, which on a small
	 * embed or a phone screen means a tap meant for a menu item can land on
	 * "pause" instead. This is our own player's control, so it applies the
	 * same way on the watch page and on /embed/ — the one time it's hidden
	 * regardless of the above is "backup mode" (fs-player--backup), where a
	 * *third-party* server's own iframe is loaded in place of our player and
	 * we have no business showing our pause button over someone else's UI.
	 */
	function updateCenterToggleVisibility() {
		const playing = ! video.paused && ! video.ended;
		const started = video.currentTime > 0;
		const anyMenuOpen = [ subtitlePanel, qualityPanel, mirrorPanel ].some( ( p ) => ! p.hidden );
		const inBackupMode = root.classList.contains( 'fs-player--backup' );
		root.classList.toggle( 'has-center-toggle', playing && started && ! inBackupMode && ! anyMenuOpen );
	}

	/**
	 * Single source of truth for the play/pause button icon + aria-label.
	 * Uses a CSS class toggle (.is-playing on the button) instead of the
	 * [hidden] attribute so there is no author-CSS vs UA-stylesheet specificity
	 * fight — .is-playing specificity (1,2,0) always beats the base rule (1,1,0).
	 *
	 * Also manages the mid-playback pause cover overlay.
	 */
	function syncPlayIcon() {
		const playing = ! video.paused && ! video.ended;
		playPauseBtn.classList.toggle( 'is-playing', playing );
		playPauseBtn.setAttribute( 'aria-label', playing ? 'Pause' : 'Play' );

		const started = video.currentTime > 0;

		// ── Centre pause button ──────────────────────────────────────────
		updateCenterToggleVisibility();

		// ── Pause cover ──────────────────────────────────────────────────
		// Only show after the video has actually started (currentTime > 0)
		// and while not ended, not buffering from scratch, and splash is gone.
		if ( pauseCover ) {
			const showCover = ! playing && started && ! video.ended && splash?.hidden !== false;

			if ( showCover ) {
				pauseCover.removeAttribute( 'hidden' );
				pauseCover.setAttribute( 'aria-hidden', 'false' );
				// Next frame so the transition plays (opacity 0→1)
				requestAnimationFrame( () => pauseCover.classList.add( 'is-visible' ) );
			} else if ( ! pauseCover.hasAttribute( 'hidden' ) ) {
				// Fade out then hide
				pauseCover.classList.remove( 'is-visible' );
				pauseCover.classList.add( 'is-hiding' );
				pauseCover.setAttribute( 'aria-hidden', 'true' );
				pauseCover.addEventListener( 'transitionend', () => {
					pauseCover.setAttribute( 'hidden', '' );
					pauseCover.classList.remove( 'is-hiding' );
				}, { once: true } );
			}
		}
	}

	// Clicking anywhere on the pause cover resumes playback
	if ( pauseCover ) {
		pauseCover.addEventListener( 'click', () => {
			video.play().catch( () => {} );
		} );
	}

	video.addEventListener( 'play', showBrandIntro, { once: true } );
	video.addEventListener( 'play',          () => { syncPlayIcon(); root.classList.remove( 'is-buffering' ); } );
	video.addEventListener( 'pause',         () => { syncPlayIcon(); root.classList.remove( 'is-buffering' ); } );
	video.addEventListener( 'playing',       () => { syncPlayIcon(); root.classList.remove( 'is-buffering' ); } );
	video.addEventListener( 'ended',         syncPlayIcon );
	video.addEventListener( 'loadedmetadata',syncPlayIcon );
	// timeupdate fires ~4× per second while playing — catches any race where
	// the icon wasn't updated when play started (e.g. autoplay before listeners ready).
	video.addEventListener( 'timeupdate',    syncPlayIcon );

	video.addEventListener( 'waiting', () => {
		// Only show buffering spinner if the video has started playing —
		// not during the initial source-loading overlay phase.
		if ( video.currentTime > 0 ) {
			root.classList.add( 'is-buffering' );
		}
	} );
	video.addEventListener( 'stalled', () => {
		if ( video.currentTime > 0 ) root.classList.add( 'is-buffering' );
	} );
	video.addEventListener( 'canplay', () => {
		root.classList.remove( 'is-buffering' );
	} );

	/* ── Centre play/pause flash (tap feedback on the video area) ──────────────
	   When the user taps/clicks the video (not a control button), flash a large
	   play or pause icon in the centre so it's clear the action registered.      */
	const centerFlash = document.getElementById( 'fs-center-flash' );
	let centerFlashTimer = null;

	function showCenterFlash( isPlaying ) {
		if ( ! centerFlash ) return;
		clearTimeout( centerFlashTimer );
		centerFlash.dataset.state = isPlaying ? 'play' : 'pause';
		centerFlash.classList.remove( 'is-flashing' );
		void centerFlash.offsetWidth; // force reflow so animation restarts
		centerFlash.classList.add( 'is-flashing' );
		centerFlashTimer = setTimeout( () => centerFlash.classList.remove( 'is-flashing' ), 600 );
	}

	// Track last non-zero volume so we can restore it when unmuting
	let lastVolume = 1;

	// Restore persisted volume/mute preference immediately (before any autoplay logic).
	loadVolumePrefs();

	function syncVolumeUI() {
		const muted = video.muted || video.volume === 0;
		// Show visually-zero slider when muted, real volume when not
		volumeSlider.value = muted ? 0 : video.volume;
		muteBtn.setAttribute( 'aria-label', muted ? 'Unmute' : 'Mute' );
		muteBtn.classList.toggle( 'is-muted', muted );
	}

	muteBtn.addEventListener( 'click', () => {
		if ( video.muted || video.volume === 0 ) {
			// Unmute: restore previous volume (minimum 0.1 so slider isn't silent)
			video.muted = false;
			video.volume = lastVolume > 0 ? lastVolume : 1;
		} else {
			lastVolume = video.volume > 0 ? video.volume : 1;
			video.muted = true;
		}
		saveVolumePrefs();
	} );

	volumeSlider.addEventListener( 'input', () => {
		const val = parseFloat( volumeSlider.value );
		if ( val > 0 ) lastVolume = val;
		video.volume = val;
		video.muted = val === 0;
		saveVolumePrefs();
	} );

	// Keep slider in sync with any external mute changes (autoplay mute, keyboard 'm', etc.)
	// Also persist when the video element itself changes mute state (e.g. autoplay policy).
	video.addEventListener( 'volumechange', () => {
		syncVolumeUI();
		saveVolumePrefs();
	} );

	const progressHandle = document.getElementById( 'fs-player-handle' );

	video.addEventListener( 'timeupdate', () => {
		if ( ! video.duration ) return;
		const pct = ( video.currentTime / video.duration ) * 100;
		progressPlayed.style.width = `${pct}%`;
		if ( progressHandle ) progressHandle.style.left = `${pct}%`;
		timeEl.textContent = `${formatTime( video.currentTime )} / ${formatTime( video.duration )}`;
		saveProgress();
	} );

	video.addEventListener( 'progress', () => {
		if ( ! video.buffered.length || ! video.duration ) return;
		const end = video.buffered.end( video.buffered.length - 1 );
		progressBuffered.style.width = `${( end / video.duration ) * 100}%`;
	} );

	// Progress bar scrubbing — supports both click and touch/drag on mobile.
	let isScrubbing = false;

	function scrubTo( clientX ) {
		const rect = progress.getBoundingClientRect();
		const pct  = Math.max( 0, Math.min( 1, ( clientX - rect.left ) / rect.width ) );
		if ( video.duration ) video.currentTime = pct * video.duration;
	}

	progress.addEventListener( 'mousedown', ( e ) => {
		isScrubbing = true;
		scrubTo( e.clientX );
	} );
	document.addEventListener( 'mousemove', ( e ) => {
		if ( isScrubbing ) scrubTo( e.clientX );
	} );
	document.addEventListener( 'mouseup', () => { isScrubbing = false; } );

	progress.addEventListener( 'touchstart', ( e ) => {
		isScrubbing = true;
		scrubTo( e.touches[0].clientX );
	}, { passive: true } );
	progress.addEventListener( 'touchmove', ( e ) => {
		if ( isScrubbing ) scrubTo( e.touches[0].clientX );
	}, { passive: true } );
	progress.addEventListener( 'touchend', () => { isScrubbing = false; } );

	function formatTime( sec ) {
		if ( ! isFinite( sec ) ) return '0:00';
		const m = Math.floor( sec / 60 );
		const s = Math.floor( sec % 60 ).toString().padStart( 2, '0' );
		return `${m}:${s}`;
	}

	pipBtn.addEventListener( 'click', () => {
		if ( document.pictureInPictureElement ) {
			document.exitPictureInPicture();
		} else if ( video.requestPictureInPicture ) {
			video.requestPictureInPicture().catch( () => {} );
		}
	} );

	/* ---------------------------- Fullscreen (+ mobile landscape lock) ---------------------------- */

	// Cross-browser fullscreen helpers — Safari/iOS still use webkit-prefixed APIs.
	function getFullscreenElement() {
		return document.fullscreenElement || document.webkitFullscreenElement || null;
	}

	function requestFsOn( el ) {
		if ( el.requestFullscreen ) return el.requestFullscreen();
		if ( el.webkitRequestFullscreen ) return el.webkitRequestFullscreen(); // Safari
		if ( el.webkitEnterFullscreen ) return el.webkitEnterFullscreen(); // iOS Safari <video> only
		return Promise.reject( new Error( 'Fullscreen not supported' ) );
	}

	function exitFs() {
		if ( document.exitFullscreen ) return document.exitFullscreen();
		if ( document.webkitExitFullscreen ) return document.webkitExitFullscreen();
		return Promise.resolve();
	}

	// Lock to landscape only makes sense on small/touch screens — leave desktop alone.
	function isMobileViewport() {
		return window.matchMedia( '(max-width: 900px)' ).matches;
	}

	function lockLandscape() {
		if ( ! isMobileViewport() ) return;
		try {
			const orientation = screen.orientation || screen.msOrientation;
			if ( orientation && orientation.lock ) {
				orientation.lock( 'landscape' ).catch( () => {} ); // rejects on desktop/unsupported — safe to ignore
			}
		} catch ( e ) { /* Screen Orientation API unavailable — non-fatal */ }
	}

	function unlockOrientation() {
		try {
			const orientation = screen.orientation || screen.msOrientation;
			if ( orientation && orientation.unlock ) {
				orientation.unlock();
			}
		} catch ( e ) { /* non-fatal */ }
	}

	fullscreenBtn.addEventListener( 'click', () => {
		if ( getFullscreenElement() ) {
			exitFs();
		} else {
			requestFsOn( root ).then( lockLandscape ).catch( () => {
				// requestFullscreen rejected (e.g. iOS Safari without webkitEnterFullscreen
				// support on a wrapper div) — fall back to the native video fullscreen,
				// which iOS handles itself (it forces landscape automatically).
				if ( video.webkitEnterFullscreen ) video.webkitEnterFullscreen();
			} );
		}
	} );

	// Orientation lock only takes effect once the element has actually entered
	// fullscreen, so also (re)apply it on the fullscreenchange event — this also
	// catches fullscreen entered/exited via the OS back button, Escape key, etc.,
	// and makes sure we unlock the orientation again on exit.
	function onFullscreenChange() {
		if ( getFullscreenElement() ) {
			lockLandscape();
		} else {
			unlockOrientation();
		}
	}
	document.addEventListener( 'fullscreenchange', onFullscreenChange );
	document.addEventListener( 'webkitfullscreenchange', onFullscreenChange );

	/* ---------------------------- Idle/hide controls ---------------------------- */

	let idleTimer = null;
	let hoveringControls = false;
	// Some smart-TV browsers (WebOS, Tizen, Android TV set-top boxes) emit a
	// steady heartbeat of synthetic 'mousemove' events from their remote's
	// virtual cursor layer even while nothing is actually moving — often at
	// the exact same coordinates, sometimes with sub-pixel jitter. Left
	// unfiltered, every one of those resets the idle timer, so on those
	// devices the controls never auto-hide at all. Only treat it as real
	// movement (and reset the idle timer) when the pointer position actually
	// changed by more than a couple of pixels.
	let lastMoveX = null;
	let lastMoveY = null;
	let menuIdleTimer = null;
	let hoverTimer = null;
	root.addEventListener( 'mousemove', ( e ) => {
		// TV pointer layers jitter by several px when still, so use a bigger dead-zone there.
		const dead = IS_TV ? 8 : 3;
		if (
			lastMoveX !== null &&
			Math.abs( e.clientX - lastMoveX ) < dead &&
			Math.abs( e.clientY - lastMoveY ) < dead
		) {
			return;
		}
		lastMoveX = e.clientX;
		lastMoveY = e.clientY;
		resetIdle();
	} );
	// Hide when the pointer leaves. TV remotes often hide their cursor instead of firing
	// mouseleave, so listen to every "pointer left" signal available.
	function forceIdle() {
		hoveringControls = false;
		clearTimeout( hoverTimer );
		if ( video.paused || root.classList.contains( 'fs-player--backup' ) ) return;
		// A D-pad user with focus on a control still needs the bar.
		const a = document.activeElement;
		if ( a && a !== document.body && root.contains( a ) && a.matches( ':focus-visible' ) ) return;
		if ( [ subtitlePanel, qualityPanel, mirrorPanel ].some( ( p ) => ! p.hidden ) ) return;
		root.classList.add( 'is-idle' );
	}
	root.addEventListener( 'mouseleave', forceIdle );
	root.addEventListener( 'pointerleave', ( e ) => { if ( e.pointerType !== 'touch' ) forceIdle(); } );
	document.addEventListener( 'mouseleave', forceIdle );
	window.addEventListener( 'blur', forceIdle );
	// Touch tap on the player frame should reveal controls briefly on mobile.
	root.addEventListener( 'touchstart', resetIdle, { passive: true } );
	// A remote keypress reveals the controls like mouse movement does. Scoped to focus
	// inside the player (or nowhere, i.e. body) so typing elsewhere doesn't wake it.
	document.addEventListener( 'keydown', ( e ) => {
		if ( root.contains( document.activeElement ) || document.activeElement === document.body ) {
			resetIdle();
		}
	}, true );
	// While the cursor rests on the controls bar, don't hide it under a pending click.
	// This hold MUST expire: once the bar fades it is pointer-events:none, so a TV remote
	// cursor that just disappears never fires mouseleave, and a permanent hold would keep
	// the controls on screen forever.
	const HOVER_HOLD_MS = 4000;
	function armHoverHold() {
		clearTimeout( hoverTimer );
		hoverTimer = setTimeout( () => { hoveringControls = false; resetIdle(); }, HOVER_HOLD_MS );
	}
	const controlsEl = document.getElementById( 'fs-player-controls' );
	if ( controlsEl ) {
		controlsEl.addEventListener( 'mouseenter', () => {
			hoveringControls = true;
			clearTimeout( idleTimer );
			root.classList.remove( 'is-idle' );
			armHoverHold();
		} );
		controlsEl.addEventListener( 'mousemove', () => { if ( hoveringControls ) armHoverHold(); } );
		controlsEl.addEventListener( 'mouseleave', () => {
			hoveringControls = false;
			clearTimeout( hoverTimer );
			resetIdle();
		} );
	}
	function panelHasFocusOrHover() {
		return [ subtitlePanel, qualityPanel, mirrorPanel, backupDropdown ].some(
			( p ) => p && ! p.hidden && ( p.matches( ':hover' ) || p.contains( document.activeElement ) )
		);
	}
	function resetIdle() {
		root.classList.remove( 'is-idle' );
		clearTimeout( idleTimer );
		clearTimeout( menuIdleTimer );
		if ( hoveringControls ) return;
		idleTimer = setTimeout( () => {
			const anyMenuOpen = [ subtitlePanel, qualityPanel, mirrorPanel ].some( ( p ) => ! p.hidden );
			const backupMenuOpen = backupDropdown && ! backupDropdown.hidden;
			// In backup mode the native controls are already hidden; only add is-idle
			// for normal primary playback to avoid the backup bar being suppressed.
			if ( root.classList.contains( 'fs-player--backup' ) || video.paused ) return;
			if ( anyMenuOpen || backupMenuOpen ) {
				// A menu left open used to pin the controls on screen forever. Give it a
				// longer grace period, then close it and hide.
				menuIdleTimer = setTimeout( () => {
					if ( panelHasFocusOrHover() ) { resetIdle(); return; }
					closeMenus();
					if ( backupDropdown && ! backupDropdown.hidden ) {
						backupDropdown.hidden = true;
						if ( backupServersBtn ) backupServersBtn.setAttribute( 'aria-expanded', 'false' );
					}
					root.classList.add( 'is-idle' );
				}, 8000 );
				return;
			}
			root.classList.add( 'is-idle' );
		}, 2800 );
	}

	/* ---------------------------- Resume progress ---------------------------- */

	function saveProgress( force ) {
		if ( ! video.duration || video.currentTime < 5 ) return;
		try {
			localStorage.setItem(
				progressKey,
				JSON.stringify( { time: video.currentTime, duration: video.duration, savedAt: Date.now() } )
			);
		} catch ( e ) { /* storage may be unavailable — non-fatal */ }
		saveContinueWatching( force === true );
	}

	/** Feeds the "Continue Watching" row (browser-only list, see assets/js/mylist.js). Main site only. */
	function saveContinueWatching( force ) {
		if ( ! settings.titleMeta || ! window.FSMyList || ! video.duration ) return;
		window.FSMyList.progress( {
			type: type, id: tmdbId, season: type === 'tv' ? parseInt( season, 10 ) || 1 : 0, episode: type === 'tv' ? parseInt( episode, 10 ) || 1 : 0,
			time: video.currentTime, duration: video.duration,
		}, settings.titleMeta, force );
	}

	// Make sure the exact spot is stored when the viewer pauses or leaves.
	video.addEventListener( 'pause', () => saveProgress( true ) );
	window.addEventListener( 'pagehide', () => saveProgress( true ) );
	document.addEventListener( 'visibilitychange', () => { if ( document.visibilityState === 'hidden' ) saveProgress( true ); } );

	function restoreProgress() {
		try {
			const raw = localStorage.getItem( progressKey );
			if ( ! raw ) return;
			const saved = JSON.parse( raw );
			if ( saved.time && saved.duration && saved.time < saved.duration - 15 ) {
				video.currentTime = saved.time;
			}
		} catch ( e ) { /* ignore malformed storage */ }
	}

	/* ---------------------------- Keyboard shortcuts + TV remote ----------------------------
	 * D-pad navigation: arrows move focus between controls (spatially), OK/Enter activates,
	 * Back/Escape closes the open menu. Inside an open menu Up/Down walk the list, and the
	 * browser scrolls the focused item into view, so long server/subtitle lists scroll
	 * with the remote. With nothing focused, Left/Right seek and OK toggles play.
	 */
	const BACK_KEYCODES = [ 8, 27, 166, 461, 10009 ]; // Backspace, Esc, BrowserBack, webOS Back, Tizen Back
	const isBackKey = ( e ) => e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack' || BACK_KEYCODES.includes( e.keyCode );

	function navItems( container ) {
		return Array.from( container.querySelectorAll( 'button, input, [tabindex="0"]' ) ).filter(
			( el ) => ! el.hidden && ! el.disabled && el.offsetParent !== null && ! el.closest( '[hidden]' )
		);
	}

	// Make the (previously un-focusable) progress bar reachable by remote and keyboard.
	const progressBarEl = document.getElementById( 'fs-player-progress' );
	if ( progressBarEl ) {
		progressBarEl.tabIndex = 0;
		progressBarEl.setAttribute( 'role', 'slider' );
		progressBarEl.setAttribute( 'aria-label', 'Seek' );
	}

	function openPanels() {
		return [
			[ subtitlePanel, subtitleToggle ], [ qualityPanel, qualityToggle ], [ mirrorPanel, mirrorToggle ],
			[ backupDropdown, backupServersBtn ],
		].filter( ( [ p ] ) => p && ! p.hidden );
	}

	// Pick the nearest focusable in the pressed direction (simple spatial navigation).
	function moveFocus( from, dir, scope ) {
		const items = navItems( scope ).filter( ( el ) => el !== from && ! el.closest( '.fs-player__menu-panel' ) );
		const r = from.getBoundingClientRect();
		const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
		let best = null, bestScore = Infinity;
		items.forEach( ( el ) => {
			const b = el.getBoundingClientRect();
			const dx = b.left + b.width / 2 - cx, dy = b.top + b.height / 2 - cy;
			const primary = dir === 'ArrowLeft' ? -dx : dir === 'ArrowRight' ? dx : dir === 'ArrowUp' ? -dy : dy;
			if ( primary <= 2 ) return;
			const cross = dir === 'ArrowLeft' || dir === 'ArrowRight' ? Math.abs( dy ) : Math.abs( dx );
			const score = primary + cross * 2.5;
			if ( score < bestScore ) { bestScore = score; best = el; }
		} );
		if ( best ) best.focus();
		return !! best;
	}

	document.addEventListener( 'keydown', ( e ) => {
		const active = document.activeElement;
		const inPlayer = root.contains( active ) || active === document.body;
		if ( ! inPlayer ) return;
		if ( e.altKey || e.ctrlKey || e.metaKey ) return;
		const isArrow = e.key.startsWith( 'Arrow' );

		// 1. Focus is inside an open menu: Up/Down walk it, Left/Right stay put, Back closes it.
		const open = openPanels();
		const owner = open.find( ( [ p ] ) => p.contains( active ) );
		if ( owner ) {
			const [ panel, toggle ] = owner;
			if ( isBackKey( e ) ) {
				e.preventDefault();
				if ( panel === backupDropdown ) { panel.hidden = true; toggle.setAttribute( 'aria-expanded', 'false' ); } else { closeMenus(); }
				toggle.focus();
				return;
			}
			if ( isArrow ) {
				const items = navItems( panel );
				const i = items.indexOf( active );
				if ( e.key === 'ArrowDown' ) { e.preventDefault(); ( items[ i + 1 ] || items[ 0 ] ).focus(); }
				else if ( e.key === 'ArrowUp' ) { e.preventDefault(); ( items[ i - 1 ] || items[ items.length - 1 ] ).focus(); }
				else if ( active.tagName === 'INPUT' ) { return; } // let the caret move in the search box
				else { e.preventDefault(); const sib = ( e.key === 'ArrowRight' ? active.nextElementSibling : active.previousElementSibling ); if ( sib && sib.matches && sib.matches( 'button' ) ) sib.focus(); }
			}
			return;
		}
		// Back with a menu open but focus elsewhere (e.g. pointer-opened): close it.
		if ( isBackKey( e ) && open.length ) {
			e.preventDefault();
			closeMenus();
			if ( backupDropdown && ! backupDropdown.hidden ) { backupDropdown.hidden = true; if ( backupServersBtn ) backupServersBtn.setAttribute( 'aria-expanded', 'false' ); }
			return;
		}

		// 2. Focus is on a control: arrows move between controls; the progress bar seeks.
		const onControl = active !== document.body && active !== video && root.contains( active ) && active.matches( 'button, input, [tabindex="0"]' ) && ! active.classList.contains( 'fs-player__splash-btn' );
		if ( onControl && isArrow ) {
			if ( active === progressBarEl && ( e.key === 'ArrowLeft' || e.key === 'ArrowRight' ) ) {
				e.preventDefault(); seek( e.key === 'ArrowRight' ? 10 : -10 ); return;
			}
			if ( active.type === 'range' && ( e.key === 'ArrowLeft' || e.key === 'ArrowRight' ) ) return; // volume slider adjusts natively
			e.preventDefault();
			moveFocus( active, e.key, root );
			return;
		}

		// 3. Nothing focused: classic shortcuts, plus D-pad reaches the controls.
		if ( e.target && e.target.tagName === 'INPUT' ) return;
		switch ( e.key ) {
			case ' ':
			case 'k':
				if ( onControl ) return; // let a focused button handle its own activation
				e.preventDefault();
				togglePlay();
				break;
			case 'Enter':
				if ( ! onControl && ! root.classList.contains( 'fs-player--backup' ) && ! document.getElementById( 'fs-player-splash' )?.contains( active ) ) {
					e.preventDefault();
					togglePlay();
				}
				break;
			case 'f':
				fullscreenBtn.click();
				break;
			case 'm':
				muteBtn.click();
				break;
			case 'ArrowRight':
				e.preventDefault(); seek( 10 );
				break;
			case 'ArrowLeft':
				e.preventDefault(); seek( -10 );
				break;
			case 'ArrowUp':
			case 'ArrowDown': {
				// Bring the controls up and put focus on Play so the remote can reach them.
				e.preventDefault();
				resetIdle();
				const target = e.key === 'ArrowUp' ? progressBarEl : playPauseBtn;
				if ( target ) target.focus();
				break;
			}
			default:
				if ( e.key >= '0' && e.key <= '9' && video.duration ) {
					video.currentTime = ( parseInt( e.key, 10 ) / 10 ) * video.duration;
				}
		}
	} );

	/* ---------------------------- Boot ---------------------------- */

	// If autoplay is enabled, skip the splash and load immediately.
	// playAfterLoad stays false here — autoplay path mutes first (browser policy).
	// Otherwise the splash is the gate; splashBtn click calls startLoad( true ).
	//
	// Embed + autoplay special case: Layer 4 (popup probe) requires a user click
	// and therefore never runs on the autoplay path. Layer 3 (server-side check)
	// Popup probe only fires on play click — autoplay always proceeds directly.
	if ( settings.autoplay ) {
		startLoad( false );
	} else {
		const prefetchStream = () => {
			fetch( `${cfg.restUrl}stream?${buildStreamQuery()}`, {
				headers: { 'X-WP-Nonce': cfg.nonce },
			} ).catch( () => {} ); // inert — response is discarded either way
		};
		if ( 'requestIdleCallback' in window ) {
			requestIdleCallback( prefetchStream, { timeout: 2000 } );
		} else {
			setTimeout( prefetchStream, 300 );
		}
	}
} )();

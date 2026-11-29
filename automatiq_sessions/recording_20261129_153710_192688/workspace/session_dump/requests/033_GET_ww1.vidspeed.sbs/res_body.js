/**
 * FuturisticStream v2.0 — Global UI
 * Hero carousel, live search, genre pills, sort select, mobile nav, language switcher.
 * No jQuery, no build step — plain ES2019+, runs deferred.
 */
(function () {
	'use strict';

	const cfg = window.FSTREAM || {};

	/* =====================================================================
	   Utility
	   ===================================================================== */

	function escapeHtml( str ) {
		const div = document.createElement( 'div' );
		div.textContent = str == null ? '' : String( str );
		return div.innerHTML;
	}

	function skeletonCards( n ) {
		return Array.from( { length: n } )
			.map( () => '<div class="fs-skeleton-card"></div>' )
			.join( '' );
	}

	function renderCard( item ) {
		const title  = item.title || item.name || '';
		const year   = ( item.release_date || item.first_air_date || '' ).slice( 0, 4 );
		const poster = item.poster_path ? `${cfg.imgBase}w342${item.poster_path}` : '';
		const type   = item.media_type;
		const url    = `${cfg.homeUrl}?fstream_watch=${item.id}&type=${type}`;
		const rating = item.vote_average ? parseFloat( item.vote_average ).toFixed( 1 ) : '';

		return `
			<a class="fs-card" href="${url}" data-tmdb-id="${item.id}" data-type="${type}">
				<div class="fs-card__poster">
					${ poster
						? `<img src="${poster}" alt="${escapeHtml( title )}" loading="lazy" width="342" height="513">`
						: '<div class="fs-card__placeholder"></div>' }
					${ type ? `<span class="fs-card__type fs-card__type--${type === 'tv' ? 'tv' : 'movie'}">${type === 'tv' ? 'TV' : 'Movie'}</span>` : '' }
					${ rating ? `<span class="fs-card__rating">★ ${rating}</span>` : '' }
					<span class="fs-card__play">
						<svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>
					</span>
				</div>
				<div class="fs-card__meta">
					<span class="fs-card__title">${escapeHtml( title )}</span>
					<span class="fs-card__year">${escapeHtml( year )}</span>
				</div>
			</a>`;
	}

	// Expose for player.js reuse
	window.FSTREAM_UTIL = { escapeHtml, renderCard, skeletonCards };

	/* =====================================================================
	   Header: add is-scrolled class for styling
	   ===================================================================== */

	const header = document.getElementById( 'fs-header' );
	if ( header ) {
		const onScroll = () => header.classList.toggle( 'is-scrolled', window.scrollY > 10 );
		window.addEventListener( 'scroll', onScroll, { passive: true } );
		onScroll();
	}

	/* =====================================================================
	   Search panel
	   ===================================================================== */

	const toggleBtn = document.getElementById( 'fs-search-toggle' );
	const panel     = document.getElementById( 'fs-search-panel' );
	const input     = document.getElementById( 'fs-search-input' );
	const resultsEl = document.getElementById( 'fs-search-results' );

	if ( toggleBtn && panel ) {
		toggleBtn.addEventListener( 'click', () => {
			const isOpen = ! panel.hidden;
			panel.hidden = isOpen;
			toggleBtn.setAttribute( 'aria-expanded', String( ! isOpen ) );
			if ( ! isOpen && input ) setTimeout( () => input.focus(), 50 );
		} );

		document.addEventListener( 'keydown', ( e ) => {
			if ( e.key === 'Escape' && ! panel.hidden ) {
				panel.hidden = true;
				toggleBtn.setAttribute( 'aria-expanded', 'false' );
			}
		} );
	}

	/* ---- Live search ---- */
	let searchTimer = null;
	let searchController = null;

	if ( input && resultsEl ) {
		input.addEventListener( 'input', () => {
			const q = input.value.trim();
			clearTimeout( searchTimer );
			if ( q.length < 2 ) { resultsEl.innerHTML = ''; return; }
			searchTimer = setTimeout( () => runSearch( q ), 350 );
		} );

		input.addEventListener( 'keydown', ( e ) => {
			if ( e.key === 'Enter' ) {
				window.location.href = `${cfg.homeUrl}?s=${encodeURIComponent( input.value.trim() )}`;
			}
		} );
	}

	function runSearch( query ) {
		if ( searchController ) searchController.abort();
		searchController = new AbortController();
		resultsEl.innerHTML = skeletonCards( 8 );

		fetch( `${cfg.restUrl}search?q=${encodeURIComponent( query )}`, {
			signal: searchController.signal,
			headers: { 'X-WP-Nonce': cfg.nonce },
		} )
			.then( r => r.json() )
			.then( data => {
				const items = ( data.results || [] ).filter(
					it => it.media_type === 'movie' || it.media_type === 'tv'
				);
				if ( ! items.length ) {
					resultsEl.innerHTML = `<p class="fs-empty">No results found.</p>`;
					return;
				}
				resultsEl.innerHTML = items.slice( 0, 12 ).map( renderCard ).join( '' );
			} )
			.catch( err => {
				if ( err.name !== 'AbortError' ) resultsEl.innerHTML = '';
			} );
	}

	/* =====================================================================
	   Hero Carousel
	   ===================================================================== */

	const carousel = document.getElementById( 'fs-hero-carousel' );
	if ( carousel ) {
		const slides    = Array.from( carousel.querySelectorAll( '.fs-hero-slide' ) );
		const dots      = Array.from( carousel.querySelectorAll( '.fs-hero-dot' ) );
		const prevBtn   = document.getElementById( 'fs-hero-prev' );
		const nextBtn   = document.getElementById( 'fs-hero-next' );
		let current     = 0;
		let autoTimer   = null;
		const AUTO_MS   = 6000;

		function goTo( idx ) {
			const prev = current;
			current = ( idx + slides.length ) % slides.length;

			slides[ prev ].classList.remove( 'is-active' );
			slides[ prev ].setAttribute( 'aria-hidden', 'true' );
			slides[ current ].classList.add( 'is-active' );
			slides[ current ].setAttribute( 'aria-hidden', 'false' );

			dots[ prev ]?.classList.remove( 'is-active' );
			dots[ prev ]?.setAttribute( 'aria-selected', 'false' );
			dots[ current ]?.classList.add( 'is-active' );
			dots[ current ]?.setAttribute( 'aria-selected', 'true' );
		}

		function startAuto() {
			stopAuto();
			autoTimer = setInterval( () => goTo( current + 1 ), AUTO_MS );
		}

		function stopAuto() {
			if ( autoTimer ) { clearInterval( autoTimer ); autoTimer = null; }
		}

		prevBtn?.addEventListener( 'click', () => { goTo( current - 1 ); startAuto(); } );
		nextBtn?.addEventListener( 'click', () => { goTo( current + 1 ); startAuto(); } );

		dots.forEach( dot => {
			dot.addEventListener( 'click', () => {
				goTo( parseInt( dot.dataset.target, 10 ) );
				startAuto();
			} );
		} );

		// Pause on hover
		carousel.addEventListener( 'mouseenter', stopAuto );
		carousel.addEventListener( 'mouseleave', startAuto );

		// Touch swipe support
		let touchStartX = 0;
		carousel.addEventListener( 'touchstart', e => { touchStartX = e.touches[0].clientX; }, { passive: true } );
		carousel.addEventListener( 'touchend', e => {
			const dx = e.changedTouches[0].clientX - touchStartX;
			if ( Math.abs( dx ) > 40 ) {
				goTo( current + ( dx < 0 ? 1 : -1 ) );
				startAuto();
			}
		}, { passive: true } );

		if ( slides.length > 1 ) startAuto();
	}

	/* =====================================================================
	   Genre pills (browse page)
	   ===================================================================== */

	const genreBar = document.getElementById( 'fs-genre-bar' );
	if ( genreBar ) {
		genreBar.addEventListener( 'click', e => {
			const pill = e.target.closest( '.fs-genre-pill' );
			if ( ! pill || ! pill.dataset.url ) return;
			window.location.href = pill.dataset.url;
		} );
	}

	/* =====================================================================
	   Sort select (browse page)
	   ===================================================================== */

	const sortSelect = document.getElementById( 'fs-sort-select' );
	if ( sortSelect ) {
		sortSelect.addEventListener( 'change', () => {
			const url = new URL( window.location.href );
			// Preserve browse + genre; only update sort and reset page
			url.searchParams.set( 'sort', sortSelect.value );
			url.searchParams.delete( 'pg' );
			window.location.href = url.toString();
		} );
	}

	/* =====================================================================
	   Country directory: live filter (client-side, no requests)
	   ===================================================================== */

	const countryFilter = document.getElementById( 'fs-country-filter' );
	if ( countryFilter ) {
		const allItems  = document.querySelectorAll( '#fs-country-all .fs-country-item' );
		const popular   = document.getElementById( 'fs-country-popular' );
		const heading   = document.getElementById( 'fs-country-all-heading' );
		const noneMsg   = document.getElementById( 'fs-country-none' );
		countryFilter.addEventListener( 'input', () => {
			const q = countryFilter.value.trim().toLowerCase();
			let shown = 0;
			allItems.forEach( el => {
				const hit = ! q || ( el.dataset.name || '' ).indexOf( q ) !== -1;
				el.hidden = ! hit;
				if ( hit ) shown++;
			} );
			// While searching, the "Popular" block would just duplicate matches — hide it.
			if ( popular ) popular.hidden = !! q;
			if ( heading ) heading.hidden = !! q && shown === 0;
			if ( noneMsg ) noneMsg.hidden = shown !== 0;
		} );
	}

	/* =====================================================================
	   Mobile nav drawer
	   ===================================================================== */

	const menuToggle = document.getElementById( 'fs-menu-toggle' );
	const mobileNav  = document.getElementById( 'fs-mobile-nav' );
	const navOverlay = document.getElementById( 'fs-mobile-nav-overlay' );

	function openMobileMenu() {
		if ( ! menuToggle || ! mobileNav ) return;
		mobileNav.classList.add( 'is-open' );
		navOverlay?.classList.add( 'is-open' );
		menuToggle.setAttribute( 'aria-expanded', 'true' );
		menuToggle.setAttribute( 'aria-label', 'Close menu' );
		mobileNav.setAttribute( 'aria-hidden', 'false' );
		navOverlay?.setAttribute( 'aria-hidden', 'false' );
		document.body.classList.add( 'fs-menu-open' );
		const closeBtn = document.getElementById( 'fs-menu-close' );
		if ( closeBtn ) setTimeout( () => closeBtn.focus(), 300 );
	}

	function closeMobileMenu() {
		if ( ! menuToggle || ! mobileNav ) return;
		mobileNav.classList.remove( 'is-open' );
		navOverlay?.classList.remove( 'is-open' );
		menuToggle.setAttribute( 'aria-expanded', 'false' );
		menuToggle.setAttribute( 'aria-label', 'Open menu' );
		mobileNav.setAttribute( 'aria-hidden', 'true' );
		navOverlay?.setAttribute( 'aria-hidden', 'true' );
		document.body.classList.remove( 'fs-menu-open' );
		menuToggle.focus();
	}

	if ( menuToggle && mobileNav ) {
		menuToggle.addEventListener( 'click', () => {
			mobileNav.classList.contains( 'is-open' ) ? closeMobileMenu() : openMobileMenu();
		} );
	}

	document.getElementById( 'fs-menu-close' )?.addEventListener( 'click', closeMobileMenu );
	navOverlay?.addEventListener( 'click', closeMobileMenu );
	document.addEventListener( 'keydown', e => {
		if ( e.key === 'Escape' && mobileNav?.classList.contains( 'is-open' ) ) closeMobileMenu();
	} );
	window.addEventListener( 'resize', () => {
		if ( window.innerWidth > 900 && mobileNav?.classList.contains( 'is-open' ) ) closeMobileMenu();
	} );

	// Focus trap
	if ( mobileNav ) {
		mobileNav.addEventListener( 'keydown', e => {
			if ( e.key !== 'Tab' ) return;
			const focusable = Array.from( mobileNav.querySelectorAll( 'a, button' ) ).filter( el => ! el.disabled );
			if ( ! focusable.length ) return;
			const first = focusable[0], last = focusable[ focusable.length - 1 ];
			if ( e.shiftKey && document.activeElement === first ) { e.preventDefault(); last.focus(); }
			else if ( ! e.shiftKey && document.activeElement === last ) { e.preventDefault(); first.focus(); }
		} );
	}

	/* =====================================================================
	   Language switcher
	   ===================================================================== */

	const langSelect = document.getElementById( 'fs-lang-select' );
	if ( langSelect ) {
		langSelect.addEventListener( 'change', () => {
			const url = new URL( window.location.href );
			url.searchParams.set( 'lang', langSelect.value );
			window.location.href = url.toString();
		} );
	}

	/* =====================================================================
	   Season selector (watch page)
	   ===================================================================== */

	const seasonSelect = document.getElementById( 'fs-season-select' );
	if ( seasonSelect ) {
		seasonSelect.addEventListener( 'change', () => {
			const grid = document.getElementById( 'fs-episodes-grid' );
			if ( ! grid ) return;
			const base = grid.dataset.baseUrl;
			window.location.href = `${base}season/${seasonSelect.value}/episode/1/`;
		} );
	}

	/* =====================================================================
	   Watch page: overview read-more (mobile)
	   ===================================================================== */

	const overviewEl     = document.getElementById( 'fs-overview' );
	const overviewToggle = document.getElementById( 'fs-overview-toggle' );

	if ( overviewEl && overviewToggle ) {
		function checkOverflowing() {
			const isExpanded = overviewEl.classList.contains( 'is-expanded' );
			if ( isExpanded ) { overviewToggle.hidden = false; return; }
			const prev = overviewEl.style.maxHeight;
			overviewEl.style.maxHeight = 'none';
			const full = overviewEl.scrollHeight;
			overviewEl.style.maxHeight = prev;
			const lineH = parseFloat( getComputedStyle( overviewEl ).lineHeight ) || 21;
			overviewToggle.hidden = full <= lineH * 3 + 4;
		}

		overviewToggle.addEventListener( 'click', () => {
			const expanded = overviewEl.classList.toggle( 'is-expanded' );
			overviewToggle.setAttribute( 'aria-expanded', String( expanded ) );
			overviewToggle.textContent = expanded ? 'Show less' : 'Read more';
			checkOverflowing();
		} );

		checkOverflowing();
		window.addEventListener( 'resize', checkOverflowing );
	}

	/* =====================================================================
	   Embed Share — Inline Panel  (v2.0.4)
	   The header button toggles a panel rendered directly below the player.
	   No overlay, no close button needed.
	   ===================================================================== */

	const embedShareBtn = document.getElementById( 'fs-embed-share-btn' );
	const embedPanel    = document.getElementById( 'fs-embed-panel' );

	if ( embedShareBtn && embedPanel ) {

		// ── build codes ────────────────────────────────────────────────
		function buildEmbedSrc( baseUrl, autoplay, sub, sourceValue ) {
			try {
				const url = new URL( baseUrl );
				if ( autoplay ) url.searchParams.set( 'autoplay', '1' );
				if ( sub )      url.searchParams.set( 'sub', 'en' );
				// sourceValue is '' (default) or a 1-based backup index as a string
				if ( sourceValue ) {
					url.searchParams.set( 'source', 'backup' );
					url.searchParams.set( 'index', sourceValue );
				}
				return url.toString();
			} catch {
				return baseUrl;
			}
		}

		function buildIframe( src, w, h ) {
			return '<iframe src="' + src + '" width="' + w + '" height="' + h + '" frameborder="0" allowfullscreen allow="autoplay; fullscreen"></iframe>';
		}

		function refreshCodes() {
			const baseUrl  = embedShareBtn.dataset.embedUrl || '';
			const w        = Math.max( 200, parseInt( document.getElementById( 'fs-embed-width' )?.value  || embedShareBtn.dataset.width  || 800, 10 ) );
			const h        = Math.max( 100, parseInt( document.getElementById( 'fs-embed-height' )?.value || embedShareBtn.dataset.height || 450, 10 ) );
			const autoplay = document.getElementById( 'fs-embed-autoplay' )?.checked || false;
			const sub      = document.getElementById( 'fs-embed-sub' )?.checked      || false;
			const source   = document.getElementById( 'fs-embed-source' )?.value     || '';

			const src       = buildEmbedSrc( baseUrl, autoplay, sub, source );
			const iframeEl  = document.getElementById( 'fs-embed-code-iframe' );
			const urlEl     = document.getElementById( 'fs-embed-code-url' );

			if ( iframeEl ) iframeEl.textContent = buildIframe( src, w, h );
			if ( urlEl )    urlEl.textContent    = src;
		}

		// ── toggle panel ───────────────────────────────────────────────
		function openPanel() {
			embedPanel.removeAttribute( 'hidden' );
			embedShareBtn.classList.add( 'is-active' );
			embedShareBtn.setAttribute( 'aria-expanded', 'true' );
			refreshCodes();
			// Smooth-scroll the panel into view
			setTimeout( () => {
				embedPanel.scrollIntoView( { behavior: 'smooth', block: 'nearest' } );
			}, 30 );
		}

		function closePanel() {
			embedPanel.setAttribute( 'hidden', '' );
			embedShareBtn.classList.remove( 'is-active' );
			embedShareBtn.setAttribute( 'aria-expanded', 'false' );
		}

		embedShareBtn.addEventListener( 'click', () => {
			embedPanel.hasAttribute( 'hidden' ) ? openPanel() : closePanel();
		} );

		// Panel is open on page load — mark button active and fill codes immediately.
		embedShareBtn.classList.add( 'is-active' );
		embedShareBtn.setAttribute( 'aria-expanded', 'true' );
		refreshCodes();

		// ── tabs ───────────────────────────────────────────────────────
		embedPanel.querySelectorAll( '.fs-embed-tab' ).forEach( tab => {
			tab.addEventListener( 'click', () => {
				embedPanel.querySelectorAll( '.fs-embed-tab' ).forEach( t => {
					t.classList.remove( 'is-active' );
					t.setAttribute( 'aria-selected', 'false' );
				} );
				tab.classList.add( 'is-active' );
				tab.setAttribute( 'aria-selected', 'true' );

				const panelId = 'fs-embed-panel-' + tab.dataset.tab;
				embedPanel.querySelectorAll( '.fs-embed-tab-panel' ).forEach( p => {
					const show = p.id === panelId;
					p.classList.toggle( 'is-active', show );
					show ? p.removeAttribute( 'hidden' ) : p.setAttribute( 'hidden', '' );
				} );
			} );
		} );

		// ── live refresh on option change ──────────────────────────────
		[ 'fs-embed-width', 'fs-embed-height', 'fs-embed-autoplay', 'fs-embed-sub', 'fs-embed-source' ].forEach( id => {
			document.getElementById( id )?.addEventListener( 'input',  refreshCodes );
			document.getElementById( id )?.addEventListener( 'change', refreshCodes );
		} );

		// ── copy to clipboard ──────────────────────────────────────────
		embedPanel.querySelectorAll( '.fs-embed-copy-btn' ).forEach( btn => {
			btn.addEventListener( 'click', async () => {
				const target = document.getElementById( btn.dataset.copy );
				if ( ! target ) return;
				const text = ( target.textContent || '' ).trim();
				try {
					await navigator.clipboard.writeText( text );
				} catch {
					const ta = document.createElement( 'textarea' );
					ta.value = text;
					ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
					document.body.appendChild( ta );
					ta.select();
					document.execCommand( 'copy' );
					document.body.removeChild( ta );
				}
				const orig = btn.innerHTML;
				btn.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Copied!';
				btn.classList.add( 'is-copied' );
				setTimeout( () => { btn.innerHTML = orig; btn.classList.remove( 'is-copied' ); }, 2200 );
			} );
		} );

	} // end embed panel

} )();

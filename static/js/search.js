// ==========================================
// 📁 8. search.js
// ==========================================

// ---- OCR line fallback for scanned / image-only pages ----
// When pdf.js getTextContent() returns no items (a scanned page with no
// native text), we use the line boxes parsed server-side by LiteParse
// (page_text.lines_json: {text, x0, y0, x1, y1} in PDF points, TOP-LEFT
// origin, 72 DPI). We expose them to the search + highlightChunk code as a
// list of "normalized items":
//   { str, left, top, width, height, fontSize }   (all in device pixels,
//   already scaled by viewState.scale, top-left origin — same coordinate
//   space the search-layer divs use).
//
// A tiny per-doc cache avoids refetching on every search keystroke.
const _ocrLinesCache = {};   // key: `${docId}/${pageId}` -> Array<{text,x0,y0,x1,y1}>

async function _getOcrLinesForPage(doc, pageId) {
    if (!doc || !doc.id || !pageId) return [];
    const key = `${doc.id}/${pageId}`;
    if (key in _ocrLinesCache) return _ocrLinesCache[key];
    try {
        const data = await Api.getPageLines(doc.id, pageId);
        _ocrLinesCache[key] = (data && data.lines) ? data.lines : [];
    } catch (e) {
        _ocrLinesCache[key] = [];
    }
    return _ocrLinesCache[key];
}

/**
 * Drop cached OCR lines for a (docId, pageId), or for a whole doc, or all.
 * Call after re-index (server rewrites page_text), after a page is deleted
 * or inserted, or when a document is removed. With no args, clears every
 * cached entry.
 */
function invalidateOcrLinesCache(docId, pageId) {
    if (!docId) {
        for (const k in _ocrLinesCache) delete _ocrLinesCache[k];
        return;
    }
    if (!pageId) {
        for (const k in _ocrLinesCache) {
            if (k.startsWith(`${docId}/`)) delete _ocrLinesCache[k];
        }
        return;
    }
    delete _ocrLinesCache[`${docId}/${pageId}`];
}
window.invalidateOcrLinesCache = invalidateOcrLinesCache;

/**
 * Return the searchable text items for a page, in a SHAPE THE SEARCH CODE
 * ALREADY USES, so the existing per-pixel positioning math is reused as-is.
 *
 * For a NATIVE (born-digital) page we return pdf.js textContent.items, each
 * carrying .str / .transform / .width / .fontName — the search code then
 * runs them through pdfjsLib.Util.transform(viewport.transform, ...).
 *
 * For a SCANNED page (no pdf.js text) we fetch the OCR line boxes and
 * return synthetic items that LOOK like pdf.js items: we encode each line's
 * box into a transform so the existing
 *   tx = pdfjsLib.Util.transform(viewport.transform, item.transform)
 *   left = tx[4];  bottom = tx[5];  fontSize = sqrt(a^2+b^2);  top = bottom - fontSize
 * yields the line's box in device pixels with top-left origin.
 *
 * pdf.js viewport transform for a no-rotation page is
 *   V = [S, 0, 0, -S, 0, H*S]   (S = scale, H = page height in PDF points)
 * because pdf.js uses a bottom-left origin internally. Our OCR line boxes
 * are in TOP-LEFT origin (y grows down). To make the existing math land the
 * box at (x0*S, y0*S) with height (y1-y0)*S, we set the item transform to
 *   M = [h, 0, 0, h, x0, H - y1]   where h = (y1 - y0) in PDF points.
 * Then:
 *   tx[4] = S * x0                                  = left
 *   tx[5] = -S * (H - y1) + H*S = S * y1            = bottom
 *   fontSize = S * h
 *   top = bottom - fontSize = S*y1 - S*h = S*(y1-h) = S*y0
 * which is exactly the box the OCR text-layer span occupies.
 *
 * Returns { items, isOcr }.
 */
async function getPageSearchItems(page, doc, pageId, scale) {
    const textContent = await page.getTextContent();
    const native = (textContent.items || []).filter(it => it.str && it.str.length > 0);
    if (native.length > 0) {
        return { items: textContent.items, isOcr: false };
    }
    const lines = await _getOcrLinesForPage(doc, pageId);
    if (!lines || lines.length === 0) {
        return { items: textContent.items || [], isOcr: false };
    }
    // Page height in PDF points (the viewBox is [x0, y0, x1, y1] in user units;
    // the height is viewBox[3] - viewBox[1]).
    let pageHeight = 0;
    try {
        const vb = page.view || [0, 0, 612, 792];
        pageHeight = (vb[3] || 0) - (vb[1] || 0);
        if (!pageHeight) {
            const vp0 = page.getViewport({ scale: 1 });
            pageHeight = vp0.height;
        }
    } catch (e) {
        pageHeight = 792;
    }
    const items = lines.filter(ln => ln.text && ln.text.length).map(ln => {
        const w = (ln.x1 - ln.x0);          // width in PDF points
        const h = (ln.y1 - ln.y0);         // height in PDF points
        return {
            str: ln.text,
            transform: [h, 0, 0, h, ln.x0, pageHeight - ln.y1],
            width: w,
            height: h,
            fontName: 'sans-serif',
            _ocr: true,
        };
    });
    return { items, isOcr: true };
}

function toggleViewportSearch(side) {
    const input = document.getElementById(`${side}-search-input`);
    const nav = document.getElementById(`${side}-search-nav`);
    if (input.classList.contains('hidden')) {
        input.classList.remove('hidden');
        nav.classList.remove('hidden');
        input.focus();
    } else {
        input.focus();
    }
}

function closeViewportSearch(side) {
    const input = document.getElementById(`${side}-search-input`);
    const nav = document.getElementById(`${side}-search-nav`);
    input.classList.add('hidden');
    nav.classList.add('hidden');
    input.value = '';
    clearSearchHighlights(side);
    state.search[side] = { query: '', results: [], index: -1, abortController: null };
}

async function performViewportSearch(side, targetPageNum = null) {
    const input = document.getElementById(`${side}-search-input`);
    const query = input.value.trim().toLowerCase();
    const docId = state.view[side].docId;

    if (!query || !docId) {
        clearSearchHighlights(side);
        state.search[side] = { query: '', results: [], index: -1, abortController: null };
        updateSearchCount(side);
        return;
    }

    if (state.search[side].query === query && !targetPageNum) {
        renderSearchHighlights(side);
        return;
    }

    if (state.search[side].abortController) {
        state.search[side].abortController.abort();
    }

    const abortController = new AbortController();
    state.search[side].abortController = abortController;
    state.search[side].query = query;

    const doc = state.documents[docId];
    const allMatches = [];
    const maxPage = Math.min(doc.pageCount, 500); 
    const measureCtx = state.measureCanvas.getContext('2d');

    for (let i = 1; i <= maxPage; i++) {
        if (abortController.signal.aborted) break;

        try {
            const page = await doc.pdfDoc.getPage(i);
            const viewport = page.getViewport({ scale: state.view[side].scale });
            // Native text first; fall back to OCR lines for scanned pages.
            const pageId = pageIdFromNum(doc, i);
            const { items } = await getPageSearchItems(page, doc, pageId, state.view[side].scale);

            for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
                const item = items[itemIdx];
                const textStr = item.str.toLowerCase();
                
                if (textStr.includes(query)) {
                    const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
                    const left = tx[4];
                    const bottom = tx[5];
                    const fontSize = Math.sqrt((tx[0] * tx[0]) + (tx[1] * tx[1]));
                    const top = bottom - fontSize;
                    
                    let searchIndex = 0;
                    let matchIndex;
                    while ((matchIndex = textStr.indexOf(query, searchIndex)) !== -1) {
                        const cssFontFamily = getCssFontFamily(item.fontName);
                        measureCtx.font = `${fontSize}px ${cssFontFamily}`;
                        const prefixStr = item.str.substring(0, matchIndex);
                        const prefixWidth = measureCtx.measureText(prefixStr).width;
                        const matchStr = item.str.substring(matchIndex, matchIndex + query.length);
                        const matchWidth = measureCtx.measureText(matchStr).width;

                        const matchLeft = left + prefixWidth;
                        
                        allMatches.push({
                            page: i,
                            index: itemIdx, 
                            x: matchLeft,
                            y: top,
                            w: matchWidth,
                            h: fontSize
                        });

                        searchIndex = matchIndex + 1;
                    }
                }
            }
        } catch (e) { }
    }

    state.search[side].results = allMatches;
    let startIndex = 0;
    if (targetPageNum) {
        startIndex = allMatches.findIndex(m => m.page === targetPageNum);
    } else {
        const currentMatches = allMatches.filter(m => m.page === state.view[side].pageNum);
        if (currentMatches.length > 0) {
            startIndex = allMatches.indexOf(currentMatches[0]);
        } else if (allMatches.length > 0) {
            startIndex = 0;
        }
    }
    
    if (startIndex === -1) startIndex = 0;
    state.search[side].index = startIndex;
    
    const targetMatch = allMatches[startIndex];
    if (targetPageNum && targetMatch && targetMatch.page !== state.view[side].pageNum) {
        state.view[side].pageNum = targetMatch.page;
        state.view[side].pageId = pageIdFromNum(doc, targetMatch.page);
        renderPage(side); 
    } else {
        renderSearchHighlights(side);
    }
    
    updateSearchCount(side);
}

function clearSearchHighlights(side) {
    const container = document.getElementById(`${side}-search-layer`);
    if (container) {
        // Target only search highlights, leaving citation highlights intact
        container.querySelectorAll('.search-highlight').forEach(el => el.remove());
    }
}

window.clearCitationHighlights = function(side) {
    const container = document.getElementById(`${side}-search-layer`);
    if (container) {
        // Target only citation highlights
        container.querySelectorAll('.citation-highlight').forEach(el => el.remove());
        container.querySelectorAll('.continuation-indicator').forEach(el => el.remove());
    }
};

function renderSearchHighlights(side) {
    clearSearchHighlights(side);
    const container = document.getElementById(`${side}-search-layer`);
    
    const currentPage = state.view[side].pageNum;
    const pageMatches = state.search[side].results.filter(m => m.page === currentPage);
    const activeGlobalIndex = state.search[side].index;
    
    pageMatches.forEach((res) => {
        const globalIdx = state.search[side].results.indexOf(res);
        const div = document.createElement('div');
        div.className = 'search-highlight' + (globalIdx === activeGlobalIndex ? ' active' : '');
        div.style.left = `${res.x}px`;
        div.style.top = `${res.y}px`;
        div.style.width = `${res.w}px`;
        div.style.height = `${res.h}px`;
        container.appendChild(div);
    });
}

function updateSearchCount(side) {
    const total = state.search[side].results.length;
    const current = total > 0 ? state.search[side].index + 1 : 0;
    document.getElementById(`${side}-search-count`).innerText = `${current}/${total}`;
}

function navigateSearchResult(side, dir) {
    const results = state.search[side].results;
    if (results.length === 0) return;
    
    let newIndex = state.search[side].index + dir;
    if (newIndex < 0) newIndex = results.length - 1;
    if (newIndex >= results.length) newIndex = 0;
    
    state.search[side].index = newIndex;
    const match = results[newIndex];
    
    if (match.page !== state.view[side].pageNum) {
        const doc = state.documents[state.view[side].docId];
        state.view[side].pageNum = match.page;
        state.view[side].pageId = pageIdFromNum(doc, match.page);
        renderPage(side);
    } else {
        renderSearchHighlights(side);
    }
    updateSearchCount(side);
}

async function performGlobalSearch() {
    const query = els.globalSearchInput.value.trim().toLowerCase();
    const container = els.globalSearchResults;
    container.innerHTML = '';

    if (!query) {
        container.classList.add('hidden');
        return;
    }

    container.classList.remove('hidden');
    container.innerHTML = '<div class="text-xs text-gray-400 p-2 text-center">Searching...</div>';

    let allMatches = [];

    for (const docId of Object.keys(state.documents)) {
        const doc = state.documents[docId];
        const maxPage = Math.min(doc.pageCount, 100); 
        
        for (let i = 1; i <= maxPage; i++) {
            try {
                const page = await doc.pdfDoc.getPage(i);
                // Use the shared helper so scanned (OCR-only) pages are
                // searched too, not just born-digital pages.
                const pageId = pageIdFromNum(doc, i);
                const { items } = await getPageSearchItems(page, doc, pageId, 1);
                const foundOnPage = items.some(item => item.str.toLowerCase().includes(query));
                if (foundOnPage) {
                    allMatches.push({
                        docId: docId,
                        docName: doc.name,
                        page: i
                    });
                }
            } catch(e) { }
        }
    }

    // Prefer results from the active PDF, and put its current page first.
    // This keeps the unified sidebar search useful without a second per-PDF search box.
    const activeSide = state.lastActiveSide || 'left';
    const activeDocId = state.view[activeSide] && state.view[activeSide].docId;
    const activePage = state.view[activeSide] && state.view[activeSide].pageNum;
    allMatches.sort((a, b) => {
        const aActiveDoc = a.docId === activeDocId ? 0 : 1;
        const bActiveDoc = b.docId === activeDocId ? 0 : 1;
        if (aActiveDoc !== bActiveDoc) return aActiveDoc - bActiveDoc;
        if (a.docId === activeDocId && b.docId === activeDocId) {
            const aActivePage = a.page === activePage ? 0 : 1;
            const bActivePage = b.page === activePage ? 0 : 1;
            if (aActivePage !== bActivePage) return aActivePage - bActivePage;
        }
        return a.docName.localeCompare(b.docName) || a.page - b.page;
    });

    container.innerHTML = '';
    if (allMatches.length === 0) {
        container.innerHTML = '<div class="text-xs text-gray-500 p-2">No matches found.</div>';
        return;
    }

    allMatches.forEach(match => {
        const div = document.createElement('div');
        div.className = 'p-2 border-b border-gray-100 search-result-item hover:bg-blue-50';
        div.innerHTML = `
            <div class="font-bold text-xs text-gray-700 truncate">${match.docName}</div>
            <div class="text-[10px] text-blue-600">Page ${match.page}</div>
        `;

        div.onclick = async () => {
            let side = state.lastActiveSide; 
            
            if (state.view[side].locked) {
                const otherSide = side === 'left' ? 'right' : 'left';
                if (!state.view[otherSide].locked) {
                    side = otherSide;
                } else {
                    showModal("Viewport Locked", "Cannot navigate: Both viewports are locked.");
                    return;
                }
            }

            const targetDoc = state.documents[match.docId];
            state.view[side].docId = match.docId;
            state.view[side].pageNum = match.page;
            state.view[side].pageId = pageIdFromNum(targetDoc, match.page);
            state.view[side].scrollTop = 0;
            
            const input = document.getElementById(`${side}-search-input`);
            input.value = query;
            // Keep the legacy per-viewport search controls hidden. The sidebar
            // query drives result selection and the existing PDF highlight layer.
            input.classList.add('hidden');
            document.getElementById(`${side}-search-nav`).classList.add('hidden');

            await performViewportSearch(side, match.page);
            
            renderPage(side);
            renderDocList();
        };
        container.appendChild(div);
    });
}

function renderContinuationIndicator(side, layer, direction, targetPage, x, y) {
    const div = document.createElement('div');
    // Using Tailwind classes for the transparent, minimalistic indicator UI
    div.className = 'continuation-indicator absolute z-[30] pointer-events-auto flex items-center bg-transparent';
    
    const isNext = direction === 'next';
    
    div.innerHTML = `
        <div class="flex items-center gap-1 bg-white/70 backdrop-blur-sm px-2 py-1 rounded shadow-sm border border-gray-200/50 hover:bg-white/90 transition-colors cursor-pointer group btn-continue">
            <span class="text-[10px] text-blue-600 font-semibold opacity-70 group-hover:opacity-100 transition-opacity">
                 ${isNext ? 'Pg ' + targetPage + ' <i class="fa-solid fa-arrow-right ml-0.5"></i>' : '<i class="fa-solid fa-arrow-left mr-0.5"></i> Pg ' + targetPage}
            </span>
        </div>
        <button class="btn-cancel w-5 h-5 flex items-center justify-center rounded-full bg-red-50/50 hover:bg-red-100 text-red-500 hover:text-red-600 transition-colors ml-1" title="Cancel Highlight">
            <i class="fa-solid fa-times text-[10px]"></i>
        </button>
    `;
    
    // Position near the bounds of the last/first matched highlight
    div.style.left = `${Math.max(10, x - 20)}px`;
    div.style.top = `${isNext ? y + 10 : Math.max(10, y - 30)}px`; 
    
    const btnContinue = div.querySelector('.btn-continue');
    btnContinue.onclick = (e) => {
        e.stopPropagation();
        const targetDoc = state.documents[state.view[side].docId];
        const targetPageId = pageIdFromNum(targetDoc, targetPage);
        // Trigger jump to target page natively keeping the highlight active
        if (state.activeCitation) {
            state.activeCitation.pageId = targetPageId;
            state.activeCitation.pageNum = targetPage;
            state.activeCitation.scrolled = false;
        }
        state.view[side].pageNum = targetPage;
        state.view[side].pageId = targetPageId;
        renderPage(side);
    };

    const btnCancel = div.querySelector('.btn-cancel');
    btnCancel.onclick = (e) => {
        e.stopPropagation();
        // Clear the state and remove highlights on demand
        state.activeCitation = null;
        window.clearCitationHighlights(side);
    };
    
    layer.appendChild(div);
}

async function highlightChunk(text, side, shouldScroll = true) {
    clearCitationHighlights(side); // Remove previous iterations
    const layer = document.getElementById(`${side}-search-layer`);
    const viewState = state.view[side];
    const docId = viewState.docId;
    
    // --- AUTO CANCEL LOGIC ---
    // Auto-cancel if the user navigates away natively (e.g., changing page using standard controls)
    if (state.activeCitation && (state.activeCitation.docId !== docId || state.activeCitation.pageId !== viewState.pageId)) {
        state.activeCitation = null;
        return; 
    }

    if (!docId || !state.documents[docId]) return;

    try {
        const page = await state.documents[docId].pdfDoc.getPage(viewState.pageNum);
        const viewport = page.getViewport({ scale: viewState.scale });
        // Native text first; fall back to OCR lines for scanned pages so
        // citation highlights work on OCR-recovered text too.
        const { items } = await getPageSearchItems(page, state.documents[docId], viewState.pageId, viewState.scale);
        
        // Use the full chunk text, strip punctuation, and split into valid keywords
        const searchWords = text.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 2);
        if (searchWords.length === 0) return;

        const itemsWithPos = items.map(item => ({
            item,
            lower: item.str.toLowerCase().replace(/[^a-z0-9\s]/g, '')
        }));

        let bestMatchItems = [];
        let bestScore = 0;
        let bestMatchIndices = { start: -1, end: -1 };

        // Dynamic block matching: Search for the highest density of matched text
        for (let start = 0; start < itemsWithPos.length; start++) {
            const maxLen = Math.min(80, itemsWithPos.length - start);
            for (let len = 1; len <= maxLen; len++) {
                const group = itemsWithPos.slice(start, start + len);
                const groupText = group.map(g => g.lower).join(' ');
                
                let matchCount = 0;
                searchWords.forEach(w => {
                    if (groupText.includes(w)) matchCount++;
                });
                
                const score = matchCount / searchWords.length;

                if (score > bestScore) {
                    bestScore = score;
                    bestMatchItems = group.map(g => g.item);
                    bestMatchIndices = { start, end: start + len - 1 };
                } else if (score === bestScore && score > 0) {
                    // Prefer shorter groups if the score is tied (tightens the highlight area)
                    if (len < bestMatchItems.length) {
                        bestMatchItems = group.map(g => g.item);
                        bestMatchIndices = { start, end: start + len - 1 };
                    }
                }
            }
        }

        if (bestMatchItems.length === 0) return;

        let maxY = -Infinity;
        let minY = Infinity;
        let lastItemLeft = 0;
        let lastItemBottom = 0;

        bestMatchItems.forEach(item => {
            const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
            const left = tx[4];
            const bottom = tx[5];
            const fontSize = Math.sqrt((tx[0] * tx[0]) + (tx[1] * tx[1]));
            const top = bottom - fontSize;

            const measureCtx = state.measureCanvas.getContext('2d');
            const cssFontFamily = getCssFontFamily(item.fontName);
            measureCtx.font = `${fontSize}px ${cssFontFamily}`;
            const textWidth = measureCtx.measureText(item.str).width;

            const div = document.createElement('div');
            div.className = 'citation-highlight';
            div.style.left = `${left}px`;
            div.style.top = `${top}px`;
            div.style.width = `${textWidth}px`;
            div.style.height = `${fontSize + 2}px`;
            layer.appendChild(div);

            if (top > maxY) {
                maxY = top;
                lastItemLeft = left;
                lastItemBottom = bottom;
            }
            if (top < minY) minY = top;
        });

        // --- Continuation Logic ---
        // If we didn't perfectly match all words (score < 0.95) and the match hits a page boundary
        if (bestScore < 0.95) {
            const isNearEndOfPage = bestMatchIndices.end >= itemsWithPos.length - 25;
            const isNearStartOfPage = bestMatchIndices.start <= 25;
            
            if (isNearEndOfPage && viewState.pageNum < state.documents[docId].pageCount) {
                renderContinuationIndicator(side, layer, 'next', viewState.pageNum + 1, lastItemLeft, lastItemBottom);
            }
            else if (isNearStartOfPage && viewState.pageNum > 1) {
                renderContinuationIndicator(side, layer, 'prev', viewState.pageNum - 1, lastItemLeft, minY);
            }
        }

        if (shouldScroll) {
            const viewport_el = els[side + 'Viewport'];
            viewport_el.scrollTo({ 
                top: minY - viewport_el.clientHeight / 2, 
                behavior: 'smooth' 
            });
        }

    } catch (e) {
        console.error("Error highlighting chunk", e);
    }
}
// ==========================================
// 📁 filemanager.js — File management UI & operations
// Renders the folder tree, breadcrumb bar, and file list inside the left sidebar.
// Implements: rename, move, duplicate, delete, multi-select, drag-drop,
// sort, search filter, recent files, favorites, file properties, keyboard shortcuts.
// ==========================================

// ---- Lazy rendering state ----
// Reuse state.fileExplorerRender for batching.

// ---- Helpers ----
function formatFileSize(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let val = bytes;
    let unitIdx = 0;
    while (val >= 1024 && unitIdx < units.length - 1) {
        val /= 1024;
        unitIdx++;
    }
    return `${val.toFixed(unitIdx === 0 ? 0 : 1)} ${units[unitIdx]}`;
}

// Build a clean persistence object for saveDocumentToDB.
// Critically: never include pdfDoc (PDFDocumentProxy is not structured-cloneable
// and would silently break the IndexedDB write).
function _persistDoc(docId) {
    const doc = state.documents[docId];
    if (!doc) return null;
    return {
        id: doc.id,
        name: doc.name,
        pageCount: doc.pageCount,
        thumbnail: doc.thumbnail,
        fileBlob: doc.file,
        pageIds: doc.pageIds,
        folderId: doc.folderId || ROOT_FOLDER_ID,
        fileSize: doc.fileSize || (doc.file ? doc.file.size : 0),
        createdAt: doc.createdAt || Date.now(),
        modifiedAt: doc.modifiedAt || Date.now(),
        favorite: !!doc.favorite,
        fileHash: doc.fileHash || null
    };
}

// Convenience: persist a doc by ID with proper object shape.
function _saveDocById(docId) {
    const persistObj = _persistDoc(docId);
    if (persistObj) {
        saveDocumentToDB(persistObj).catch(err => console.error('Failed to persist doc:', docId, err));
    }
}

function formatDate(ts) {
    if (!ts) return '';
    try {
        return new Date(ts).toLocaleString(undefined, {
            year: 'numeric', month: 'short', day: 'numeric',
            hour: '2-digit', minute: '2-digit'
        });
    } catch (e) { return ''; }
}

async function computeFileHash(file) {
    // Use SHA-256 via SubtleCrypto if available; fall back to size+mtime+name otherwise.
    try {
        if (window.crypto && window.crypto.subtle) {
            const buf = await file.arrayBuffer();
            const hashBuf = await window.crypto.subtle.digest('SHA-256', buf);
            const arr = Array.from(new Uint8Array(hashBuf));
            return arr.map(b => b.toString(16).padStart(2, '0')).join('');
        }
    } catch (e) { /* fall through */ }
    return `size_${file.size}_name_${file.name}_mtime_${file.lastModified}`;
}

function findDuplicateDocument(file) {
    // Returns existing docId that matches by hash AND by size, or null if none.
    const targetSize = file.size;
    const targetName = file.name;
    for (const docId of Object.keys(state.documents)) {
        const doc = state.documents[docId];
        // Cheap check first: size + name match (avoids computing hash unless necessary).
        if (doc.fileSize === targetSize && doc.name === targetName) {
            return { docId, type: 'exact_name_size' };
        }
    }
    return null;
}

// ---- Tree rendering (unified Explorer-style: folders + files in one tree) ----
// The tree is built recursively, starting from Root. Each folder's children
// (subfolders + files) appear indented beneath it, with classic Windows-style
// vertical/horizontal connector lines drawn via CSS ::before/::after pseudo-elements.
//
// When state.fileExplorerQuery is non-empty, the tree collapses to a flat
// list of matching files/folders across all folders (search-results mode).

function _renderFolderTree() {
    // No-op: tree is rendered together with the file list in _renderFileList().
    // Kept for backward compatibility (renderDocList calls this).
}

function _renderBreadcrumbs() {
    // No-op: with the unified tree, the hierarchy is always visible.
    // The file-count label is updated instead.
    const items = _collectAllTreeItems();
    const folderCount = items.filter(i => i.kind === 'folder').length;
    const docCount = items.filter(i => i.kind === 'doc').length;
    const countEl = document.getElementById('file-count-label');
    if (countEl) {
        countEl.innerText = `${folderCount + docCount} item${(folderCount + docCount) === 1 ? '' : 's'}`;
    }
}

// Collect every folder and document in the entire tree (depth-first).
// Used for the count label and for search-results mode.
function _collectAllTreeItems() {
    const out = [];
    const walk = (folderId) => {
        getChildFolders(folderId).forEach(f => {
            out.push({ kind: 'folder', id: f.id, name: f.name, _ts: f.createdAt || 0, _size: 0, _type: 'folder', _ref: f });
            walk(f.id);
        });
        Object.values(state.documents)
            .filter(d => d.folderId === folderId)
            .forEach(d => out.push({ kind: 'doc', id: d.id, name: d.name, _ts: d.modifiedAt || d.createdAt || 0, _size: d.fileSize || 0, _type: 'pdf', _ref: d }));
    };
    walk(ROOT_FOLDER_ID);
    return out;
}

// Items visible inside a specific folder (one level deep).
function _collectVisibleItems(folderId) {
    folderId = folderId || state.currentFolderId || ROOT_FOLDER_ID;
    const folders = getChildFolders(folderId);
    const docs = Object.values(state.documents).filter(d => d.folderId === folderId);
    const { by, order } = state.fileSort;
    const dir = order === 'desc' ? -1 : 1;
    const cmp = (a, b) => {
        let r = 0;
        if (by === 'date') r = (a._ts || 0) - (b._ts || 0);
        else if (by === 'size') r = (a._size || 0) - (b._size || 0);
        else if (by === 'type') r = (a._type || '').localeCompare(b._type || '');
        else r = (a.name || '').localeCompare(b.name || '');
        if (r === 0) r = (a.name || '').localeCompare(b.name || '');
        return dir * r;
    };
    let items = [];
    folders.forEach(f => items.push({ kind: 'folder', id: f.id, name: f.name, _ts: f.createdAt || 0, _size: 0, _type: 'folder', _ref: f }));
    docs.forEach(d => items.push({ kind: 'doc', id: d.id, name: d.name, _ts: d.modifiedAt || d.createdAt || 0, _size: d.fileSize || 0, _type: 'pdf', _ref: d }));
    if (by === 'name') {
        items.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
            return dir * (a.name || '').localeCompare(b.name || '');
        });
    } else {
        items.sort(cmp);
    }
    return items;
}

// In search mode, we keep the existing _collectVisibleItems signature used by other modules.
// (Rename param-free version that uses currentFolderId.)
function _collectVisibleItemsLegacy() {
    return _collectVisibleItems(state.currentFolderId || ROOT_FOLDER_ID);
}

function _renderFileList() {
    const treeEl = document.getElementById('explorer-tree');
    if (!treeEl) return;
    treeEl.innerHTML = '';

    const query = (state.fileExplorerQuery || '').trim().toLowerCase();

    // Empty state.
    const emptyMsg = document.getElementById('empty-state-msg');
    const allItems = _collectAllTreeItems();
    if (allItems.length === 0) {
        if (emptyMsg) {
            emptyMsg.style.display = 'block';
            emptyMsg.innerHTML = '<i class="fa-regular fa-folder-open mb-2 text-base text-gray-300"></i><br>No PDFs imported yet.<br><span class="text-[10px]">Click the upload icon above to import PDFs.</span>';
        }
        _updateBulkActionBar();
        _updateSortArrows();
        _renderBreadcrumbs();
        return;
    }
    if (emptyMsg) emptyMsg.style.display = 'none';

    if (query && state.searchMode === 'files') {
        // Search-results mode: flat list of all matching files + folders across the tree.
        const matches = allItems.filter(i => i.name.toLowerCase().includes(query));
        if (matches.length === 0) {
            if (emptyMsg) {
                emptyMsg.style.display = 'block';
                emptyMsg.innerHTML = `<i class="fa-solid fa-magnifying-glass mb-2 text-base text-gray-300"></i><br>No files or folders match "${escapeHtml(query)}".`;
            }
            _updateBulkActionBar();
            _updateSortArrows();
            _renderBreadcrumbs();
            return;
        }
        // Render as a flat list (no parent connector lines — these are search results,
        // not children of a single folder).
        matches.forEach(item => {
            if (item.kind === 'folder') {
                treeEl.appendChild(_renderFolderNode(item._ref, 0, true, [true]));
            } else {
                treeEl.appendChild(_renderDocLeaf(item._ref, 0, true, [true]));
            }
        });
    } else {
        // Normal tree mode: recursively render the tree starting at Root.
        _renderTreeLevel(treeEl, ROOT_FOLDER_ID, 0);
    }

    // Re-apply selection highlights
    _updateBulkActionBar();
    _updateSortArrows();
    _renderBreadcrumbs();
}

// Render one level of the tree (children of `folderId`) into `container`.
// `depth` controls indentation; `isLast` and `parentIsLast` arrays track
// connector-line state for the classic Windows Explorer look.
function _renderTreeLevel(container, folderId, depth, parentLines = []) {
    const items = _collectVisibleItems(folderId);
    // If this is the root level, render an explicit "Root" pseudo-folder at the top.
    if (folderId === ROOT_FOLDER_ID && depth === 0) {
        const rootRow = _renderRootNode(parentLines);
        container.appendChild(rootRow);
        // Render root's children indented under it (always expanded).
        const childContainer = document.createElement('div');
        childContainer.className = 'tree-children';
        items.forEach((item, idx) => {
            const isLast = idx === items.length - 1;
            const childLines = [...parentLines, isLast];
            if (item.kind === 'folder') {
                childContainer.appendChild(_renderFolderNode(item._ref, depth + 1, isLast, childLines));
            } else {
                childContainer.appendChild(_renderDocLeaf(item._ref, depth + 1, isLast, childLines));
            }
        });
        container.appendChild(childContainer);
        return;
    }
    // Non-root levels: just render the items.
    items.forEach((item, idx) => {
        const isLast = idx === items.length - 1;
        const childLines = [...parentLines, isLast];
        if (item.kind === 'folder') {
            container.appendChild(_renderFolderNode(item._ref, depth, isLast, childLines));
        } else {
            container.appendChild(_renderDocLeaf(item._ref, depth, isLast, childLines));
        }
    });
}

function _renderRootNode(parentLines) {
    const wrapper = document.createElement('div');
    wrapper.className = 'tree-node tree-folder-root';
    const row = document.createElement('div');
    row.className = 'tree-row folder-row';
    if (state.currentFolderId === ROOT_FOLDER_ID) row.classList.add('folder-active');
    row.innerHTML = `
        <span class="tree-expand no-children"><i class="fa-solid fa-folder-open text-yellow-500"></i></span>
        <span class="folder-name">Root</span>
    `;
    row.onclick = (e) => {
        state.currentFolderId = ROOT_FOLDER_ID;
        state.fileSelection.docIds.clear();
        state.fileSelection.folderIds.clear();
        saveSettings();
        renderDocList();
    };
    wrapper.appendChild(row);
    return wrapper;
}

// Render a folder node with classic Windows Explorer tree styling.
// `depth` is the nesting level (0 = top-level child of root).
// `isLast` is whether this folder is the last child of its parent.
// `parentLines` is an array of booleans tracking whether each ancestor level
// has more siblings after the parent (true = vertical line continues,
// false = vertical line stops here).
function _renderFolderNode(folder, depth, isLast, parentLines) {
    const wrapper = document.createElement('div');
    wrapper.className = 'tree-node tree-folder';
    wrapper.dataset.folderId = folder.id;

    const row = document.createElement('div');
    row.className = 'tree-row folder-row';
    row.draggable = true;
    row.dataset.folderId = folder.id;
    if (state.currentFolderId === folder.id) row.classList.add('folder-active');
    if (state.fileSelection.folderIds.has(folder.id)) row.classList.add('selected');

    // Connector lines (the L-shaped elbows + vertical continuations from ancestors)
    const connectors = document.createElement('span');
    connectors.className = 'tree-connectors';
    // For each ancestor level, render either a vertical line (if ancestor had more siblings)
    // or empty space (if it was the last child).
    parentLines.slice(0, -1).forEach(ancestorHasMore => {
        const seg = document.createElement('span');
        seg.className = 'tree-conn' + (ancestorHasMore ? ' vert' : ' empty');
        connectors.appendChild(seg);
    });
    // For this level itself, render the elbow (either └ for last child or ├ for middle child)
    const elbow = document.createElement('span');
    elbow.className = 'tree-conn ' + (isLast ? 'elbow-last' : 'elbow-mid');
    connectors.appendChild(elbow);
    row.appendChild(connectors);

    // Expand/collapse arrow (or spacer if no children)
    const childFolders = getChildFolders(folder.id);
    const childDocs = Object.values(state.documents).filter(d => d.folderId === folder.id);
    const hasChildren = childFolders.length > 0 || childDocs.length > 0;
    const expandBtn = document.createElement('span');
    expandBtn.className = 'tree-expand';
    if (!hasChildren) {
        expandBtn.classList.add('no-children');
        expandBtn.innerHTML = '<i class="fa-regular fa-folder text-gray-400"></i>';
    } else {
        // Toggle arrow
        const expanded = folder.expanded !== false;
        expandBtn.innerHTML = expanded
            ? '<i class="fa-solid fa-chevron-down text-gray-500"></i>'
            : '<i class="fa-solid fa-chevron-right text-gray-500"></i>';
        expandBtn.onclick = (e) => {
            e.stopPropagation();
            toggleFolderExpanded(folder.id);
        };
    }
    row.appendChild(expandBtn);

    // Folder icon (manila yellow). Switch to "open" variant when expanded.
    const iconSpan = document.createElement('span');
    iconSpan.className = 'tree-icon folder-icon';
    const expanded = folder.expanded !== false && hasChildren;
    iconSpan.innerHTML = expanded
        ? '<i class="fa-solid fa-folder-open" style="color:#eab308"></i>'
        : '<i class="fa-solid fa-folder" style="color:#eab308"></i>';
    row.appendChild(iconSpan);

    // Folder name
    const nameSpan = document.createElement('span');
    nameSpan.className = 'folder-name';
    nameSpan.innerText = folder.name;
    row.appendChild(nameSpan);

    // Kebab (⋮) menu — replaces the row of inline action buttons.
    // Reason: inline action buttons took horizontal space, forced truncation of
    // long folder names, and were hard to tap on touch devices (each was ~18px).
    // A single 28px kebab button is much easier to hit, and the dropdown menu
    // it opens has full-size 36px-tall rows. Works the same on mouse + touch.
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'folder-actions kebab-wrap';
    const kebab = document.createElement('button');
    kebab.className = 'kebab-btn';
    kebab.title = 'Folder actions';
    kebab.setAttribute('aria-label', `Actions for ${folder.name}`);
    kebab.innerHTML = '<i class="fa-solid fa-ellipsis-vertical"></i>';
    kebab.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        // Position the menu at the kebab's bottom-right corner so it doesn't
        // cover the row the user just tapped.
        const r = kebab.getBoundingClientRect();
        showFolderContextMenu(r.right, r.bottom, folder.id);
    };
    actionsWrap.appendChild(kebab);
    row.appendChild(actionsWrap);

    // Row interactions
    row.onclick = (e) => {
        if (e.target.closest('.folder-actions')) return;
        if (e.ctrlKey || e.metaKey) {
            if (state.fileSelection.folderIds.has(folder.id)) {
                state.fileSelection.folderIds.delete(folder.id);
            } else {
                state.fileSelection.folderIds.add(folder.id);
            }
            renderDocList();
            return;
        }
        // Single-click on a folder: select it AND toggle expand/collapse (Explorer-like).
        state.currentFolderId = folder.id;
        state.fileSelection.docIds.clear();
        state.fileSelection.folderIds.clear();
        if (hasChildren) toggleFolderExpanded(folder.id);
        else { saveSettings(); renderDocList(); }
    };
    row.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!state.fileSelection.folderIds.has(folder.id)) {
            state.fileSelection.folderIds.clear();
            state.fileSelection.docIds.clear();
            state.fileSelection.folderIds.add(folder.id);
            renderDocList();
        }
        showFolderContextMenu(e.clientX, e.clientY, folder.id);
    };
    // Drag-drop: drop docs/folders onto this folder to move them in.
    row.addEventListener('dragover', (e) => { e.preventDefault(); row.classList.add('drag-over'); });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('drag-over');
        handleFolderDrop(e, folder.id);
    });
    row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('application/x-folder-id', folder.id);
        e.dataTransfer.effectAllowed = 'move';
    });

    wrapper.appendChild(row);

    // Render children (recursively) if expanded.
    if (expanded) {
        const childContainer = document.createElement('div');
        childContainer.className = 'tree-children';
        const childItems = _collectVisibleItems(folder.id);
        childItems.forEach((item, idx) => {
            const childIsLast = idx === childItems.length - 1;
            const childLines = [...parentLines, isLast];
            if (item.kind === 'folder') {
                childContainer.appendChild(_renderFolderNode(item._ref, depth + 1, childIsLast, childLines));
            } else {
                childContainer.appendChild(_renderDocLeaf(item._ref, depth + 1, childIsLast, childLines));
            }
        });
        wrapper.appendChild(childContainer);
    }
    return wrapper;
}

// Render a document as a leaf in the tree.
function _renderDocLeaf(doc, depth, isLast, parentLines) {
    const row = document.createElement('div');
    row.className = 'tree-row doc-row';
    row.dataset.docId = doc.id;
    row.draggable = true;
    const isActiveLeft = state.view.left.docId === doc.id;
    const isActiveRight = state.view.right.docId === doc.id;
    if (isActiveLeft || isActiveRight) row.classList.add('doc-active');
    if (state.fileSelection.docIds.has(doc.id)) row.classList.add('selected');

    // Connector lines (same pattern as folder)
    const connectors = document.createElement('span');
    connectors.className = 'tree-connectors';
    parentLines.slice(0, -1).forEach(ancestorHasMore => {
        const seg = document.createElement('span');
        seg.className = 'tree-conn' + (ancestorHasMore ? ' vert' : ' empty');
        connectors.appendChild(seg);
    });
    const elbow = document.createElement('span');
    elbow.className = 'tree-conn ' + (isLast ? 'elbow-last' : 'elbow-mid');
    connectors.appendChild(elbow);
    row.appendChild(connectors);

    // Spacer (keeps the doc leaf aligned with folder rows that have an expand arrow)
    const spacer = document.createElement('span');
    spacer.className = 'tree-expand no-children';
    spacer.innerHTML = '<i class="fa-solid fa-file-pdf text-red-500"></i>';
    row.appendChild(spacer);

    // Name
    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-name tree-file-name';
    nameSpan.title = `${doc.name} (${doc.pageCount}p, ${formatFileSize(doc.fileSize)})`;
    nameSpan.innerHTML = `<span id="doc-name-${doc.id}" class="doc-name-text">${escapeHtml(doc.name)}</span>`;
    row.appendChild(nameSpan);

    // Badges (L/R viewport indicators)
    if (isActiveLeft || isActiveRight) {
        const badgesWrap = document.createElement('span');
        badgesWrap.className = 'file-badges';
        if (isActiveLeft) badgesWrap.innerHTML += '<span class="vp-badge vp-badge-left" title="Open in left viewport">L</span>';
        if (isActiveRight) badgesWrap.innerHTML += '<span class="vp-badge vp-badge-right" title="Open in right viewport">R</span>';
        row.appendChild(badgesWrap);
    }

    // Favorite star (only if favorited — keeps the row clean otherwise)
    if (doc.favorite) {
        const fav = document.createElement('span');
        fav.className = 'tree-fav';
        fav.innerHTML = '<i class="fa-solid fa-star text-yellow-400 text-[9px]"></i>';
        fav.title = 'Favorite';
        fav.onclick = (e) => { e.stopPropagation(); toggleFavorite(doc.id); };
        row.appendChild(fav);
    }

    // Tag badge (only if tagged — click to untag; see the quick-switch rail)
    if (typeof isDocTagged === 'function' && isDocTagged(doc.id)) {
        const tag = document.createElement('span');
        tag.className = 'tree-fav tree-tag';
        tag.innerHTML = '<i class="fa-solid fa-tag text-[9px]"></i>';
        tag.title = 'Tagged — click to untag';
        tag.onclick = (e) => { e.stopPropagation(); toggleDocTag(doc.id); };
        row.appendChild(tag);
    }

    // Kebab (⋮) menu — replaces the row of inline action buttons.
    // Same rationale as the folder row: one easy-to-tap 28px button instead
    // of six cramped 18px buttons. The dropdown has Open / Open-other /
    // Rename / Duplicate / Move / Star / Properties / Delete.
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'file-actions kebab-wrap';
    const kebab = document.createElement('button');
    kebab.className = 'kebab-btn';
    kebab.title = 'File actions';
    kebab.setAttribute('aria-label', `Actions for ${doc.name}`);
    kebab.innerHTML = '<i class="fa-solid fa-ellipsis-vertical"></i>';
    kebab.onclick = (e) => {
        e.stopPropagation();
        e.preventDefault();
        // If the file isn't currently selected, select JUST it so the menu's
        // "Move" / "Delete" actions operate on this single file (matches the
        // behavior of the old inline buttons).
        if (!state.fileSelection.docIds.has(doc.id)) {
            state.fileSelection.docIds.clear();
            state.fileSelection.folderIds.clear();
            state.fileSelection.docIds.add(doc.id);
            renderDocList();
        }
        const r = kebab.getBoundingClientRect();
        showDocContextMenu(r.right, r.bottom, doc.id);
    };
    actionsWrap.appendChild(kebab);
    row.appendChild(actionsWrap);

    // Row interactions
    row.onclick = (e) => {
        if (e.target.closest('.file-actions')) return;
        if (e.ctrlKey || e.metaKey) {
            if (state.fileSelection.docIds.has(doc.id)) {
                state.fileSelection.docIds.delete(doc.id);
            } else {
                state.fileSelection.docIds.add(doc.id);
            }
            renderDocList();
            return;
        }
        if (e.shiftKey) {
            // Range-select within the current folder's flat doc list.
            _rangeSelectTo(doc.id);
            renderDocList();
            return;
        }
        openDocumentSmart(doc.id);
        state.fileSelection.docIds.clear();
        state.fileSelection.folderIds.clear();
        renderDocList();
    };
    row.ondblclick = (e) => {
        if (e.target.closest('.file-actions')) return;
        openDocumentSmart(doc.id, true);
    };
    row.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!state.fileSelection.docIds.has(doc.id)) {
            state.fileSelection.docIds.clear();
            state.fileSelection.docIds.add(doc.id);
            state.fileSelection.folderIds.clear();
            renderDocList();
        }
        showDocContextMenu(e.clientX, e.clientY, doc.id);
    };
    row.addEventListener('dragstart', (e) => {
        const dragIds = state.fileSelection.docIds.has(doc.id) && state.fileSelection.docIds.size > 0
            ? Array.from(state.fileSelection.docIds)
            : [doc.id];
        e.dataTransfer.setData('application/x-doc-ids', JSON.stringify(dragIds));
        e.dataTransfer.effectAllowed = 'move';
    });
    return row;
}

function _rangeSelectTo(docId) {
    // Range-select across the current folder's docs.
    const folderId = state.documents[docId]?.folderId || ROOT_FOLDER_ID;
    const items = _collectVisibleItems(folderId);
    const docItems = items.filter(i => i.kind === 'doc');
    if (docItems.length === 0) return;
    let startIdx = docItems.findIndex(i => i.id === docId);
    if (startIdx === -1) return;
    let anchorIdx = 0;
    if (state.fileSelection.docIds.size > 0) {
        const firstSelId = Array.from(state.fileSelection.docIds)[0];
        const aIdx = docItems.findIndex(i => i.id === firstSelId);
        if (aIdx !== -1) anchorIdx = aIdx;
    }
    const from = Math.min(anchorIdx, startIdx);
    const to = Math.max(anchorIdx, startIdx);
    state.fileSelection.docIds.clear();
    for (let i = from; i <= to; i++) {
        state.fileSelection.docIds.add(docItems[i].id);
    }
}

// ---- Bulk action bar / sort arrows / search-mode helpers ----
function _updateBulkActionBar() {
    const bar = document.getElementById('bulk-action-bar');
    const countLabel = document.getElementById('bulk-selection-count');
    if (!bar || !countLabel) return;
    const docCount = state.fileSelection.docIds.size;
    const folderCount = state.fileSelection.folderIds.size;
    const total = docCount + folderCount;
    if (total === 0) {
        bar.classList.add('hidden');
    } else {
        bar.classList.remove('hidden');
        countLabel.innerText = `${total} selected (${docCount} file${docCount === 1 ? '' : 's'}, ${folderCount} folder${folderCount === 1 ? '' : 's'})`;
    }
}

function _updateSortArrows() {
    ['name', 'date', 'size', 'type'].forEach(by => {
        const arrow = document.getElementById(`sort-${by}-arrow`);
        if (!arrow) return;
        if (state.fileSort.by === by) {
            arrow.innerText = state.fileSort.order === 'asc' ? '▲' : '▼';
        } else {
            arrow.innerText = '';
        }
    });
}

function toggleSortMenu() {
    const dd = document.getElementById('sort-dropdown');
    if (dd) dd.classList.toggle('hidden');
}

// Close sort dropdown when clicking elsewhere.
window.addEventListener('click', (e) => {
    const dd = document.getElementById('sort-dropdown');
    if (dd && !dd.classList.contains('hidden') && !e.target.closest('#sort-dropdown') && !e.target.closest('[onclick*="toggleSortMenu"]')) {
        dd.classList.add('hidden');
    }
});

// ---- Unified search mode toggle ----
function focusUnifiedContentSearch() {
    // The tag rail is only visible while the explorer is collapsed.
    if (document.body.classList.contains('left-sidebar-collapsed') &&
        typeof toggleLeftSidebar === 'function') {
        toggleLeftSidebar();
    }
    if (state.searchMode !== 'content') {
        state.searchMode = 'files'; // toggleSearchMode switches to content from here.
        toggleSearchMode();
    }
    const input = document.getElementById('unified-search-input');
    if (input) {
        input.focus();
        input.select();
    }
}

function toggleSearchMode() {
    state.searchMode = state.searchMode === 'files' ? 'content' : 'files';
    const input = document.getElementById('unified-search-input');
    const icon = document.getElementById('unified-search-icon');
    const label = document.getElementById('search-mode-label');
    const results = document.getElementById('global-search-results');
    if (state.searchMode === 'files') {
        if (input) input.placeholder = 'Search files...';
        if (icon) icon.className = 'fa-solid fa-filter absolute left-2.5 top-2 text-gray-400 text-[10px]';
        if (label) label.innerText = 'FILES';
        if (results) results.classList.add('hidden');
        // Re-run the file filter.
        setExplorerQuery(input ? input.value : '');
    } else {
        if (input) input.placeholder = 'Search PDF content...';
        if (icon) icon.className = 'fa-solid fa-magnifying-glass absolute left-2.5 top-2 text-gray-400 text-[10px]';
        if (label) label.innerText = 'CONTENT';
        // Clear the file filter and run a content search.
        state.fileExplorerQuery = '';
        if (input && input.value) performGlobalSearch();
        else if (results) results.classList.add('hidden');
    }
}

// Keep references for external callers.
window.toggleSortMenu = toggleSortMenu;
window.toggleSearchMode = toggleSearchMode;

// ---- Smart open (uses active side, respects locks + minimized panel) ----
function openDocumentSmart(docId, forceDouble = false) {
    // A viewport can receive a document only if it is VISIBLE (not minimized)
    // and unlocked. A minimized viewport is always locked (auto-lock applied
    // by minimizePanel), but the explicit minimized check keeps this function
    // correct even if a future change loosened the lock rule.
    const usable = s => state.minimizedSide !== s && !state.view[s].locked;

    let side = state.lastActiveSide || 'left';
    if (!usable(side)) {
        const other = side === 'left' ? 'right' : 'left';
        if (usable(other)) side = other;
        else {
            showModal("Viewport Locked", "Cannot open document: Both viewports are locked.");
            return;
        }
    }
    // If both viewports already have this doc, switch to opposite side.
    if (!forceDouble && (state.view.left.docId === docId || state.view.right.docId === docId)) {
        const opposite = state.view.left.docId === docId ? 'right' : 'left';
        // Prefer the opposite viewport when usable; otherwise keep the current
        // `side` (already verified usable above) — matches the old behavior of
        // reloading the doc on the remaining viewport when the other one is
        // locked (a minimized viewport counts as locked).
        if (usable(opposite)) side = opposite;
    }
    setActiveDocument(side, docId);
    pushRecentDoc(docId);
}

function pushRecentDoc(docId) {
    if (!docId) return;
    state.recentDocIds = state.recentDocIds.filter(id => id !== docId);
    state.recentDocIds.unshift(docId);
    if (state.recentDocIds.length > MAX_RECENT_DOCS) {
        state.recentDocIds.length = MAX_RECENT_DOCS;
    }
    saveSettings();
    renderRecentFiles();
}

function renderRecentFiles() {
    const container = document.getElementById('recent-files');
    if (!container) return;
    container.innerHTML = '';
    if (state.recentDocIds.length === 0) {
        container.parentElement.style.display = 'none';
        return;
    }
    container.parentElement.style.display = '';
    state.recentDocIds.forEach(docId => {
        const doc = state.documents[docId];
        if (!doc) return;
        const item = document.createElement('div');
        item.className = 'recent-file-item';
        item.title = doc.name;
        item.innerHTML = `
            <i class="fa-solid fa-file-pdf text-red-500 text-[10px]"></i>
            <span class="truncate">${escapeHtml(doc.name)}</span>
        `;
        item.onclick = () => openDocumentSmart(docId);
        container.appendChild(item);
    });
}

// ---- Favorites ----
function toggleFavorite(docId) {
    const doc = state.documents[docId];
    if (!doc) return;
    doc.favorite = !doc.favorite;
    _saveDocById(docId);
    renderDocList();
}

// ---- Move dialog ----
function showMoveDialog(docIds, folderIds) {
    if ((docIds.length === 0) && (folderIds.length === 0)) return;
    const modal = document.getElementById('move-dialog');
    const tree = document.getElementById('move-dialog-tree');
    if (!modal || !tree) return;

    // Build a flat-indented list of all folders (excluding any folder being moved or its descendants).
    const forbidden = new Set();
    folderIds.forEach(fid => {
        forbidden.add(fid);
        getDescendantFolderIds(fid).forEach(d => forbidden.add(d));
    });

    tree.innerHTML = '';
    const renderItem = (folder, depth) => {
        const row = document.createElement('div');
        row.className = 'move-tree-row';
        row.style.paddingLeft = `${8 + depth * 16}px`;
        if (folder.id === ROOT_FOLDER_ID) {
            row.innerHTML = `<i class="fa-solid fa-folder text-blue-500"></i> <span>${escapeHtml(folder.name)}</span>`;
        } else {
            row.innerHTML = `<i class="fa-regular fa-folder text-gray-500"></i> <span>${escapeHtml(folder.name)}</span>`;
        }
        row.dataset.folderId = folder.id;
        row.onclick = () => {
            tree.querySelectorAll('.move-tree-row').forEach(r => r.classList.remove('selected'));
            row.classList.add('selected');
        };
        if (forbidden.has(folder.id)) {
            row.classList.add('disabled');
            row.title = 'Cannot move into this folder (would create a cycle)';
        }
        tree.appendChild(row);
        getChildFolders(folder.id).forEach(c => renderItem(c, depth + 1));
    };
    renderItem(state.folders[ROOT_FOLDER_ID], 0);

    modal.classList.remove('hidden');

    const cancelBtn = document.getElementById('move-dialog-cancel');
    const confirmBtn = document.getElementById('move-dialog-confirm');
    const newCancel = cancelBtn.cloneNode(true);
    const newConfirm = confirmBtn.cloneNode(true);
    cancelBtn.replaceWith(newCancel);
    confirmBtn.replaceWith(newConfirm);
    newCancel.onclick = () => modal.classList.add('hidden');
    newConfirm.onclick = () => {
        const selectedRow = tree.querySelector('.move-tree-row.selected');
        if (!selectedRow) {
            showModal("No Selection", "Please select a destination folder.");
            return;
        }
        const targetId = selectedRow.dataset.folderId;
        if (!targetId || !state.folders[targetId]) {
            showModal("Error", "Invalid destination folder.");
            return;
        }
        // Hide the modal synchronously so the UI feels responsive; persist async.
        modal.classList.add('hidden');

        let moved = 0;
        for (const docId of docIds) {
            const doc = state.documents[docId];
            if (doc && state.folders[targetId]) {
                doc.folderId = targetId;
                doc.modifiedAt = Date.now();
                moved++;
                _saveDocById(docId);
            }
        }
        for (const fid of folderIds) {
            // moveFolder already handles its own DB persistence.
            moveFolder(fid, targetId).then(ok => { if (ok) moved++; }).catch(err => console.error(err));
        }
        // Clear selection after a move.
        state.fileSelection.docIds.clear();
        state.fileSelection.folderIds.clear();
        saveSettings();
        renderDocList();
    };
}

// ---- Tagged PDFs (quick-switch rail) ----
// The user can TAG a PDF as most-useful (file ⋮ menu → Tag, or the tag
// badge on the row). Tagged PDFs appear as small colored chips (first 3
// letters of the name) in a narrow rail that is visible whenever the left
// sidebar is collapsed — one tap switches between frequently used PDFs
// (openDocumentSmart routes to a usable viewport and resumes the last
// reading position). Chip colors are derived deterministically from the
// doc id, so each PDF keeps its own color across sessions.
const TAG_CHIP_COLORS = [
    '#dc2626', // red-600
    '#ea580c', // orange-600
    '#d97706', // amber-600
    '#059669', // emerald-600
    '#0d9488', // teal-600
    '#0891b2', // cyan-600
    '#2563eb', // blue-600
    '#4f46e5', // indigo-600
    '#7c3aed', // violet-600
    '#c026d3', // fuchsia-600
    '#db2777', // pink-600
    '#475569', // slate-600
];

function isDocTagged(docId) {
    return Array.isArray(state.taggedDocIds) && state.taggedDocIds.includes(docId);
}

// Stable per-doc color: FNV-1a hash of the id into the palette (better spread
// than a naive polynomial hash — doc ids are similar-looking digit strings).
function docTagColor(docId) {
    const s = String(docId || '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return TAG_CHIP_COLORS[h % TAG_CHIP_COLORS.length];
}

// First 3 letters of the PDF name, uppercase ("report.pdf" -> "REP").
function docTagShort(name) {
    return String(name || '').trim().slice(0, 3).toUpperCase() || 'PDF';
}

function toggleDocTag(docId) {
    if (!docId || !state.documents[docId]) return;
    if (!Array.isArray(state.taggedDocIds)) state.taggedDocIds = [];
    const idx = state.taggedDocIds.indexOf(docId);
    if (idx === -1) state.taggedDocIds.push(docId);
    else state.taggedDocIds.splice(idx, 1);
    saveSettings();
    // Re-render explorer badges AND the rail (renderDocList re-renders the rail).
    if (typeof renderDocList === 'function') renderDocList();
}

function renderTagRail() {
    const rail = document.getElementById('tag-rail');
    if (!rail) return;
    rail.innerHTML = '';

    // Keep the explorer toggle pinned at the top of the minimal left rail.
    const toggleButton = document.createElement('button');
    toggleButton.type = 'button';
    toggleButton.className = 'toggle-left-btn tag-rail-toggle';
    toggleButton.title = 'Expand file sidebar (Ctrl+B)';
    toggleButton.setAttribute('aria-label', 'Expand file sidebar');
    toggleButton.innerHTML = '<i class="fa-solid fa-bars"></i>';
    toggleButton.onclick = toggleLeftSidebar;
    rail.appendChild(toggleButton);

    // Compact quick-search action sits above the tagged-PDF shortcuts.
    const head = document.createElement('div');
    head.className = 'tag-rail-head';
    const searchButton = document.createElement('button');
    searchButton.type = 'button';
    searchButton.className = 'tag-rail-search';
    searchButton.title = 'Search inside PDF files';
    searchButton.innerHTML = '<i class="fa-solid fa-magnifying-glass"></i>';
    searchButton.onclick = focusUnifiedContentSearch;
    head.appendChild(searchButton);
    const pinHint = document.createElement('span');
    pinHint.innerHTML = '<i class="fa-solid fa-thumbtack"></i>';
    pinHint.title = 'Tagged PDFs';
    head.appendChild(pinHint);
    rail.appendChild(head);

    const ids = (Array.isArray(state.taggedDocIds) ? state.taggedDocIds : [])
        .filter(id => state.documents[id]);
    if (ids.length === 0) {
        // Nothing tagged — keep the single dim hint icon only.
        rail.title = 'Tag a PDF to pin it here (file \u22ee menu \u2192 Tag)';
        return;
    }
    rail.title = '';
    const usedColors = [];
    ids.forEach(docId => {
        const doc = state.documents[docId];
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'tag-chip';
        chip.dataset.docId = docId;
        // Per-doc color, with collision resolution WITHIN the current rail so
        // every visible chip is visually distinct even when two ids hash to
        // the same palette slot (the later chip shifts to the next free color;
        // with ≤12 tags every chip keeps a unique color).
        let color = docTagColor(docId);
        for (let guard = 0; usedColors.includes(color) && guard < TAG_CHIP_COLORS.length; guard++) {
            color = TAG_CHIP_COLORS[(TAG_CHIP_COLORS.indexOf(color) + 1) % TAG_CHIP_COLORS.length];
        }
        usedColors.push(color);
        chip.style.background = color;
        chip.textContent = docTagShort(doc.name);
        chip.title = `${doc.name} — click to open, drag to reorder`;
        // Ring the chips of the PDFs currently open in a viewport.
        if (state.view.left.docId === docId || state.view.right.docId === docId) {
            chip.classList.add('tag-chip-active');
        }
        chip.onclick = () => {
            // A drag-to-reorder gesture ends with a click — ignore that one.
            if (chip._suppressClick) { chip._suppressClick = false; return; }
            if (typeof openDocumentSmart === 'function') openDocumentSmart(docId);
        };
        rail.appendChild(chip);
        _enableTagChipReorder(rail, chip, docId);
    });
}

// ---- Reorder tagged PDFs --------------------------------------------------
// Drag a chip up/down the rail (mouse, finger or pencil) and release where it
// should go; a blue line shows the drop position. Keyboard: focus a chip and
// press Alt+ArrowUp / Alt+ArrowDown. The order is saved in settings
// (state.taggedDocIds is already persisted in that order).
function moveTaggedDoc(docId, newIndex) {
    const order = (Array.isArray(state.taggedDocIds) ? state.taggedDocIds : [])
        .filter(id => state.documents[id]);
    const from = order.indexOf(docId);
    if (from === -1) return false;
    newIndex = Math.max(0, Math.min(order.length - 1, newIndex));
    if (newIndex === from) return false;
    order.splice(from, 1);
    order.splice(newIndex, 0, docId);
    state.taggedDocIds = order;
    saveSettings();
    renderTagRail();
    return true;
}

function _enableTagChipReorder(rail, chip, docId) {
    const THRESHOLD = 6;           // px of movement before a press becomes a drag
    let drag = null;

    const otherChips = () => Array.from(rail.querySelectorAll('.tag-chip')).filter(c => c !== chip);

    function dropIndex(clientY) {
        const others = otherChips();
        let idx = others.length;
        for (let i = 0; i < others.length; i++) {
            const r = others[i].getBoundingClientRect();
            if (clientY < r.top + r.height / 2) { idx = i; break; }
        }
        return { idx, others };
    }

    function showLine(idx, others) {
        if (!others.length) return;
        let line = rail.querySelector('.tag-drop-line');
        if (!line) {
            line = document.createElement('div');
            line.className = 'tag-drop-line';
            rail.appendChild(line);
        }
        const top = idx < others.length
            ? others[idx].offsetTop - 5
            : others[others.length - 1].offsetTop + others[others.length - 1].offsetHeight + 2;
        line.style.top = top + 'px';
    }

    function cleanup() {
        chip.classList.remove('tag-chip-dragging');
        chip.style.transform = '';
        rail.querySelector('.tag-drop-line')?.remove();
    }

    chip.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        drag = { id: e.pointerId, x: e.clientX, y: e.clientY, active: false, idx: null };
    });

    chip.addEventListener('pointermove', (e) => {
        if (!drag || drag.id !== e.pointerId) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        if (!drag.active) {
            if (Math.hypot(dx, dy) < THRESHOLD) return;
            drag.active = true;
            try { chip.setPointerCapture(e.pointerId); } catch (_) {}
            chip.classList.add('tag-chip-dragging');
        }
        chip.style.transform = `translateY(${dy}px) scale(1.1)`;
        const { idx, others } = dropIndex(e.clientY);
        drag.idx = idx;
        showLine(idx, others);
    });

    function finish(e, cancelled) {
        if (!drag || drag.id !== e.pointerId) return;
        const d = drag;
        drag = null;
        if (!d.active) return;
        chip._suppressClick = true;                    // swallow the click that follows
        setTimeout(() => { chip._suppressClick = false; }, 0);
        const idx = d.idx;
        cleanup();
        if (!cancelled && idx !== null) moveTaggedDoc(docId, idx);
    }
    chip.addEventListener('pointerup', (e) => finish(e, false));
    chip.addEventListener('pointercancel', (e) => finish(e, true));

    chip.addEventListener('keydown', (e) => {
        if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        e.preventDefault();
        const order = state.taggedDocIds.filter(id => state.documents[id]);
        const i = order.indexOf(docId);
        if (moveTaggedDoc(docId, i + (e.key === 'ArrowUp' ? -1 : 1))) {
            rail.querySelector(`.tag-chip[data-doc-id="${docId}"]`)?.focus();
        }
    });
}

// ---- Context menus ----
function _ensureContextMenu() {
    let menu = document.getElementById('context-menu');
    if (!menu) {
        menu = document.createElement('div');
        menu.id = 'context-menu';
        menu.className = 'context-menu hidden';
        document.body.appendChild(menu);
    }
    return menu;
}

function _showMenuAt(menu, x, y) {
    menu.classList.remove('hidden');
    // Position so it doesn't go off-screen.
    const rect = menu.getBoundingClientRect();
    let left = x, top = y;
    if (x + rect.width > window.innerWidth) left = window.innerWidth - rect.width - 4;
    if (y + rect.height > window.innerHeight) top = window.innerHeight - rect.height - 4;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
}

function _closeAllMenus() {
    document.querySelectorAll('.context-menu').forEach(m => m.classList.add('hidden'));
}

function showDocContextMenu(x, y, docId) {
    const menu = _ensureContextMenu();
    const doc = state.documents[docId];
    if (!doc) return;
    const selectedDocIds = Array.from(state.fileSelection.docIds);
    const selectedFolderIds = Array.from(state.fileSelection.folderIds);
    const isMulti = selectedDocIds.length + selectedFolderIds.length > 1;
    menu.innerHTML = `
        <div class="cm-item" data-action="open"><i class="fa-solid fa-folder-open"></i> Open</div>
        <div class="cm-item" data-action="open-other"><i class="fa-solid fa-window-restore"></i> Open in other viewport</div>
        <div class="cm-sep"></div>
        <div class="cm-item" data-action="rename"><i class="fa-solid fa-pen"></i> Rename <span class="cm-key">F2</span></div>
        <div class="cm-item" data-action="duplicate"><i class="fa-solid fa-clone"></i> Duplicate</div>
        <div class="cm-item" data-action="move"><i class="fa-solid fa-folder-tree"></i> Move to...</div>
        <div class="cm-item" data-action="fav"><i class="fa-${doc.favorite ? 'solid' : 'regular'} fa-star"></i> ${doc.favorite ? 'Unstar' : 'Star'}</div>
        <div class="cm-item" data-action="tag"><i class="fa-solid fa-tag"></i> ${isDocTagged(docId) ? 'Untag' : 'Tag'}</div>
        <div class="cm-item" data-action="info"><i class="fa-solid fa-circle-info"></i> Properties</div>
        <div class="cm-item" data-action="parsed-md"><i class="fa-solid fa-file-lines"></i> View parsed Markdown</div>
        <div class="cm-sep"></div>
        <div class="cm-item cm-danger" data-action="delete"><i class="fa-solid fa-trash"></i> Delete <span class="cm-key">Del</span></div>
    `;
    _showMenuAt(menu, x, y);
    menu.querySelectorAll('.cm-item').forEach(item => {
        item.onclick = () => {
            const action = item.dataset.action;
            _closeAllMenus();
            if (action === 'open') openDocumentSmart(docId);
            else if (action === 'open-other') {
                const otherSide = state.lastActiveSide === 'left' ? 'right' : 'left';
                setActiveDocument(otherSide, docId);
                pushRecentDoc(docId);
            }
            else if (action === 'rename') enableRename(docId);
            else if (action === 'duplicate') duplicateDocument(docId);
            else if (action === 'move') showMoveDialog(selectedDocIds, selectedFolderIds);
            else if (action === 'fav') toggleFavorite(docId);
            else if (action === 'tag') toggleDocTag(docId);
            else if (action === 'info') showFileProperties(docId);
            else if (action === 'parsed-md') showParsedMarkdown(docId);
            else if (action === 'delete') {
                if (isMulti) showBulkDeleteDialog();
                else deleteDocument(docId);
            }
        };
    });
}

function showFolderContextMenu(x, y, folderId) {
    const menu = _ensureContextMenu();
    const folder = getFolder(folderId);
    if (!folder) return;
    const selectedFolderIds = Array.from(state.fileSelection.folderIds);
    const selectedDocIds = Array.from(state.fileSelection.docIds);
    menu.innerHTML = `
        <div class="cm-item" data-action="open"><i class="fa-solid fa-folder-open"></i> Open</div>
        <div class="cm-item" data-action="new-sub"><i class="fa-solid fa-folder-plus"></i> New subfolder</div>
        <div class="cm-sep"></div>
        <div class="cm-item" data-action="rename"><i class="fa-solid fa-pen"></i> Rename</div>
        <div class="cm-item" data-action="move"><i class="fa-solid fa-folder-tree"></i> Move to...</div>
        <div class="cm-sep"></div>
        <div class="cm-item cm-danger" data-action="delete"><i class="fa-solid fa-trash"></i> Delete</div>
    `;
    _showMenuAt(menu, x, y);
    menu.querySelectorAll('.cm-item').forEach(item => {
        item.onclick = () => {
            const action = item.dataset.action;
            _closeAllMenus();
            if (action === 'open') {
                state.currentFolderId = folderId;
                state.fileSelection.docIds.clear();
                state.fileSelection.folderIds.clear();
                saveSettings();
                renderDocList();
            } else if (action === 'new-sub') {
                promptForNewFolder(folderId);
            } else if (action === 'rename') {
                promptForFolderRename(folderId);
            } else if (action === 'move') {
                showMoveDialog(selectedDocIds, selectedFolderIds);
            } else if (action === 'delete') {
                showDeleteFolderDialog(folderId);
            }
        };
    });
}

function showEmptyAreaContextMenu(x, y) {
    const menu = _ensureContextMenu();
    menu.innerHTML = `
        <div class="cm-item" data-action="new-folder"><i class="fa-solid fa-folder-plus"></i> New folder here</div>
        <div class="cm-item" data-action="import"><i class="fa-solid fa-file-arrow-up"></i> Import PDFs here</div>
        <div class="cm-sep"></div>
        <div class="cm-item" data-action="select-all"><i class="fa-solid fa-check-double"></i> Select all</div>
        <div class="cm-item" data-action="paste"><i class="fa-solid fa-paste"></i> Paste</div>
    `;
    _showMenuAt(menu, x, y);
    menu.querySelectorAll('.cm-item').forEach(item => {
        item.onclick = () => {
            const action = item.dataset.action;
            _closeAllMenus();
            if (action === 'new-folder') promptForNewFolder(state.currentFolderId);
            else if (action === 'import') document.getElementById('pdf-upload-input').click();
            else if (action === 'select-all') selectAllFiles();
            else if (action === 'paste') pasteClipboardFiles();
        };
    });
}

// ---- Drag & drop ----
async function handleFolderDrop(e, targetFolderId) {
    const folderIdRaw = e.dataTransfer.getData('application/x-folder-id');
    const docIdsRaw = e.dataTransfer.getData('application/x-doc-ids');
    let movedAny = false;
    if (folderIdRaw) {
        if (await moveFolder(folderIdRaw, targetFolderId)) movedAny = true;
    }
    if (docIdsRaw) {
        try {
            const ids = JSON.parse(docIdsRaw);
            for (const docId of ids) {
                const doc = state.documents[docId];
                if (doc && state.folders[targetFolderId]) {
                    doc.folderId = targetFolderId;
                    doc.modifiedAt = Date.now();
                    _saveDocById(docId);
                    movedAny = true;
                }
            }
        } catch (err) { console.warn('Bad drag data', err); }
    }
    if (movedAny) {
        saveSettings();
        renderDocList();
    }
}

// ---- Folder prompts ----
async function promptForNewFolder(parentId) {
    const name = await showPromptModal("New Folder", "");
    if (name && name.trim()) {
        await createFolder(name, parentId || ROOT_FOLDER_ID);
    }
}

async function promptForFolderRename(folderId) {
    const folder = getFolder(folderId);
    if (!folder) return;
    const name = await showPromptModal("Rename Folder", folder.name);
    if (name && name.trim()) {
        await renameFolder(folderId, name);
    }
}

function showDeleteFolderDialog(folderId) {
    const folder = getFolder(folderId);
    if (!folder) return;
    // Use a simple choice modal: choose between cascade-delete and move-to-root.
    const choice = confirm(
        `Delete folder "${folder.name}"?\n\nClick OK to DELETE all files inside (and subfolders).\nClick Cancel to instead move the contents to Root and just remove the empty folder(s).`
    );
    if (choice) {
        deleteFolder(folderId, { moveContentsToRoot: false });
    } else {
        deleteFolder(folderId, { moveContentsToRoot: true });
    }
}

// ---- File operations ----
async function duplicateDocument(docId) {
    const src = state.documents[docId];
    if (!src) return;
    els.loadingSpinner.classList.remove('hidden');
    els.loadingSpinner.querySelector('span').innerText = `Duplicating ${src.name}...`;
    try {
        // Server-side duplicate: copies the PDF file + annotations.
        const result = await Api.duplicateDocument(docId);
        const newId = result.id;
        const newName = result.name;

        // Fetch the new doc's full metadata and add to state (lazy-loaded).
        const fullDoc = await Api.getDocument(newId);
        state.documents[newId] = {
            id: fullDoc.id,
            name: fullDoc.name,
            file: null,
            pdfDoc: null,
            pageCount: fullDoc.pageCount,
            thumbnail: fullDoc.thumbnail,
            pageIds: fullDoc.pageIds || [],
            folderId: fullDoc.folderId || 'root',
            fileSize: fullDoc.fileSize || 0,
            createdAt: fullDoc.createdAt,
            modifiedAt: fullDoc.modifiedAt,
            favorite: !!fullDoc.favorite,
            fileHash: fullDoc.fileHash,
        };
        // Don't pre-load annotations — they'll be lazy-loaded with the doc.

        showModal("Duplicated", `Created copy: ${newName}`);
    } catch (err) {
        console.error('Duplicate failed:', err);
        showModal("Error", "Failed to duplicate document.");
    } finally {
        els.loadingSpinner.classList.add('hidden');
        renderDocList();
    }
}

function _uniqueNameInFolder(desiredName, folderId, excludeDocId = null) {
    let candidate = desiredName;
    let counter = 1;
    const baseName = desiredName.replace(/\.pdf$/i, '');
    const hasPdfExt = /\.pdf$/i.test(desiredName);
    while (Object.values(state.documents).some(d =>
        d.id !== excludeDocId &&
        d.folderId === folderId &&
        d.name.toLowerCase() === candidate.toLowerCase()
    )) {
        candidate = `${baseName} (${counter})${hasPdfExt ? '.pdf' : ''}`;
        counter++;
    }
    return candidate;
}

// ---- Bulk operations ----
function selectAllFiles() {
    // Select all docs in the current folder (the visible level of the tree).
    const items = _collectVisibleItems(state.currentFolderId || ROOT_FOLDER_ID);
    state.fileSelection.docIds.clear();
    state.fileSelection.folderIds.clear();
    items.forEach(i => {
        if (i.kind === 'doc') state.fileSelection.docIds.add(i.id);
        else state.fileSelection.folderIds.add(i.id);
    });
    renderDocList();
}

function clearFileSelection() {
    state.fileSelection.docIds.clear();
    state.fileSelection.folderIds.clear();
    renderDocList();
}

function showBulkDeleteDialog() {
    const docCount = state.fileSelection.docIds.size;
    const folderCount = state.fileSelection.folderIds.size;
    if (docCount === 0 && folderCount === 0) return;
    if (!confirm(`Delete ${docCount} file(s) and ${folderCount} folder(s)?\n\nFolders will be deleted along with all files inside.`)) return;
    _bulkDelete();
}

async function _bulkDelete() {
    els.loadingSpinner.classList.remove('hidden');
    els.loadingSpinner.querySelector('span').innerText = "Deleting...";
    try {
        for (const docId of Array.from(state.fileSelection.docIds)) {
            await _deleteDocumentRecord(docId);
        }
        for (const folderId of Array.from(state.fileSelection.folderIds)) {
            await deleteFolder(folderId, { silent: true, moveContentsToRoot: false });
        }
        state.fileSelection.docIds.clear();
        state.fileSelection.folderIds.clear();
        showModal("Deleted", "Selected items removed.");
    } catch (err) {
        console.error('Bulk delete failed:', err);
        showModal("Error", "Some items could not be deleted.");
    } finally {
        els.loadingSpinner.classList.add('hidden');
        renderDocList();
        renderMarkersForView('left');
        renderMarkersForView('right');
    }
}

// Internal: removes a document and its annotations/links/embeddings without prompting.
async function _deleteDocumentRecord(id) {
    if (!state.documents[id]) return;
    delete state.documents[id];
    delete state.annotations[id];
    // Drop the resume-on-reopen position memory for this doc too.
    if (state.lastPositions) delete state.lastPositions[id];
    // Drop cached OCR line boxes for this doc (server deletes page_text on
    // cascade, so the cached entries are now dead).
    if (typeof invalidateOcrLinesCache === 'function') invalidateOcrLinesCache(id);
    // Untag it (quick-switch rail) — the doc no longer exists.
    if (Array.isArray(state.taggedDocIds)) {
        state.taggedDocIds = state.taggedDocIds.filter(x => x !== id);
    }
    // Embeddings live server-side now; nothing to filter here.

    // Remove from links list (client-side cache) and on the server.
    const updatedLinks = state.links.filter(l =>
        (l.source.docId || l.source.doc_id) !== id &&
        (l.target.docId || l.target.doc_id) !== id
    );
    // Delete the dead links from the server.
    const deadLinks = state.links.filter(l =>
        (l.source.docId || l.source.doc_id) === id ||
        (l.target.docId || l.target.doc_id) === id
    );
    state.links = updatedLinks;

    // Remove from recent list.
    state.recentDocIds = state.recentDocIds.filter(rid => rid !== id);

    // Server-side cascade delete (file + annotations + embeddings + links).
    try {
        await Api.deleteDocument(id);
    } catch (err) {
        console.error('Failed to delete document from server:', err);
    }
}

// ---- File properties ----
function showFileProperties(docId) {
    const doc = state.documents[docId];
    if (!doc) return;
    const annoCount = state.annotations[docId]
        ? Object.keys(state.annotations[docId]).length
        : 0;
    const linkCount = state.links.filter(l => l.source.docId === docId || l.target.docId === docId).length;
    const embCount = state.embeddings.filter(e => e.docId === docId).length;
    const folderName = doc.folderId && state.folders[doc.folderId] ? state.folders[doc.folderId].name : 'Root';
    const pathArr = getFolderPath(doc.folderId || ROOT_FOLDER_ID).map(f => f.name).join(' / ');

    const html = `
        <div class="properties-grid">
            <div class="prop-label">Name</div><div class="prop-value">${escapeHtml(doc.name)}</div>
            <div class="prop-label">ID</div><div class="prop-value mono">${doc.id}</div>
            <div class="prop-label">Folder</div><div class="prop-value">${escapeHtml(pathArr)}</div>
            <div class="prop-label">Pages</div><div class="prop-value">${doc.pageCount}</div>
            <div class="prop-label">File Size</div><div class="prop-value">${formatFileSize(doc.fileSize)}</div>
            <div class="prop-label">Imported</div><div class="prop-value">${formatDate(doc.createdAt)}</div>
            <div class="prop-label">Modified</div><div class="prop-value">${formatDate(doc.modifiedAt)}</div>
            <div class="prop-label">Favorite</div><div class="prop-value">${doc.favorite ? 'Yes' : 'No'}</div>
            <div class="prop-label">Annotations</div><div class="prop-value">${annoCount} page(s) with annotations</div>
            <div class="prop-label">Links</div><div class="prop-value">${linkCount}</div>
            <div class="prop-label">Embeddings</div><div class="prop-value">${embCount}</div>
        </div>
    `;
    showModal("File Properties", html);
}

// ---- View parsed Markdown ----
// Opens a modal showing the LangChain chunk breakdown for a document. Each
// chunk is delimited by a banner so the boundary between chunks is visible:
//
//   ============ chunk-1 ===============
//   Chapter 2 > Methods
//   <chunk text>
//   ============ chunk-2 ===============
//   ...
//
// The chunk text already carries the page's Markdown content (with the
// heading path on its own line), so we render chunks directly — no separate
// "raw page markdown" block. The chunk boundaries come straight from the
// backend (embeddings.get_doc_parsed_markdown), which re-runs the same
// splitters used at index time and honors the current chunk-size setting.
let _parsedMdData = null;     // last fetched document breakdown

function _formatParsedPage(page) {
    // Build the verbatim text shown in the <pre> for one page: chunks only.
    // Chunks are numbered GLOBALLY across the whole PDF (not per page), so a
    // chunk that spans a page boundary keeps its number and reappears on each
    // page it touches. The page where the chunk starts shows
    //   ============ chunk-N ===============
    // and any page where the same chunk CONTINUES from a previous page shows
    //   ============ chunk-N continue ===============
    const lines = [];
    if (!page || page.status === 'not_parsed') {
        lines.push('(This page has not been parsed yet. Index the document first.)');
        return lines.join('\n');
    }
    if (page.status === 'no_text') {
        lines.push('(No text could be recovered for this page.)');
        return lines.join('\n');
    }
    if (page.status === 'failed') {
        lines.push('(Parsing failed for this page.)');
        return lines.join('\n');
    }
    const chunks = page.chunks || [];
    if (chunks.length === 0) {
        lines.push('(no chunks produced for this page)');
        return lines.join('\n');
    }
    for (const c of chunks) {
        if (c.is_continuation) {
            lines.push(`============ chunk-${c.index} continue ===============`);
        } else {
            lines.push(`============ chunk-${c.index} ===============`);
        }
        // Show the heading path only on the page where the chunk STARTS — a
        // continuation already showed it on the originating page.
        if (c.heading_path && !c.is_continuation) {
            lines.push(c.heading_path);
        }
        lines.push(c.text);
        lines.push('');
    }
    return lines.join('\n');
}

async function showParsedMarkdown(docId) {
    const doc = state.documents[docId];
    if (!doc) return;
    const modal = document.getElementById('parsed-md-modal');
    const titleEl = document.getElementById('parsed-md-title');
    const bodyEl = document.getElementById('parsed-md-body');
    const metaEl = document.getElementById('parsed-md-meta');
    const selectEl = document.getElementById('parsed-md-page-select');

    // Pass the current chat-setting chunk size so the viewer reflects any
    // change the user just made in the AI settings — without a re-index.
    const chunkSize = state.aiSettings && state.aiSettings.chunkSize
        ? Number(state.aiSettings.chunkSize) : null;

    titleEl.textContent = `Parsed Markdown — ${doc.name}`;
    bodyEl.textContent = 'Loading…';
    metaEl.textContent = '';
    selectEl.innerHTML = '';
    modal.classList.remove('hidden');

    let data;
    try {
        data = await Api.getDocumentMarkdown(docId, chunkSize);
    } catch (err) {
        bodyEl.textContent = 'Failed to load parsed markdown:\n' + String(err);
        return;
    }
    _parsedMdData = data;

    if (!data.indexed) {
        bodyEl.textContent =
            'This document has not been indexed yet.\n\n' +
            'Open the AI panel and click "Index Documents" (or "Re-index") to ' +
            'parse it with LiteParse. The parsed Markdown and chunk breakdown ' +
            'will appear here once indexing is done.';
        metaEl.textContent = 'Not indexed';
        return;
    }

    // Populate the page selector. Chunk numbers are GLOBAL across the whole
    // PDF, so each page's label shows the range of global chunk numbers it
    // contains (e.g. "chunk 3-5") — that's what makes the numbering meaningful
    // when chunks span page boundaries.
    const pages = data.pages || [];
    const totalChunks = (data.total_chunks != null) ? data.total_chunks : null;
    pages.forEach((p, i) => {
        const opt = document.createElement('option');
        opt.value = String(i);
        const pchunks = p.chunks || [];
        let label;
        if (pchunks.length === 0) {
            label = 'no chunks';
        } else {
            const idxs = pchunks.map(c => c.index);
            const lo = Math.min(...idxs), hi = Math.max(...idxs);
            label = (lo === hi) ? `chunk ${lo}` : `chunk ${lo}-${hi}`;
            const cont = pchunks.filter(c => c.is_continuation).length;
            if (cont > 0) label += ` · ${cont} continue`;
        }
        opt.textContent = `Page ${p.page_num} · ${p.status} · ${label}`;
        selectEl.appendChild(opt);
    });

    const renderPage = (idx) => {
        const p = pages[idx];
        if (!p) { bodyEl.textContent = ''; return; }
        bodyEl.textContent = _formatParsedPage(p);
        // Show the active chunk-size config (from the backend response, which
        // echoes back what was actually applied) so the user can confirm their
        // chat-setting value is reflected in the viewer. Total chunks are the
        // document-global count (not per page) so the user sees the real
        // number of embedded segments for the current size.
        const cs = (data.chunk_size != null) ? data.chunk_size : '1000';
        const co = (data.chunk_overlap != null) ? data.chunk_overlap : '100';
        const totalStr = (totalChunks != null) ? `${totalChunks} total chunks · ` : '';
        metaEl.textContent = `Page ${p.page_num} / ${pages.length} · ` +
            `${p.status} · ${totalStr}chunk_size=${cs} overlap=${co}`;
    };

    selectEl.onchange = () => renderPage(parseInt(selectEl.value, 10) || 0);
    renderPage(0);
}

function closeParsedMarkdownModal() {
    const modal = document.getElementById('parsed-md-modal');
    if (modal) modal.classList.add('hidden');
}

// ---- Paste / clipboard ----
let _clipboardDocIds = [];
async function copySelectedFiles() {
    _clipboardDocIds = Array.from(state.fileSelection.docIds);
    if (_clipboardDocIds.length > 0) {
        // Visual feedback via the AI status text would be weird; use a transient toast via the modal.
        // Keep it lightweight — no modal popup.
    }
}

async function pasteClipboardFiles() {
    if (_clipboardDocIds.length === 0) {
        showModal("Paste", "Clipboard is empty. Select files and press Ctrl+C first.");
        return;
    }
    els.loadingSpinner.classList.remove('hidden');
    els.loadingSpinner.querySelector('span').innerText = "Pasting files...";
    try {
        const targetFolder = state.currentFolderId || ROOT_FOLDER_ID;
        for (const srcId of _clipboardDocIds) {
            const src = state.documents[srcId];
            if (!src) continue;
            await duplicateDocument(srcId); // duplicate keeps the same folder; we then move it.
            // Find the new doc — it's the most recently added.
            const newId = Object.keys(state.documents).sort((a, b) =>
                (state.documents[b].createdAt || 0) - (state.documents[a].createdAt || 0)
            )[0];
            if (newId && newId !== srcId) {
                state.documents[newId].folderId = targetFolder;
                state.documents[newId].name = _uniqueNameInFolder(src.name, targetFolder, srcId);
                _saveDocById(newId);
            }
        }
        showModal("Pasted", `Duplicated ${_clipboardDocIds.length} file(s) into ${state.folders[targetFolder].name}.`);
    } catch (err) {
        console.error('Paste failed:', err);
        showModal("Error", "Failed to paste files.");
    } finally {
        els.loadingSpinner.classList.add('hidden');
        renderDocList();
    }
}

// ---- Sort / search UI bindings ----
function setSortBy(by) {
    if (state.fileSort.by === by) {
        state.fileSort.order = state.fileSort.order === 'asc' ? 'desc' : 'asc';
    } else {
        state.fileSort.by = by;
        state.fileSort.order = 'asc';
    }
    // Close the sort dropdown after a selection is made.
    const dd = document.getElementById('sort-dropdown');
    if (dd) dd.classList.add('hidden');
    saveSettings();
    renderDocList();
}

function setExplorerQuery(q) {
    state.fileExplorerQuery = q || '';
    renderDocList();
}

// ---- Global click handler to close context menus ----
window.addEventListener('click', (e) => {
    if (!e.target.closest('.context-menu') && !e.target.closest('[data-no-close-menu]')) {
        _closeAllMenus();
    }
});
window.addEventListener('blur', _closeAllMenus);

// Expose to global scope for inline onclick handlers.
window.openDocumentSmart = openDocumentSmart;
window.toggleFavorite = toggleFavorite;
window.toggleDocTag = toggleDocTag;
window.duplicateDocument = duplicateDocument;
window.showMoveDialog = showMoveDialog;
window.showFileProperties = showFileProperties;
window.showParsedMarkdown = showParsedMarkdown;
window.closeParsedMarkdownModal = closeParsedMarkdownModal;
window.selectAllFiles = selectAllFiles;
window.clearFileSelection = clearFileSelection;
window.showBulkDeleteDialog = showBulkDeleteDialog;
window.promptForNewFolder = promptForNewFolder;
window.setSortBy = setSortBy;
window.setExplorerQuery = setExplorerQuery;
window.copySelectedFiles = copySelectedFiles;
window.pasteClipboardFiles = pasteClipboardFiles;

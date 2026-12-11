// ==========================================
// chatmention.js — "@" file / folder scope for the AI chat
// ==========================================
// Type "@" in the chat box to pick PDFs and/or folders. The picks appear as
// chips above the input; while any chip is present the question is answered
// ONLY from those PDFs (folders include every PDF inside, sub-folders too).
// Remove the chips (×) to go back to searching the whole project.
//
// Keyboard in the picker: ↑ ↓ to move, Enter / Tab to choose, Esc to close.
// Public API (used by ai.js): getChatScope() -> { items, docIds }, clearChatScope()

(function () {
    const scope = [];   // [{ type: 'doc' | 'folder', id, name }]
    let popup = null, chipsBar = null, input = null;
    let matches = [], activeIdx = 0, tokenStart = -1;

    const esc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s)) :
        String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

    const rootId = () => (typeof ROOT_FOLDER_ID !== 'undefined' ? ROOT_FOLDER_ID : 'root');

    // ---- scope resolution (done at send time, so it reflects the current tree) ----
    function docsInFolder(folderId) {
        const ids = [folderId].concat(typeof getDescendantFolderIds === 'function' ? getDescendantFolderIds(folderId) : []);
        return Object.values(state.documents || {})
            .filter(d => ids.includes(d.folderId || rootId()))
            .map(d => d.id);
    }

    function getChatScope() {
        const docIds = new Set();
        scope.forEach(it => {
            if (it.type === 'doc') { if (state.documents[it.id]) docIds.add(it.id); }
            else docsInFolder(it.id).forEach(id => docIds.add(id));
        });
        return { items: scope.slice(), docIds: Array.from(docIds) };
    }

    function clearChatScope() { scope.length = 0; renderChips(); }

    // ---- chips ----
    function renderChips() {
        if (!chipsBar) return;
        chipsBar.innerHTML = '';
        chipsBar.classList.toggle('hidden', scope.length === 0);
        scope.forEach((it, i) => {
            const chip = document.createElement('span');
            chip.className = 'mention-chip ' + (it.type === 'folder' ? 'mention-chip-folder' : '');
            chip.innerHTML = `<i class="fa-solid ${it.type === 'folder' ? 'fa-folder' : 'fa-file-pdf'}"></i>` +
                `<span class="mention-chip-name">${esc(it.name)}</span>` +
                `<button type="button" class="mention-chip-x" title="Remove" aria-label="Remove ${esc(it.name)}">&times;</button>`;
            chip.querySelector('button').onclick = () => { scope.splice(i, 1); renderChips(); updateStatus(); input && input.focus(); };
            chipsBar.appendChild(chip);
        });
        updateStatus();
    }

    function updateStatus() {
        if (typeof updateAIStatus !== 'function') return;
        if (scope.length) {
            const n = getChatScope().docIds.length;
            updateAIStatus(`Answering only from ${n} selected PDF${n === 1 ? '' : 's'}`);
        } else if (document.getElementById('ai-status')?.innerText.startsWith('Answering only')) {
            updateAIStatus('Ready');
        }
    }

    // ---- popup ----
    function folderLabel(f) {
        const path = typeof getFolderPath === 'function' ? getFolderPath(f.id).filter(p => p.id !== rootId()).map(p => p.name) : [f.name];
        return path.join(' / ') || f.name;
    }

    function buildMatches(q) {
        q = q.toLowerCase();
        const out = [];
        Object.values(state.folders || {}).forEach(f => {
            if (f.id === rootId()) return;
            const label = folderLabel(f);
            if (!q || label.toLowerCase().includes(q)) out.push({ type: 'folder', id: f.id, name: f.name, sub: label, n: docsInFolder(f.id).length });
        });
        Object.values(state.documents || {}).forEach(d => {
            if (!q || d.name.toLowerCase().includes(q)) out.push({ type: 'doc', id: d.id, name: d.name });
        });
        // Already-picked items are hidden; names starting with the query rank first.
        const picked = new Set(scope.map(s => s.type + ':' + s.id));
        return out.filter(m => !picked.has(m.type + ':' + m.id))
            .sort((a, b) => (b.name.toLowerCase().startsWith(q) - a.name.toLowerCase().startsWith(q)) ||
                (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'folder' ? -1 : 1)))
            .slice(0, 8);
    }

    function renderPopup() {
        if (!popup) return;
        if (!matches.length) {
            popup.innerHTML = '<div class="mention-empty">No matching files or folders</div>';
        } else {
            popup.innerHTML = '';
            matches.forEach((m, i) => {
                const row = document.createElement('div');
                row.className = 'mention-item' + (i === activeIdx ? ' active' : '');
                row.innerHTML = `<i class="fa-solid ${m.type === 'folder' ? 'fa-folder' : 'fa-file-pdf'}"></i>` +
                    `<span class="mention-item-name">${esc(m.sub || m.name)}</span>` +
                    (m.type === 'folder' ? `<span class="mention-item-n">${m.n} PDF${m.n === 1 ? '' : 's'}</span>` : '');
                row.onmousedown = (e) => e.preventDefault();      // keep focus in the textarea
                row.onclick = () => choose(i);
                row.onmouseenter = () => { activeIdx = i; popup.querySelectorAll('.mention-item').forEach((r, j) => r.classList.toggle('active', j === i)); };
                popup.appendChild(row);
            });
        }
        popup.classList.remove('hidden');
        popup.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    }

    function closePopup() { popup && popup.classList.add('hidden'); matches = []; tokenStart = -1; }
    const isOpen = () => popup && !popup.classList.contains('hidden');

    function choose(i) {
        const m = matches[i];
        if (!m) return;
        // Remove the "@query" text the user typed.
        const caret = input.selectionStart;
        input.value = input.value.slice(0, tokenStart) + input.value.slice(caret);
        input.setSelectionRange(tokenStart, tokenStart);
        scope.push({ type: m.type, id: m.id, name: m.name });
        closePopup();
        renderChips();
        input.focus();
    }

    function onInput() {
        const caret = input.selectionStart;
        const before = input.value.slice(0, caret);
        const mt = /(^|\s)@([^\s@]*)$/.exec(before);
        if (!mt) { closePopup(); return; }
        tokenStart = caret - mt[2].length - 1;
        matches = buildMatches(mt[2]);
        activeIdx = 0;
        renderPopup();
    }

    function onKeyDown(e) {
        if (!isOpen()) {
            // Backspace on an empty box removes the last chip.
            if (e.key === 'Backspace' && !input.value && scope.length) { scope.pop(); renderChips(); }
            return;
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault(); e.stopImmediatePropagation();
            if (matches.length) activeIdx = (activeIdx + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
            renderPopup();
        } else if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault(); e.stopImmediatePropagation();   // don't send the message
            if (matches.length) choose(activeIdx); else closePopup();
        } else if (e.key === 'Escape') {
            e.preventDefault(); e.stopImmediatePropagation();
            closePopup();
        }
    }

    function init() {
        input = document.getElementById('chat-input');
        const card = input && input.closest('.fs-composer-card');
        if (!input || !card) return;
        const wrap = input.parentElement;                      // .relative wrapper around textarea + send button

        chipsBar = document.createElement('div');
        chipsBar.id = 'mention-chips';
        chipsBar.className = 'hidden';
        card.insertBefore(chipsBar, wrap);

        popup = document.createElement('div');
        popup.id = 'mention-popup';
        popup.className = 'hidden';
        wrap.appendChild(popup);

        input.placeholder = 'Ask about this document… (type @ to pick files or folders)';
        input.addEventListener('keydown', onKeyDown, true);    // capture: runs before the Enter-to-send handler
        input.addEventListener('input', onInput);
        input.addEventListener('blur', () => setTimeout(closePopup, 150));
        input.addEventListener('click', onInput);
    }

    window.getChatScope = getChatScope;
    window.clearChatScope = clearChatScope;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

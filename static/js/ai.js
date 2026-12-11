// ==========================================
// 📁 6. ai.js
// ==========================================
async function createNewChat() {
    try {
        // Create the chat on the server first — it returns the canonical ID.
        const created = await Api.createChat('New Chat');
        const newChat = {
            id: created.id,
            title: created.title || 'New Chat',
            messages: created.messages || []
        };
        state.chats.unshift(newChat);
        state.currentChatId = newChat.id;
        renderChatList();
        renderChatMessages();
        els.chatInput.focus();
        if (typeof closeChatHistory === 'function') closeChatHistory();
    } catch (err) {
        console.error('Failed to create new chat:', err);
        showModal('Error', `Could not create chat: ${escapeHtml(String(err))}`);
    }
}

async function switchChat(chatId) {
    state.currentChatId = chatId;
    renderChatList();
    renderChatMessages();
    if (typeof closeChatHistory === 'function') closeChatHistory();
}

async function deleteChat(chatId, event) {
    if(event) event.stopPropagation();
    if(!confirm("Delete this chat history?")) return;

    state.chats = state.chats.filter(c => c.id !== chatId);
    await deleteChatFromDB(chatId);

    if (state.currentChatId === chatId) {
        if (state.chats.length > 0) {
            state.currentChatId = state.chats[0].id;
        } else {
            createNewChat();
            return; 
        }
    }
    renderChatList();
    renderChatMessages();
}

async function renameChat(chatId, currentTitle, event) {
    if(event) event.stopPropagation();
    
    const newTitle = await showPromptModal("Rename Chat", currentTitle);
    if (newTitle && newTitle.trim() !== "") {
        const chat = state.chats.find(c => c.id === chatId);
        if (chat) {
            chat.title = newTitle.trim();
            await saveChatToDB(chat);
            renderChatList();
        }
    }
}

function renderChatList() {
    els.chatList.innerHTML = '';
    state.chats.forEach(chat => {
        const div = document.createElement('div');
        div.className = `chat-list-item ${chat.id === state.currentChatId ? 'active' : ''}`;
        div.innerHTML = `
            <div class="truncate pr-6">${chat.title}</div>
            <div class="chat-item-actions">
                <div class="action-btn action-rename" onclick="renameChat('${chat.id}', '${escapeHtml(chat.title)}', event)" title="Rename"><i class="fa-solid fa-pen"></i></div>
                <div class="action-btn action-delete" onclick="deleteChat('${chat.id}', event)" title="Delete"><i class="fa-solid fa-trash"></i></div>
            </div>
        `;
        div.onclick = () => switchChat(chat.id);
        els.chatList.appendChild(div);
    });
}

function renderChatMessages() {
    els.chatHistory.innerHTML = '';
    const chat = state.chats.find(c => c.id === state.currentChatId);
    if (!chat) return;

    if (chat.messages.length === 0) {
        els.chatHistory.innerHTML = `
            <div class="fs-hint-card text-center text-xs text-gray-500">
                Ask a question about the loaded PDFs.
                <br>Uses <span class="font-mono">nomic-embed-text</span> & local LLM.
            </div>`;
        return;
    }

    chat.messages.forEach(msg => {
        let htmlContent = msg.html;

        if (msg.role === 'assistant' && msg.context && htmlContent.includes('jumpToCitation')) {
            // Helper: server sources use snake_case (doc_id, page_id, docName);
            // older in-memory chunks used camelCase. Normalize.
            const getDocId = (chunk) => chunk.doc_id || chunk.docId;
            const getPageId = (chunk) => chunk.page_id || chunk.pageId;
            const getDocName = (chunk) => chunk.docName || chunk.doc_name || 'Unknown';
            const getTooltip = (chunk) => {
                const snippet = chunk.text.length > 150 ? chunk.text.substring(0, 150) + "..." : chunk.text;
                return `Source: ${getDocName(chunk)} (Page ${getCurrentPageNumForChunk(chunk)})&#10;Text: ${snippet}`;
            };

            htmlContent = htmlContent.replace(
                /<span class="citation-chip" onclick="jumpToCitation\((\d+)\)">(\d+)<\/span>/g,
                (match, idxStr, text) => {
                    const idx = parseInt(idxStr);
                    const chunk = msg.context[idx];
                    if (chunk) {
                        return `<span class="citation-chip" onclick="handleCitationClick(this)" data-doc="${getDocId(chunk)}" data-page-id="${getPageId(chunk)}" data-text="${encodeURIComponent(chunk.text)}" title="${escapeHtml(getTooltip(chunk))}">${text}</span>`;
                    }
                    return match;
                }
            );

            htmlContent = htmlContent.replace(
                /<span class="text-\[10px\] bg-blue-50 text-blue-600 border border-blue-200 px-2 py-1 rounded cursor-pointer hover:bg-blue-100" onclick="jumpToCitation\((\d+)\)">.*?<\/span>/g,
                (match, idxStr) => {
                    const idx = parseInt(idxStr);
                    const chunk = msg.context[idx];
                    if (chunk) {
                        return `<span class="text-[10px] bg-blue-50 text-blue-600 border border-blue-200 px-2 py-1 rounded cursor-pointer hover:bg-blue-100" onclick="handleCitationClick(this)" data-doc="${getDocId(chunk)}" data-page-id="${getPageId(chunk)}" data-text="${encodeURIComponent(chunk.text)}" title="${escapeHtml(getTooltip(chunk))}">[${idx+1}]</span>`;
                    }
                    return match;
                }
            );
        }
        appendMessageToDOM(msg.role, htmlContent);
    });
    els.chatHistory.scrollTop = els.chatHistory.scrollHeight;
}

function appendMessageToDOM(role, htmlContent) {
    const msgDiv = document.createElement('div');
    msgDiv.className = `ai-message ${role}`;
    msgDiv.innerHTML = `<div class="ai-bubble">${htmlContent}</div>`;
    els.chatHistory.appendChild(msgDiv);
    els.chatHistory.scrollTop = els.chatHistory.scrollHeight;
}

function cosineSimilarity(vecA, vecB) {
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
        dotProduct += vecA[i] * vecB[i];
        normA += vecA[i] * vecA[i];
        normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

function getCurrentPageNumForChunk(chunk) {
    const docId = chunk.doc_id || chunk.docId;
    const pageId = chunk.page_id || chunk.pageId;
    const doc = state.documents[docId];
    return doc ? pageNumFromId(doc, pageId) : (chunk.pageNum || '?');
}

async function getEmbedding(text) {
    // Deprecated — embeddings are now computed server-side during indexing.
    // Kept for backward compatibility with any code that still calls it.
    console.warn('getEmbedding() is deprecated — embeddings are computed server-side.');
    return null;
}

async function generateLLMResponse(prompt, onChunk) {
    // Deprecated — chat now goes through Api.streamChat() which does retrieval + LLM in one call.
    // This stub is kept so any external callers don't crash.
    console.warn('generateLLMResponse() is deprecated — use Api.streamChat() instead.');
    if (onChunk) onChunk("LLM generation has moved to the server. Use the chat input to ask questions.");
    return "LLM generation has moved to the server. Use the chat input to ask questions.";
}

async function indexDocuments(force = false) {
    if (state.isIndexing) return;

    state.isIndexing = true;
    updateAIStatus("Indexing PDFs on server...");

    try {
        // Trigger server-side indexing. This call blocks until done — for large
        // libraries (100+ PDFs), consider running this in a background task on the
        // server. For now, we wait synchronously.
        // Pass the current chat-setting chunk size so the embedded chunks match
        // the boundaries the parsed-markdown viewer previews.
        const chunkSize = state.aiSettings && state.aiSettings.chunkSize
            ? Number(state.aiSettings.chunkSize) : null;
        const result = await Api.triggerIndexing(force, chunkSize);
        // The server re-parsed every PDF (force) or all new PDFs with LiteParse,
        // so the cached OCR line boxes (page_text.lines) may have changed.
        // Drop them so the text layer / search re-fetches fresh data.
        if (typeof invalidateOcrLinesCache === 'function') invalidateOcrLinesCache();
        if (state.documents) {
            for (const id in state.documents) {
                if (state.documents[id] && state.documents[id].pageLinesCache) {
                    state.documents[id].pageLinesCache = {};
                }
            }
        }
        if (result && result.total_embeddings !== undefined) {
            state.embeddings = [];  // Embeddings now live server-side; we don't keep them in browser memory.
            updateAIStatus(`Ready. ${result.total_embeddings} segments indexed.`);
        } else {
            updateAIStatus("Ready.");
        }
    } catch (err) {
        console.error('Indexing failed:', err);
        updateAIStatus("Indexing failed. Is Ollama running on the server?");
        showModal("Indexing Error",
            `Could not index documents. Make sure Ollama is running on the server PC<br>` +
            `and the embedding model ("${state.aiSettings?.model || 'llama3.2:latest'}") is pulled.<br><br>` +
            `Error: ${escapeHtml(String(err))}`);
    } finally {
        state.isIndexing = false;
    }
}

function updateAIStatus(msg) {
    els.aiStatus.innerText = msg;
}

// Utility function to extract clean text from HTML
function extractTextFromHTML(html) {
    const tempDiv = document.createElement('div');
    tempDiv.innerHTML = html;
    return tempDiv.innerText || tempDiv.textContent || "";
}

// Renders raw LLM markdown text into safe HTML: markdown -> math (KaTeX) -> citation chips.
// Mirrors the text-box rendering pipeline in annotations.js (marked + katex) so AI answers
// look consistent with the rest of the app (headings, lists, tables, code blocks, bold/italic, math).
function renderMarkdownToHtml(rawText) {
    if (!rawText) return '';

    // 1. Protect math segments from marked (marked would otherwise mangle $...$ / $$...$$)
    let raw = rawText;
    const mathSegments = [];
    let mi = 0;

    raw = raw.replace(/\$\$([\s\S]+?)\$\$/g, (_, expr) => {
        const key = `MATHBLOCK${mi++}END`;
        mathSegments.push({ key, expr, display: true });
        return key;
    });
    raw = raw.replace(/\$([^\n$]+?)\$/g, (_, expr) => {
        const key = `MATHINLINE${mi++}END`;
        mathSegments.push({ key, expr, display: false });
        return key;
    });

    // 2. Markdown -> HTML (headings, lists, tables, bold/italic, fenced code w/ hljs, etc.)
    let html = marked.parse(raw);

    // 3. Re-insert math as rendered KaTeX
    mathSegments.forEach(({ key, expr, display }) => {
        let rendered;
        try {
            rendered = katex.renderToString(expr.trim(), {
                displayMode: display,
                throwOnError: false,
                output: 'html',
            });
        } catch (err) {
            rendered = `<span class="math-error">${escapeHtml(expr)}</span>`;
        }
        html = html.replaceAll(key, rendered);
    });

    return html;
}

// Inserts citation chips for [n] markers, but only in plain text — never inside <code> blocks,
// so code samples containing things like array[1] are left untouched.
function insertCitationChips(html, scoredEmbeddings) {
    const buildChip = (num) => {
        const idx = parseInt(num) - 1;
        const emb = scoredEmbeddings[idx];
        if (!emb) return null;

        const snippet = emb.text.length > 150 ? emb.text.substring(0, 150) + "..." : emb.text;
        const tooltipText = `Source: ${emb.docName} (Page ${getCurrentPageNumForChunk(emb)})&#10;Text: ${snippet}`;

        // Server sources are snake_case (doc_id / page_id); older chunks camelCase.
        const cDoc = emb.doc_id || emb.docId || '';
        const cPage = emb.page_id || emb.pageId || '';
        return `<span class="citation-chip" onclick="handleCitationClick(this)" data-doc="${cDoc}" data-page-id="${cPage}" data-text="${encodeURIComponent(emb.text)}" title="${escapeHtml(tooltipText)}">${num}</span>`;
    };

    // Split on <pre>...</pre> and <code>...</code> blocks so we skip citation replacement inside them
    const parts = html.split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>)/g);
    return parts.map(part => {
        if (part.startsWith('<pre') || part.startsWith('<code')) return part; // leave code untouched
        return part.replace(/\[(\d+)\]/g, (match, num) => buildChip(num) || match);
    }).join('');
}

// ---- Auto-scroll that the user can override ----
// While an answer streams we follow the bottom, but the moment the user
// scrolls up to read, we stop. Scrolling back to the bottom resumes following.
let chatStickToBottom = true;
let chatScrollListenerAttached = false;
let chatTouching = false;          // finger currently on the chat pane
let chatQuietUntil = 0;            // don't auto-scroll until touch momentum has settled
let chatLastTouchY = null;

function ensureChatScrollListener() {
    if (chatScrollListenerAttached || !els.chatHistory) return;
    chatScrollListenerAttached = true;
    const el = els.chatHistory;

    // Any gesture that moves the view UP (reading earlier text) stops following
    // immediately — no need to wait for a scroll event or get yanked back.
    el.addEventListener('wheel', (e) => {
        if (e.deltaY < 0) chatStickToBottom = false;
    }, { passive: true });

    el.addEventListener('touchstart', (e) => {
        chatTouching = true;
        chatLastTouchY = e.touches[0].clientY;
    }, { passive: true });

    el.addEventListener('touchmove', (e) => {
        const y = e.touches[0].clientY;
        // Finger moving DOWN the screen = content scrolls up.
        if (chatLastTouchY !== null && y > chatLastTouchY) chatStickToBottom = false;
        chatLastTouchY = y;
    }, { passive: true });

    const endTouch = () => {
        chatTouching = false;
        chatLastTouchY = null;
        chatQuietUntil = Date.now() + 1500;   // let fling/momentum finish
    };
    el.addEventListener('touchend', endTouch, { passive: true });
    el.addEventListener('touchcancel', endTouch, { passive: true });

    el.addEventListener('scroll', () => {
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceFromBottom >= 40) {
            chatStickToBottom = false;           // scrolled away
        } else if (distanceFromBottom <= 4) {
            chatStickToBottom = true;            // reached the very bottom again
        }
        // between 4 and 40 px: keep whatever the user's gesture decided
    }, { passive: true });
}

function scrollChatToBottom() {
    els.chatHistory.scrollTop = els.chatHistory.scrollHeight;
}

async function handleChat() {
    const question = els.chatInput.value.trim();
    if (!question) return;
    if (state.streamingChatId) return;  // one answer at a time

    const chat = state.chats.find(c => c.id === state.currentChatId);
    if (!chat) return;

    // "@" scope: files / folders picked with @ — answer ONLY from those PDFs.
    const scope = typeof getChatScope === 'function' ? getChatScope() : { items: [], docIds: [] };
    if (scope.items.length && scope.docIds.length === 0) {
        updateAIStatus('The selected folder(s) contain no PDFs.');
        return;
    }

    // Mark streaming BEFORE any save so the sync refresh can't wipe the chat pane.
    state.streamingChatId = chat.id;

    // A new question starts at the bottom; the user can scroll away any time after.
    ensureChatScrollListener();
    chatStickToBottom = true;

    if (chat.messages.length === 0) {
        chat.title = question.substring(0, 30) + (question.length > 30 ? "..." : "");
        saveChatToDB(chat);
        renderChatList();
    }

    // User message
    let userHtml = escapeHtml(question);
    if (scope.items.length) {
        userHtml += '<div class="mt-1 flex flex-wrap gap-1">' + scope.items.map(it =>
            `<span class="mention-chip ${it.type === 'folder' ? 'mention-chip-folder' : ''}" style="padding-right:8px">` +
            `<i class="fa-solid ${it.type === 'folder' ? 'fa-folder' : 'fa-file-pdf'}"></i>${escapeHtml(it.name)}</span>`
        ).join('') + '</div>';
    }
    chat.messages.push({ role: 'user', html: userHtml });
    appendMessageToDOM('user', userHtml);

    els.chatInput.value = '';
    updateAIStatus("Thinking...");

    // Build chat history to send to server (last 6 messages, excluding the just-added user question).
    const chatHistory = state.aiSettings.includeChatHistory
        ? chat.messages.slice(0, -1).slice(-6).map(m => ({ role: m.role, html: m.html }))
        : [];

    // Placeholder for the assistant response.
    const assistantMsg = { role: 'assistant', html: '', context: [] };
    chat.messages.push(assistantMsg);

    const msgDiv = document.createElement('div');
    msgDiv.className = `ai-message assistant`;
    msgDiv.innerHTML = `
        <div class="ai-bubble">
            <div class="streaming-content"><span class="text-gray-400 italic">Generating response...</span></div>
            <div class="sources-container"></div>
        </div>
    `;
    els.chatHistory.appendChild(msgDiv);
    els.chatHistory.scrollTop = els.chatHistory.scrollHeight;

    const contentBubble = msgDiv.querySelector('.streaming-content');
    const sourcesContainer = msgDiv.querySelector('.sources-container');

    let scoredEmbeddings = [];

    // Re-render markdown at most ~12 times per second (smooth, cheap).
    let rafPending = false;
    let latestText = '';
    const paintTokens = () => {
        rafPending = false;
        let htmlText = renderMarkdownToHtml(latestText);
        htmlText = insertCitationChips(htmlText, scoredEmbeddings);
        contentBubble.innerHTML = htmlText;
        // Never fight the user's finger or its momentum.
        if (chatStickToBottom && !chatTouching && Date.now() > chatQuietUntil) {
            scrollChatToBottom();
        }
    };

    // Build the chat request — the server will handle retrieval + LLM streaming.
    const request = {
        question: question,
        system_prompt: state.aiSettings.systemPrompt,
        chat_history: chatHistory,
        model: state.aiSettings.model,
        temperature: state.aiSettings.temperature,
        response_style: state.aiSettings.responseStyle,
        strict_rag: state.aiSettings.strictRag,
        skip_llm: state.aiSettings.skipLlm,
        include_chat_history: state.aiSettings.includeChatHistory,
        similarity_threshold: state.aiSettings.similarityThreshold,
        context_budget: state.aiSettings.contextBudget,
        max_chunks: state.aiSettings.maxChunks,
        // null = search the whole project; a list = search only these PDFs.
        doc_ids: scope.items.length ? scope.docIds : null,
    };

    try {
        const finalAnswer = await Api.streamChat(request, {
            onSources: (sources) => {
                scoredEmbeddings = sources || [];
                state.currentContextChunks = scoredEmbeddings;
                assistantMsg.context = scoredEmbeddings;
                // Render sources footer
                if (scoredEmbeddings.length > 0) {
                    let sourcesHtml = '<div class="mt-2 pt-2 border-t border-gray-200 flex flex-wrap gap-1">';
                    scoredEmbeddings.forEach((emb, idx) => {
                        const snippet = emb.text.length > 150 ? emb.text.substring(0, 150) + "..." : emb.text;
                        const tooltipText = `Source: ${emb.docName} (Page ${emb.pageNum || '?'})&#10;Text: ${snippet}`;
                        sourcesHtml += `<span class="text-[10px] bg-blue-50 text-blue-600 border border-blue-200 px-2 py-1 rounded cursor-pointer hover:bg-blue-100" onclick="handleCitationClick(this)" data-doc="${emb.doc_id}" data-page-id="${emb.page_id || ''}" data-text="${encodeURIComponent(emb.text)}" title="${escapeHtml(tooltipText)}">[${idx+1}]</span>`;
                    });
                    sourcesHtml += '</div>';
                    sourcesContainer.innerHTML = sourcesHtml;
                }
            },
            onToken: (chunk, fullText) => {
                latestText = fullText;
                if (!rafPending) {
                    rafPending = true;
                    setTimeout(paintTokens, 80);   // ~12 repaints/s: smooth, and light on phones
                }
            },
            onDone: (answer) => {
                latestText = answer;
                let finalHtml = renderMarkdownToHtml(answer);
                finalHtml = insertCitationChips(finalHtml, scoredEmbeddings);
                contentBubble.innerHTML = finalHtml;
                if (typeof renderMath === 'function') renderMath(contentBubble);
                assistantMsg.html = `<div class="streaming-content">${finalHtml}</div>${sourcesContainer.innerHTML}`;
            },
            onError: (msg) => {
                contentBubble.innerHTML = `<span class="text-red-500">Error: ${escapeHtml(msg)}</span>`;
                assistantMsg.html = `<div class="streaming-content"><span class="text-red-500">Error: ${escapeHtml(msg)}</span></div>`;
            },
        });
        await saveChatToDB(chat);
        updateAIStatus(scope.items.length ? `Answering only from ${scope.docIds.length} selected PDF${scope.docIds.length === 1 ? '' : 's'}` : "Ready");
    } catch (err) {
        console.error('Chat failed:', err);
        contentBubble.innerHTML = `<span class="text-red-500">Error: ${escapeHtml(String(err))}</span>`;
        assistantMsg.html = `<div class="streaming-content"><span class="text-red-500">Error: ${escapeHtml(String(err))}</span></div>`;
        try { await saveChatToDB(chat); } catch (e) {}
        updateAIStatus("Error");
    } finally {
        state.streamingChatId = null;
    }
}

// ---- Citation / source-chip clicks ----------------------------------------
// Pick the viewport that should show a cited PDF:
//   1. a visible panel that already shows this PDF,
//   2. else the right panel, then the left, if visible AND unlocked,
//   3. else (both locked) a visible panel anyway — the user clicked a source
//      on purpose, so it wins over the lock.
// A minimized panel is never chosen (its canvas is hidden).
function _pickCitationSide(docId) {
    const visible = s => state.minimizedSide !== s;
    for (const s of ['right', 'left']) {
        if (visible(s) && state.view[s].docId === docId) return s;
    }
    const usable = s => visible(s) && !state.view[s].locked;
    if (usable('right')) return 'right';
    if (usable('left')) return 'left';
    return visible('right') ? 'right' : 'left';
}

async function openCitation(docId, pageId, text) {
    const doc = state.documents[docId];
    if (!doc) {
        updateAIStatus('That PDF is no longer in this project.');
        return;
    }
    // A page that was deleted since the answer was generated -> page 1.
    if (!pageId || !(doc.pageIds || []).includes(pageId)) {
        pageId = pageIdFromNum(doc, 1);
    }
    const pageNum = pageNumFromId(doc, pageId);
    const side = _pickCitationSide(docId);
    const v = state.view[side];

    // Tracked so renderPage() highlights the cited passage and scrolls to it.
    state.activeCitation = { docId, pageId, pageNum, text, side, scrolled: false };

    if (v.docId !== docId) v.scrollTop = 0;
    v.docId = docId;
    v.pageId = pageId;
    v.pageNum = pageNum;

    if (typeof setActivePdf === 'function') setActivePdf(side, false);
    await renderPage(side);
    if (typeof renderDocList === 'function') renderDocList();
    if (typeof saveSettings === 'function') saveSettings();
}

// Chips saved by older versions can carry data-doc="undefined" (the server
// sends snake_case ids). When the ids on the chip are unusable, recover them
// from the answer's stored sources by matching the cited text.
function _recoverCitation(docId, pageId, text) {
    const docOk = docId && state.documents[docId];
    const pageOk = docOk && pageId && (state.documents[docId].pageIds || []).includes(pageId);
    if (docOk && pageOk) return { docId, pageId };
    const chats = [state.chats.find(c => c.id === state.currentChatId), ...state.chats].filter(Boolean);
    for (const chat of chats) {
        for (let i = chat.messages.length - 1; i >= 0; i--) {
            for (const chunk of (chat.messages[i].context || [])) {
                if (chunk && chunk.text === text) {
                    return { docId: chunk.doc_id || chunk.docId, pageId: chunk.page_id || chunk.pageId };
                }
            }
        }
    }
    return { docId: docOk ? docId : null, pageId: null };
}

window.handleCitationClick = function(el) {
    let text = '';
    try { text = decodeURIComponent(el.dataset.text || ''); } catch (e) { text = el.dataset.text || ''; }
    const r = _recoverCitation(el.dataset.doc, el.dataset.pageId, text);
    if (!r.docId) { updateAIStatus('Could not find the PDF for this source.'); return; }
    openCitation(r.docId, r.pageId, text);
};

window.jumpToCitation = function(index) {
    const chunk = state.currentContextChunks[index];
    if (!chunk) return;
    // Sources from the server use doc_id / page_id; old chunks docId / pageId.
    openCitation(chunk.doc_id || chunk.docId, chunk.page_id || chunk.pageId, chunk.text);
};
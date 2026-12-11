"""
Embedding + retrieval service (project-scoped).

All queries take a `project_id` parameter so embeddings from one project
never leak into another project's searches.

PDF parsing uses LiteParse (with OCR on) so scanned / image-only PDFs
also yield text. Per-page Markdown and line bounding boxes are stored in
the `page_text` table. The Markdown is then chunked at the *document* level
with LangChain (MarkdownHeaderTextSplitter + RecursiveCharacterTextSplitter)
so a chunk can span a page boundary, and every chunk keeps a global chunk
number plus the page_id(s) it covers; the heading path is prepended to the
chunk text.
"""
import math
import json
from typing import Optional

from .. import config
from .. import database as db
from . import ollama

# Indexing state shared across requests (keyed by project_id).
_indexing_states: dict[str, dict] = {}


def _get_state(project_id: str) -> dict:
    if project_id not in _indexing_states:
        _indexing_states[project_id] = {
            "is_indexing": False, "progress": 0, "total": 0,
            "current_doc": None, "last_error": None
        }
    return _indexing_states[project_id]


def _cosine_similarity(a: list[float], b: list[float]) -> float:
    if not a or not b:
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a == 0 or norm_b == 0:
        return 0.0
    return dot / (norm_a * norm_b)


# ---------------------------------------------------------------------------
# STEP 1 — PDF parsing with LiteParse (OCR on)
# ---------------------------------------------------------------------------
#
# LiteParse returns a ParseResult whose `.pages` are ParsedPage objects.
# Each ParsedPage exposes:
#   - page_num : int   (1-indexed)
#   - width, height    : float  (PDF points)
#   - text, markdown   : str    (markdown is the structured output)
#   - text_items : list[TextItem] where each TextItem has
#       text, x, y, width, height  in PDF points (72 DPI, top-left origin)
#
# We turn every TextItem into one "line" {text, x0, y0, x1, y1} and store the
# per-page Markdown + lines in `page_text`. Pages are mapped to the existing
# `page_ids_json` (0-indexed) so the stable page ids never change.
#
# A page that produced no text at all (neither native nor OCR) is recorded
# with status='no_text' instead of being silently skipped.

_LITEPARSE_AVAILABLE = True
try:
    from liteparse import LiteParse  # type: ignore
except ImportError:  # pragma: no cover — optional dep, surfaced at index time
    LiteParse = None  # type: ignore
    _LITEPARSE_AVAILABLE = False


def _make_parser(max_pages: Optional[int]) -> "LiteParse":
    """Build a LiteParse parser configured for Markdown + OCR."""
    kwargs = dict(
        ocr_enabled=True,
        output_format="markdown",
        # Don't abort the whole document if a single page fails to parse.
        continue_on_page_error=True,
        # If the OCR backend itself is unavailable, keep the native text we
        # already recovered instead of raising — a degraded doc is better
        # than a hard failure for indexing.
        ocr_failure_fatal=False,
        quiet=True,
    )
    if max_pages:
        kwargs["max_pages"] = max_pages
    return LiteParse(**kwargs)


def _line_from_text_item(item) -> dict:
    """Convert a LiteParse TextItem to a {text, x0, y0, x1, y1} line box.

    LiteParse uses top-left origin, 72 DPI PDF points — exactly the
    coordinate space the frontend expects for the OCR text layer.
    """
    text = item.text or ""
    x = float(item.x)
    y = float(item.y)
    w = float(item.width)
    h = float(item.height)
    return {
        "text": text,
        "x0": x,
        "y0": y,
        "x1": x + w,
        "y1": y + h,
    }


def _parse_pdf_with_liteparse(file_path: str, max_pages: Optional[int]):
    """Parse a PDF with LiteParse.

    Returns (pages, page_errors, failed) where:
      - pages is a list of dicts {page_index, markdown, lines, status}
            indexed from 0, in document order.
      - page_errors is the list of LiteParse PageError objects (for logging).
      - failed is True if the whole document failed to parse.
    """
    if not _LITEPARSE_AVAILABLE:
        raise RuntimeError(
            "LiteParse is not installed. Run `pip install liteparse` and "
            "restart the server."
        )

    parser = _make_parser(max_pages)
    result = parser.parse(file_path)

    pages_out = []
    for idx, page in enumerate(result.pages):
        markdown = (page.markdown or "").strip()
        lines = [_line_from_text_item(ti) for ti in (page.text_items or [])]
        has_text = bool(markdown) or any(l["text"].strip() for l in lines)
        pages_out.append({
            "page_index": idx,
            "markdown": markdown,
            "lines": lines,
            "status": "ok" if has_text else "no_text",
        })
    # LiteParse pages are 1-indexed; page_errors carries any per-page failure
    # that continue_on_page_error=True recovered. Map them to our status.
    for pe in getattr(result, "page_errors", []) or []:
        # PageError exposes page_num (1-indexed). Mark that slot as failed
        # but keep what we already have (lines may be empty).
        pnum = getattr(pe, "page_num", None)
        if pnum is None:
            continue
        slot = pnum - 1
        if 0 <= slot < len(pages_out):
            pages_out[slot]["status"] = "failed"
    return pages_out, list(getattr(result, "page_errors", []) or []), False


# ---------------------------------------------------------------------------
# STEP 2 — per-page Markdown chunking with LangChain
# ---------------------------------------------------------------------------
#
# For every page's Markdown:
#   1. MarkdownHeaderTextSplitter splits on #, ##, ### so each chunk knows
#      which headings it sits under (its `metadata` dict).
#   2. RecursiveCharacterTextSplitter (chunk_size=1000, overlap=100) breaks
#      very long sections into retrieval-sized pieces.
#
# Each chunk keeps the page_id of the page it came from (NOT a global
# start page like the old single-pass splitter), and the heading path is
# prepended to the chunk text, e.g. "Chapter 2 > Methods\n<chunk>".

_LANGCHAIN_AVAILABLE = True
try:
    from langchain_text_splitters import (  # type: ignore
        MarkdownHeaderTextSplitter,
        RecursiveCharacterTextSplitter,
    )
except ImportError:  # pragma: no cover
    MarkdownHeaderTextSplitter = None  # type: ignore
    RecursiveCharacterTextSplitter = None  # type: ignore
    _LANGCHAIN_AVAILABLE = False

_CHUNK_SIZE = 1000
_CHUNK_OVERLAP = 100

# The Markdown header splitter is config-independent (it only splits on
# # / ## / ### headings), so a single shared instance is fine.
_MD_SPLITTER = None

# The RecursiveCharacterTextSplitter depends on chunk_size / overlap, so we
# cache one instance per (chunk_size, chunk_overlap) config. The default
# (1000, 100) is used at index time when the caller doesn't pass an explicit
# value; the parsed-markdown viewer passes the frontend's current chat-setting
# chunk size so the boundaries it shows match what the user just configured.
_RC_SPLITTER_CACHE: dict[tuple[int, int], object] = {}


def _get_md_splitter():
    global _MD_SPLITTER
    if _MD_SPLITTER is None:
        _MD_SPLITTER = MarkdownHeaderTextSplitter(
            headers_to_split_on=[("#", "h1"), ("##", "h2"), ("###", "h3")]
        )
    return _MD_SPLITTER


def _get_rc_splitter(chunk_size: int = _CHUNK_SIZE,
                     chunk_overlap: int = _CHUNK_OVERLAP):
    """Return a (cached) RecursiveCharacterTextSplitter for the given config.

    langchain-text-splitters are stateless after construction, so reusing one
    instance per config is safe and avoids rebuilding it on every page.
    """
    # Clamp to sane bounds — the settings UI allows any int, so guard against
    # 0 / negative / absurdly large values that would crash or no-op the split.
    cs = max(50, int(chunk_size or _CHUNK_SIZE))
    co = max(0, int(chunk_overlap or 0))
    if co >= cs:
        co = max(0, cs // 4)  # overlap must be smaller than chunk size
    key = (cs, co)
    splitter = _RC_SPLITTER_CACHE.get(key)
    if splitter is None:
        splitter = RecursiveCharacterTextSplitter(chunk_size=cs, chunk_overlap=co)
        _RC_SPLITTER_CACHE[key] = splitter
    return splitter


def _get_splitters(chunk_size: int = _CHUNK_SIZE,
                   chunk_overlap: int = _CHUNK_OVERLAP):
    """Back-compat helper returning (md_splitter, rc_splitter)."""
    return _get_md_splitter(), _get_rc_splitter(chunk_size, chunk_overlap)


def _heading_path(metadata: dict) -> str:
    """Build 'H1 > H2 > H3' from a MarkdownHeaderTextSplitter metadata dict."""
    parts = []
    for level in ("h1", "h2", "h3"):
        val = metadata.get(level)
        if val:
            parts.append(val.strip())
    return " > ".join(parts)


def _chunk_document_markdown(pages: list[dict],
                              chunk_size: int = _CHUNK_SIZE,
                              chunk_overlap: int = _CHUNK_OVERLAP) -> list[dict]:
    """Chunk a whole document (across page boundaries) with the same LangChain
    splitters used at index time, assigning a GLOBAL 1-based chunk number per
    document (not per page) so a chunk that spans a page boundary keeps one
    number and is shown on each page it touches.

    `pages` is an ordered list of {page_id, page_num, markdown} for pages that
    have text. Pages with empty markdown should be filtered out by the caller
    (they don't contribute to the document string but are still page
    boundaries for the per-page portion mapping).

    Returns a list of global chunks, each:
      {
        "index": 1,                       # global, 1-based, across the doc
        "heading_path": "Chapter 1 > Methods",
        "text": "<full chunk text>",       # the whole chunk (for embedding)
        "start_page_id": "pg1",            # page where the chunk starts
        "page_ids": ["pg1", "pg2"],        # every page this chunk touches
        "portions": [                      # per-page slices, in page order
          {"page_id": "pg1", "page_num": 1,
           "text": "<portion on pg1>", "is_continuation": False},
          {"page_id": "pg2", "page_num": 2,
           "text": "<portion on pg2>", "is_continuation": True},
        ],
      }

    The "continue" convention: the first portion (the page where the chunk
    starts) is is_continuation=False; every later portion is True — the
    parsed-markdown viewer renders those as "chunk-{n} continue".
    """
    usable = [p for p in pages if (p.get("markdown") or "").strip()]
    if not usable:
        return []
    if not _LANGCHAIN_AVAILABLE:
        # Fallback: one chunk per page, no cross-page chunks.
        out = []
        for p in usable:
            out.append({
                "index": len(out) + 1,
                "heading_path": "",
                "text": p["markdown"],
                "start_page_id": p["page_id"],
                "page_ids": [p["page_id"]],
                "portions": [{
                    "page_id": p["page_id"], "page_num": p["page_num"],
                    "text": p["markdown"], "is_continuation": False,
                }],
            })
        return out

    md_splitter, rc_splitter = _get_splitters(chunk_size, chunk_overlap)

    # Concatenate every page's Markdown into one document string, recording
    # each page's [start, end) char range. A "\n\n" separator is inserted
    # BETWEEN pages but sits OUTSIDE any page's range, so page membership is a
    # clean char-range overlap test. The Markdown header splitter ignores
    # these separators; the RecursiveCharacter splitter splits on "\n\n", so a
    # chunk only spans a page boundary when a single heading's body itself
    # continues across the boundary (exactly the case we want to surface).
    full = ""
    page_ranges = []  # (start, end, page_id, page_num)
    for p in usable:
        md = p["markdown"]
        start = len(full)
        full += md
        page_ranges.append((start, len(full), p["page_id"], p["page_num"]))
        full += "\n\n"

    try:
        md_chunks = md_splitter.split_text(full)
    except Exception as e:
        print(f"[chunk-doc] MarkdownHeaderTextSplitter failed, per-page fallback: {e}")
        out = []
        for p in usable:
            out.append({
                "index": len(out) + 1, "heading_path": "", "text": p["markdown"],
                "start_page_id": p["page_id"], "page_ids": [p["page_id"]],
                "portions": [{"page_id": p["page_id"], "page_num": p["page_num"],
                              "text": p["markdown"], "is_continuation": False}],
            })
        return out

    global_chunks = []
    body_cursor = 0  # search cursor in `full` for locating section bodies
    for mc in md_chunks:
        path = _heading_path(mc.metadata)
        body = mc.page_content
        if not body.strip():
            continue
        # Locate this section's body in `full`. Sections appear in document
        # order and don't overlap, so a sequential search (each starting where
        # the previous ended) is reliable even if a heading's body text is
        # duplicated elsewhere in the document.
        pos = full.find(body, body_cursor)
        if pos < 0:
            pos = full.find(body)
        if pos < 0:
            pos = body_cursor  # best-effort fallback
        body_start = pos
        body_end = min(pos + len(body), len(full))
        body_cursor = body_end

        try:
            pieces = rc_splitter.split_text(body)
        except Exception:
            pieces = [body]

        # Locate each piece within the body (pieces are substrings of body,
        # in order, but overlap by `chunk_overlap` chars so allow the search
        # to look a little behind the previous piece's end).
        b_cursor = 0
        for piece in pieces:
            if not piece.strip():
                continue
            search_from = max(0, b_cursor - chunk_overlap - 5)
            ppos = body.find(piece, search_from)
            if ppos < 0:
                ppos = body.find(piece)
            if ppos < 0:
                ppos = b_cursor
            piece_start = body_start + max(0, ppos)
            piece_end = body_start + min(len(body), ppos + len(piece))
            b_cursor = ppos + len(piece)

            # Which pages does this piece touch? (char-range overlap)
            touched = [(s, e, pid, pnum) for (s, e, pid, pnum) in page_ranges
                       if piece_start < e and piece_end > s]
            if not touched:
                # Fallback: assign to the page containing piece_start.
                for (s, e, pid, pnum) in page_ranges:
                    if s <= piece_start < e:
                        touched = [(s, e, pid, pnum)]
                        break
            if not touched:
                touched = [page_ranges[-1]]

            # Slice the piece into per-page portions (drop the inter-page
            # "\n\n" separator that may sit inside a cross-page piece).
            portions = []
            for (s, e, pid, pnum) in touched:
                p0 = max(piece_start, s)
                p1 = min(piece_end, e)
                portion_text = full[p0:p1].strip("\n").strip()
                if not portion_text:
                    continue
                portions.append({
                    "page_id": pid, "page_num": pnum, "text": portion_text,
                })
            if not portions:
                continue

            gi = len(global_chunks) + 1
            for i, por in enumerate(portions):
                por["is_continuation"] = i > 0
            global_chunks.append({
                "index": gi,
                "heading_path": path,
                "text": piece,
                "start_page_id": portions[0]["page_id"],
                "page_ids": [p["page_id"] for p in portions],
                "portions": portions,
            })
    return global_chunks


def get_doc_parsed_markdown(project_id: str, doc_id: str,
                              chunk_size: int = _CHUNK_SIZE,
                              chunk_overlap: int = _CHUNK_OVERLAP) -> dict:
    """Return the parsed Markdown + per-chunk breakdown for a document.

    Reads the per-page Markdown stored in `page_text` (produced by LiteParse)
    and chunks the WHOLE document at once with the same LangChain splitters
    used at index time, so chunk boundaries are identical to the embedded
    ones and a chunk can span a page boundary. Chunks carry a GLOBAL number
    (1..N across the document, not restarting per page); the per-page `chunks`
    list on each page holds the portion of each global chunk that falls on
    that page, with `is_continuation=True` for pages where a chunk continues
    from a previous page.

    chunk_size / chunk_overlap override the splitter config so the viewer can
    preview the boundaries the user's *current* chat settings would produce
    (without having to re-index first).

    Returns:
        {
          "doc_id": ...,
          "name": ...,
          "indexed": bool,
          "chunk_size": int, "chunk_overlap": int,
          "total_chunks": int,               # global chunk count for the doc
          "pages": [
            {
              "page_id": ..., "page_num": 1-based,
              "status": "ok" | "no_text" | "failed" | "not_parsed",
              "markdown": "<raw page markdown>",
              "chunks": [                      # global chunks touching this page
                {"index": 5, "heading_path": "...",
                 "text": "<portion on this page>",
                 "is_continuation": false|true},
                ...
              ],
            }, ...
          ]
        }

    Pages with no stored row are included with status='not_parsed' and an
    empty markdown, so the caller can tell "not indexed yet" apart from
    "indexed but empty".
    """
    doc = db.query_one(
        "SELECT id, name, page_ids_json FROM documents "
        "WHERE id = ? AND project_id = ?",
        (doc_id, project_id)
    )
    if not doc:
        return {"doc_id": doc_id, "name": None, "indexed": False, "pages": [],
                "total_chunks": 0}

    page_ids = []
    if doc["page_ids_json"]:
        try:
            page_ids = json.loads(doc["page_ids_json"])
        except json.JSONDecodeError:
            page_ids = []

    rows = db.query_all(
        "SELECT page_id, markdown, status FROM page_text "
        "WHERE doc_id = ? AND project_id = ?",
        (doc_id, project_id)
    )
    by_page_id = {r["page_id"]: r for r in rows}

    # Build the ordered list of pages that actually have text, to feed the
    # document-level chunker. Keep page_num from the page_ids order.
    text_pages = []
    for idx, page_id in enumerate(page_ids):
        row = by_page_id.get(page_id)
        if row and (row["status"] or "ok") == "ok" and (row["markdown"] or "").strip():
            text_pages.append({
                "page_id": page_id,
                "page_num": idx + 1,
                "markdown": row["markdown"] or "",
            })

    global_chunks = _chunk_document_markdown(text_pages, chunk_size, chunk_overlap)

    # Bucket each global chunk's per-page portions into the page it belongs to.
    # portions_by_page[page_id] = list of {index, heading_path, text, is_continuation}
    portions_by_page: dict[str, list[dict]] = {}
    for gc in global_chunks:
        for por in gc["portions"]:
            portions_by_page.setdefault(por["page_id"], []).append({
                "index": gc["index"],
                "heading_path": gc["heading_path"],
                "text": por["text"],
                "is_continuation": por["is_continuation"],
            })

    pages_out = []
    for idx, page_id in enumerate(page_ids):
        row = by_page_id.get(page_id)
        if not row:
            pages_out.append({
                "page_id": page_id,
                "page_num": idx + 1,
                "status": "not_parsed",
                "markdown": "",
                "chunks": [],
            })
            continue
        pages_out.append({
            "page_id": page_id,
            "page_num": idx + 1,
            "status": row["status"] or "ok",
            "markdown": row["markdown"] or "",
            "chunks": portions_by_page.get(page_id, []),
        })

    return {
        "doc_id": doc_id,
        "name": doc["name"],
        "indexed": bool(rows),
        "chunk_size": chunk_size,
        "chunk_overlap": chunk_overlap,
        "total_chunks": len(global_chunks),
        "pages": pages_out,
    }


def index_documents(project_id: str, force: bool = False,
                      chunk_size: int = _CHUNK_SIZE,
                      chunk_overlap: int = _CHUNK_OVERLAP) -> dict:
    """Index all un-indexed documents in the given project.

    chunk_size / chunk_overlap configure the RecursiveCharacterTextSplitter so
    the actual embeddings honor the user's chat settings. Defaults (1000, 100)
    are used when the caller doesn't pass a value.
    """
    state = _get_state(project_id)
    if state["is_indexing"]:
        return {"status": "already_indexing", "progress": state["progress"], "total": state["total"]}

    docs = db.query_all(
        "SELECT id, name, file_path, page_ids_json FROM documents WHERE project_id = ?",
        (project_id,)
    )
    if not force:
        embedded_doc_ids = {
            row["doc_id"] for row in db.query_all(
                "SELECT DISTINCT doc_id FROM embeddings WHERE project_id = ?", (project_id,)
            )
        }
        docs = [d for d in docs if d["id"] not in embedded_doc_ids]

    state["is_indexing"] = True
    state["progress"] = 0
    state["total"] = len(docs)
    state["last_error"] = None

    try:
        for doc in docs:
            state["current_doc"] = doc["name"]
            try:
                page_ids = []
                if doc["page_ids_json"]:
                    page_ids = json.loads(doc["page_ids_json"])

                # STEP 1 — parse with LiteParse (OCR on).
                try:
                    parsed_pages, page_errors, failed = _parse_pdf_with_liteparse(
                        doc["file_path"], config.AI_MAX_PAGES_PER_DOC
                    )
                except Exception as e:
                    print(f"[index] LiteParse failed for {doc['name']}: {e}")
                    state["last_error"] = str(e)
                    state["progress"] += 1
                    continue

                if page_errors:
                    print(f"[index] {doc['name']} had {len(page_errors)} page error(s)")

                # Re-index path: clear the old embeddings AND page_text rows
                # for this doc so the re-parse fully replaces them.
                if force:
                    db.execute(
                        "DELETE FROM embeddings WHERE doc_id = ? AND project_id = ?",
                        (doc["id"], project_id)
                    )
                    db.execute(
                        "DELETE FROM page_text WHERE doc_id = ? AND project_id = ?",
                        (doc["id"], project_id)
                    )

                # Store per-page Markdown + lines, mapped to the stable
                # page_ids. Persisting happens per page; chunking happens at
                # the document level so a chunk can span a page boundary.
                page_md_by_id = {}   # page_id -> {markdown, status}
                for p in parsed_pages:
                    idx = p["page_index"]
                    page_id = page_ids[idx] if idx < len(page_ids) else f"page_{idx+1}"
                    markdown = p["markdown"]
                    lines = p["lines"]
                    status = p["status"]

                    page_md_by_id[page_id] = {"markdown": markdown, "status": status}

                    # Persist the page text (INSERT OR REPLACE so re-index
                    # overwrites cleanly even if the DELETE above raced).
                    db.execute(
                        "INSERT OR REPLACE INTO page_text "
                        "(doc_id, page_id, project_id, markdown, lines_json, status) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        (doc["id"], page_id, project_id, markdown,
                         json.dumps(lines), status)
                    )

                # Chunk the whole document at once (chunks may cross page
                # boundaries). Each global chunk is embedded once, tagged with
                # the page where it STARTS as its page_id, and its global
                # number baked into the id.
                text_pages = []
                for pid in page_ids:
                    pm = page_md_by_id.get(pid)
                    if pm and pm["status"] == "ok" and (pm["markdown"] or "").strip():
                        text_pages.append({
                            "page_id": pid,
                            "page_num": page_ids.index(pid) + 1,
                            "markdown": pm["markdown"],
                        })
                global_chunks = _chunk_document_markdown(
                    text_pages, chunk_size, chunk_overlap
                )

                any_chunk_indexed = False
                for gc in global_chunks:
                    try:
                        vector = ollama.get_embedding(gc["text"])
                        if vector:
                            emb_id = f"chunk_{doc['id']}_{gc['index']}"
                            db.execute(
                                "INSERT OR REPLACE INTO embeddings "
                                "(id, project_id, doc_id, page_id, text, vector_json) "
                                "VALUES (?, ?, ?, ?, ?, ?)",
                                (emb_id, project_id, doc["id"],
                                 gc["start_page_id"], gc["text"],
                                 json.dumps(vector)),
                            )
                            any_chunk_indexed = True
                    except Exception as e:
                        print(f"Embedding error for chunk {gc['index']} of "
                              f"{doc['name']}: {e}")

                if not any_chunk_indexed and parsed_pages:
                    # All pages were no_text/failed — record it so callers can
                    # surface it (the doc is not silently skipped).
                    print(f"[index] {doc['name']}: no indexable text "
                          f"(all pages no_text/failed)")
            except Exception as e:
                print(f"Indexing failed for {doc['name']}: {e}")
                state["last_error"] = str(e)
            state["progress"] += 1

    finally:
        state["is_indexing"] = False
        state["current_doc"] = None

    total_emb = db.query_one(
        "SELECT COUNT(*) as c FROM embeddings WHERE project_id = ?", (project_id,)
    )["c"]
    return {"status": "done", "indexed_docs": state["progress"], "total_embeddings": total_emb}


def search(project_id: str, question: str, top_k: int = 8, min_score: float = 0.65,
           context_budget: int = 4000, doc_ids: list | None = None) -> list[dict]:
    """Semantic search: embed the question, score all chunks in this project, return top hits.

    If `doc_ids` is given, ONLY chunks of those documents are considered
    (used by the chat's "@" file/folder scope)."""
    try:
        q_vec = ollama.get_embedding(question)
    except Exception as e:
        return [{"error": f"Embedding failed: {e}"}]

    if not q_vec:
        return [{"error": "Empty embedding returned"}]

    if doc_ids is not None:
        doc_ids = list(dict.fromkeys(doc_ids))
        if not doc_ids:
            return []
        rows = []
        for i in range(0, len(doc_ids), 500):          # stay under SQLite's variable limit
            part = doc_ids[i:i + 500]
            marks = ",".join("?" * len(part))
            rows += db.query_all(
                "SELECT id, doc_id, page_id, text, vector_json FROM embeddings "
                f"WHERE project_id = ? AND doc_id IN ({marks})",
                (project_id, *part)
            )
    else:
        rows = db.query_all(
            "SELECT id, doc_id, page_id, text, vector_json FROM embeddings WHERE project_id = ?",
            (project_id,)
        )
    scored = []
    for row in rows:
        try:
            vec = json.loads(row["vector_json"])
        except Exception:
            continue
        score = _cosine_similarity(q_vec, vec)
        if score >= min_score or (not scored and score > 0):
            scored.append({
                "id": row["id"],
                "doc_id": row["doc_id"],
                "page_id": row["page_id"],
                "text": row["text"],
                "score": score,
            })

    scored.sort(key=lambda x: -x["score"])

    out = []
    total_chars = 0
    for chunk in scored:
        if total_chars + len(chunk["text"]) > context_budget:
            break
        if len(out) >= top_k:
            break
        out.append(chunk)
        total_chars += len(chunk["text"])

    return out


def get_indexing_status(project_id: str) -> dict:
    state = _get_state(project_id)
    return {
        "is_indexing": state["is_indexing"],
        "progress": state["progress"],
        "total": state["total"],
        "current_doc": state["current_doc"],
        "last_error": state["last_error"],
    }

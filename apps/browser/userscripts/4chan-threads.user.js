// ==UserScript==
// @name         4chan threads
// @description  A thread as phil reads: its look, the thread first (nothing above it), posts in Markdown, addresses clickable
// @match        https://boards.4chan.org/*/thread/*
// @run-at       document-start
// @require      phil:style
// @require      phil:markdown
// ==/UserScript==

// phil's look (phil:style: its colours, light or dark as the desktop is) over 4chan's: the page
// the thread's alone (above it nothing: the boards, the banner, the form, notices, ads; to
// reply, a post's number: the quick reply), each post a card, its text Markdown (line breaks
// kept), its addresses links. 4chan's own in a post (greentext, >>links, spoilers, code) kept as
// they are, its hover and inline quotes with them; posts come as the thread updates, formatted.

GM_addStyle(`
/* Above the thread: gone. */
#boardNavDesktop, #boardNavMobile, .boardBanner, hr.abovePostForm, #togglePostFormLink, #mpostform, form[name="post"],
.postForm, #blotter, #toggleBlotter, hr.aboveMidAd, .middlead, .adl, .adg-rects, [id^="danbo-s"], .danbo-slot, #globalMessage,
.navLinks:not(.navLinksBot), .navLinks.desktop:first-of-type, hr.desktop:first-of-type, .topad, .center:has(> .danbo-slot),
.sideArrows, .postInfoM, .mobile, #absbot, body > hr, #delform > hr, .board ~ hr { display: none !important; }

html, html body { background: var(--bg) !important; color: var(--text) !important; font: 15px/1.6 system-ui, sans-serif !important; }
body { margin: 0 !important; padding: 20px 20px 60px !important; }
.board { max-width: 960px; margin: 0 auto; }
a, a:visited, .postMessage a, .postMessage a.quotelink, .backlink a, .postInfo a, a.quotelink:visited { color: var(--accent) !important; }
.deadlink { color: var(--text-dim) !important; text-decoration: line-through; }
a:hover { color: var(--text) !important; }

/* Each post a card: the opening one first, the replies under it. */
.thread > .postContainer { display: block; margin: 0 0 12px; }
.post.op, .post.reply {
  display: flow-root; box-sizing: border-box; width: 100%; margin: 0 !important; padding: 12px 16px !important;
  background: var(--bg-raised) !important; border: 1px solid var(--border) !important; border-radius: 12px;
}
.post.op { padding: 16px 18px !important; }
.post.reply.highlight, .post.reply:target { border-color: var(--accent) !important; background: var(--accent-bg) !important; }
.postInfo { color: var(--text-dim); font-size: 12.5px; margin-bottom: 6px; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; }
.postInfo input[type=checkbox] { display: none; }
.post.op .postInfo .subject { display: block; flex-basis: 100%; order: -1; font-size: 22px; font-weight: 650; color: var(--text) !important; margin-bottom: 4px; }
.postInfo .subject { color: var(--text) !important; font-weight: 600; }
.nameBlock .name { color: var(--text) !important; font-weight: 600; }
.dateTime, .postNum, .postNum a { color: var(--text-dim) !important; }
.backlink a, .quotelink { font-size: 12.5px; }
.file { margin: 2px 0 8px; }
.fileText { font-size: 12px; color: var(--text-dim); }
.fileThumb { float: left; margin: 4px 16px 8px 0; }
.fileThumb img { border-radius: 8px; }
.post.op .fileThumb img { max-width: 100%; height: auto !important; }

/* Its text: phil's Markdown's (markdown.css), 4chan's greentext as it was. */
blockquote.postMessage.markdown { margin: 0 !important; font-size: 15px; line-height: 1.6; overflow-wrap: anywhere; }
blockquote.postMessage.markdown > :last-child { margin-bottom: 0; }
.postMessage .quote { color: var(--good) !important; }
.postMessage s { background: var(--text-dim); color: transparent; text-decoration: none; border-radius: 3px; }
.postMessage s:hover { color: var(--bg); }
.postMessage pre.prettyprint { background: var(--bg-side) !important; border: 1px solid var(--border) !important; border-radius: 6px; padding: 10px 12px; }
#quote-preview, .inlined .post { background: var(--bg-raised) !important; border: 1px solid var(--border) !important; border-radius: 10px; }
.navLinksBot { margin: 16px auto; max-width: 960px; }
#quickReply { background: var(--bg-raised) !important; border: 1px solid var(--border) !important; border-radius: 10px; color: var(--text); }
`);

// A post's text as Markdown: its lines (4chan's <br>s) kept as they are; 4chan's own (greentext,
// >>links, spoilers, code, any element) put aside as a mark, put back once it's rendered.
const MARK = (i) => `${i}`;
function format(bq) {
  if (bq.dataset.philMd) return;
  bq.dataset.philMd = "1";
  const kept = [];
  let md = "", line = "";
  const flush = (hard) => ((md += line + (hard ? "  \n" : "\n")), (line = ""));
  for (const n of [...bq.childNodes]) {
    if (n.nodeType === Node.TEXT_NODE) line += n.data.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    else if (n.nodeName === "BR") flush(true);
    else if (n.nodeName === "WBR") continue; // (4chan's breaks in long words: an address whole again)
    else if (n.nodeType === Node.ELEMENT_NODE) {
      kept.push(n);
      const block = /^(PRE|DIV|TABLE)$/.test(n.nodeName);
      if (block) (flush(false), (md += `\n${MARK(kept.length - 1)}\n\n`));
      else line += MARK(kept.length - 1);
    }
  }
  flush(false);
  // (Lines of a paragraph kept as lines: hard breaks, but before a blank line.)
  md = md.replace(/ {2}\n(?=\s*\n)/g, "\n");
  const box = document.createElement("div");
  box.innerHTML = phil.markdown.render(md).html;
  // (4chan's own back where their marks are.)
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  const texts = [];
  while (walker.nextNode()) if (walker.currentNode.data.includes("")) texts.push(walker.currentNode);
  for (const t of texts) {
    const parts = t.data.split(/(\d+)/);
    const frag = document.createDocumentFragment();
    parts.forEach((p, i) => frag.append(i % 2 ? kept[Number(p)] ?? "" : p));
    t.replaceWith(frag);
  }
  // (A paragraph only a block of 4chan's, code: the block alone.)
  for (const p of box.querySelectorAll("p")) if (p.childNodes.length === 1 && /^(PRE|DIV|TABLE)$/.test(p.firstChild.nodeName)) p.replaceWith(p.firstChild);
  for (const a of box.querySelectorAll("a[href^='http']")) {
    if (a.classList.contains("quotelink")) continue;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  }
  bq.replaceChildren(...box.childNodes);
  bq.classList.add("markdown");
}

const formatAll = (root) => root.querySelectorAll?.("blockquote.postMessage:not([data-phil-md])").forEach(format);

document.addEventListener("DOMContentLoaded", () => {
  formatAll(document);
  // (Posts that come: the thread updating, a quote shown inline or on hover.)
  new MutationObserver((changes) => {
    for (const c of changes) for (const n of c.addedNodes) {
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      if (n.matches?.("blockquote.postMessage")) format(n);
      else formatAll(n);
    }
  }).observe(document.body, { childList: true, subtree: true });
});

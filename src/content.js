/**
 * content.js — PageLens Content Script
 *
 * Responsibilities:
 * - Extract clean, readable text from the current page
 * - Apply and remove highlight marks on key phrases
 * - Respond to messages from the popup
 *
 * Security:
 * - Never handles or sees any API key
 * - All user-visible text injected via textContent (never innerHTML)
 * - Highlight elements are created programmatically, not via string injection
 * - Validates every incoming message before acting
 */

'use strict';

// ─── Constants ───────────────────────────────────────────────────────────────

const HIGHLIGHT_CLASS = 'pagelens-hl';
const STYLE_EL_ID = 'pagelens-styles';

// ─── Message Listener ────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return;

  switch (message.type) {
    case 'EXTRACT_CONTENT':
      try {
        sendResponse(extractContent());
      } catch (err) {
        sendResponse({ error: String(err.message) });
      }
      break;

    case 'HIGHLIGHT_CONTENT': {
      const phrases = Array.isArray(message.phrases)
        ? message.phrases.filter(p => typeof p === 'string' && p.trim().length >= 4)
        : [];
      try {
        applyHighlights(phrases);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ error: String(err.message) });
      }
      break;
    }

    case 'REMOVE_HIGHLIGHTS':
      removeHighlights();
      sendResponse({ ok: true });
      break;

    default:
      sendResponse({ error: 'Unknown message type.' });
  }

  return true; // keep channel open for async use if needed
});

// ─── Content Extraction ──────────────────────────────────────────────────────

function extractContent() {
  const title = document.title || '';
  const content = getReadableText();
  const wordCount = content.trim().split(/\s+/).filter(Boolean).length;
  return { title, content, wordCount };
}

function getReadableText() {
  // Tier 1: Semantic/known article container selectors
  const semanticSelectors = [
    'article',
    '[role="main"]',
    'main',
    '[itemprop="articleBody"]',
    '.article-body',
    '.article-content',
    '.article__body',
    '.post-content',
    '.post-body',
    '.entry-content',
    '.content-body',
    '.story-body',
    '.story-content',
    '.page-content',
    '#article-body',
    '#main-content',
    '#content',
    // Platform-specific
    '.markdown-body',          // GitHub
    '.notion-page-content',    // Notion
    '[data-testid="article"]', // Various
    '.caas-body',              // Yahoo News
    '.RichTextStoryBody',      // USA Today
  ];

  for (const sel of semanticSelectors) {
    const el = document.querySelector(sel);
    if (el) {
      const text = cleanText(el);
      if (text.length > 400) return text;
    }
  }

  // Tier 2: Text-density heuristic over all block-level candidates
  const heuristic = findDenseContentBlock();
  if (heuristic && heuristic.length > 400) return heuristic;

  // Tier 3: Full body fallback (scrubbed of noise elements)
  return cleanText(document.body);
}

/**
 * Score block-level elements by text density and paragraph count.
 * Penalise by link density to avoid nav/footer blocks.
 */
function findDenseContentBlock() {
  const candidates = Array.from(
    document.querySelectorAll('div, section, article, td')
  );

  let bestText = '';
  let bestScore = 0;

  for (const el of candidates) {
    if (isNoiseElement(el)) continue;

    const paragraphs = Array.from(el.querySelectorAll('p'))
      .map(p => p.textContent.trim())
      .filter(t => t.length > 40);

    if (paragraphs.length < 2) continue;

    const paragraphCharCount = paragraphs.join(' ').length;
    const linkDensity = computeLinkDensity(el);

    // Penalise link-heavy blocks (nav menus, footers)
    const score = paragraphCharCount * (1 - Math.min(linkDensity, 1));

    if (score > bestScore && paragraphCharCount > 300) {
      bestScore = score;
      bestText = cleanText(el);
    }
  }

  return bestText || null;
}

function computeLinkDensity(el) {
  const totalLen = el.textContent.length;
  if (totalLen === 0) return 0;
  const linkLen = Array.from(el.querySelectorAll('a'))
    .reduce((sum, a) => sum + a.textContent.length, 0);
  return linkLen / totalLen;
}

function isNoiseElement(el) {
  const tag = el.tagName.toLowerCase();
  const noiseTagSet = new Set(['nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript', 'form', 'dialog']);
  if (noiseTagSet.has(tag)) return true;

  const noisePattern = /\b(nav|navigation|menu|sidebar|side-bar|footer|header|advertisement|ad[-_]|promo|cookie|banner|popup|modal|overlay|share|social|related|comment|widget|subscribe|newsletter|breadcrumb)\b/i;
  return noisePattern.test(`${el.className} ${el.id}`);
}

/**
 * Clone and scrub an element, then return clean normalised text.
 */
function cleanText(el) {
  const clone = el.cloneNode(true);

  // Remove noise sub-elements from the clone
  const noiseSelectors = [
    'script', 'style', 'noscript', 'nav', 'footer', 'header', 'aside',
    'form', 'button', 'figure > figcaption', '[aria-hidden="true"]',
    '[role="complementary"]', '[role="banner"]', '[role="navigation"]',
    '.advertisement', '.ad', '.ads', '.cookie-notice', '.cookie-banner',
    '.newsletter-signup', '.related-articles', '.social-share',
    '[data-ad]', '[data-advertisement]'
  ];

  noiseSelectors.forEach(sel => {
    try {
      clone.querySelectorAll(sel).forEach(n => n.remove());
    } catch { /* ignore invalid selectors */ }
  });

  return clone.textContent
    .replace(/[ \t]+/g, ' ')       // collapse horizontal whitespace
    .replace(/\n{3,}/g, '\n\n')    // cap consecutive newlines
    .trim();
}

// ─── Highlight System ─────────────────────────────────────────────────────────

function injectHighlightStyles() {
  if (document.getElementById(STYLE_EL_ID)) return;

  const style = document.createElement('style');
  style.id = STYLE_EL_ID;
  // Only static class names — no user/AI content interpolated here
  style.textContent = [
    `.${HIGHLIGHT_CLASS} {`,
    '  background: #fef08a;',
    '  border-radius: 2px;',
    '  padding: 1px 1px;',
    '  box-shadow: 0 0 0 1.5px #eab308;',
    '  transition: background 0.25s ease;',
    '}',
    '@media (prefers-color-scheme: dark) {',
    `  .${HIGHLIGHT_CLASS} {`,
    '    background: #713f12;',
    '    box-shadow: 0 0 0 1.5px #92400e;',
    '    color: #fef3c7;',
    '  }',
    '}'
  ].join('\n');

  document.head.appendChild(style);
}

function applyHighlights(phrases) {
  injectHighlightStyles();
  removeHighlights();

  if (phrases.length === 0) return;

  const root = document.querySelector('article, [role="main"], main') || document.body;

  phrases.forEach(phrase => {
    // Escape regex special chars in phrase before matching
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      const regex = new RegExp(escaped, 'gi');
      highlightTextNodes(root, regex);
    } catch {
      // Invalid regex — skip this phrase
    }
  });
}

function highlightTextNodes(root, regex) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.classList.contains(HIGHLIGHT_CLASS)) return NodeFilter.FILTER_REJECT;

      const skipTags = new Set(['script', 'style', 'noscript', 'textarea', 'input', 'code', 'pre']);
      if (skipTags.has(parent.tagName.toLowerCase())) return NodeFilter.FILTER_REJECT;

      return NodeFilter.FILTER_ACCEPT;
    }
  });

  // Collect first — avoid mutating tree during traversal
  const textNodes = [];
  let node;
  while ((node = walker.nextNode())) textNodes.push(node);

  for (const textNode of textNodes) {
    const text = textNode.textContent;
    regex.lastIndex = 0;
    if (!regex.test(text)) continue;
    regex.lastIndex = 0;

    const fragment = document.createDocumentFragment();
    let lastIndex = 0;
    let match;

    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }

      // Safe: use textContent, never innerHTML
      const mark = document.createElement('mark');
      mark.className = HIGHLIGHT_CLASS;
      mark.textContent = match[0];
      fragment.appendChild(mark);

      lastIndex = regex.lastIndex;

      // Guard against zero-width matches causing infinite loops
      if (match[0].length === 0) {
        regex.lastIndex++;
      }
    }

    if (lastIndex < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
    }

    if (fragment.childNodes.length > 1 || fragment.firstChild?.nodeType === 1) {
      textNode.parentNode?.replaceChild(fragment, textNode);
    }
  }
}

function removeHighlights() {
  document.querySelectorAll(`.${HIGHLIGHT_CLASS}`).forEach(el => {
    const parent = el.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(el.textContent), el);
    parent.normalize();
  });
}

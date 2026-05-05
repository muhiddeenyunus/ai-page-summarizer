# PageLens — AI Page Summarizer

A Chrome Extension (Manifest V3) that extracts readable content from any webpage and generates a structured AI summary — bullet points, key insights, reading time, word count, and optional in-page highlights.

---

## Features

| Feature | Details |
|---------|---------|
| **Bullet-point summary** | 3, 6, or 1-paragraph executive style (user choice) |
| **Key Insights** | 3 labelled insight cards (Main Topic, Key Takeaway, Why It Matters) |
| **Reading time & word count** | Calculated from extracted content |
| **Per-URL cache** | Summaries cached in `chrome.storage.local` to avoid duplicate API calls |
| **In-page highlights** | Toggle to highlight key phrases directly on the page |
| **Copy to clipboard** | One-click plain-text export |
| **Dark / Light mode** | Persisted preference |
| **Multiple AI providers** | Anthropic Claude, OpenAI GPT-4o mini, Google Gemini 2.0 Flash |
| **Three summary styles** | Detailed (6 bullets), Brief (3 bullets), Executive (paragraph) |
| **Graceful errors** | Friendly error state with retry, loading phases with descriptive labels |
| **Keyboard accessible** | Focus states, Escape to close settings, Enter to save key |
| **Onboarding flow** | First-run state guides user to configure an API key |

---

## Installation (Local — not Chrome Web Store)

**Prerequisites:** Google Chrome or any Chromium-based browser.

### Step-by-step

1. **Download the extension folder**

   Clone or download this repository:
   ```bash
   git clone https://github.com/your-username/ai-page-summarizer.git
   ```
   (Or download and unzip the ZIP from the Releases page.)

2. **Open Chrome Extensions**

   Navigate to: `chrome://extensions/`

3. **Enable Developer Mode**

   Toggle **Developer mode** in the top-right corner of the Extensions page.

4. **Load unpacked**

   Click **Load unpacked** and select the `ai-page-summarizer` folder — the one that contains `manifest.json` at its root.

5. **Pin the extension**

   Click the puzzle-piece icon in Chrome's toolbar → click the pin icon next to **PageLens**.

6. **Add your API key**

   - Click the PageLens icon in the toolbar
   - Click **Add API Key →** (first run) or the ⚙ icon
   - Choose your AI provider and paste your API key
   - Click **Save Settings**

7. **Summarise a page**

   Navigate to any article or webpage, click the PageLens icon, then click **Summarize Page**.

### Getting an API key

| Provider | Where to get a key | Cost |
|----------|-------------------|------|
| Anthropic (recommended) | [console.anthropic.com](https://console.anthropic.com) | Pay-per-use |
| OpenAI | [platform.openai.com](https://platform.openai.com) | Pay-per-use |
| Google Gemini | [aistudio.google.com](https://aistudio.google.com) | Free tier available |

---

## Project Structure

```
ai-page-summarizer/
├── manifest.json          # Extension manifest (Manifest V3)
├── popup.html             # Popup UI markup
├── popup.css              # Styles — CSS custom properties, dark/light themes
├── popup.js               # Popup controller (UI, state, messaging)
├── .gitignore
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── src/
    ├── background.js      # Service worker — AI API calls, storage, retry logic
    └── content.js         # Content script — text extraction, highlight injection
```

---

## Architecture

### Component responsibilities

| Component | Role |
|-----------|------|
| `popup.js` | UI controller: renders tab info, manages settings, drives the summarise flow, renders output |
| `src/background.js` | Service worker: reads API key from storage, calls AI APIs, parses/sanitises JSON responses |
| `src/content.js` | Content script: extracts readable text from the DOM, applies/removes highlight marks |

### Message flow

```
User clicks "Summarize Page"
        │
        ▼
   popup.js
        │── chrome.tabs.sendMessage(EXTRACT_CONTENT) ──► content.js
        │                                               extracts text, returns
        │                                               { content, title, wordCount }
        │◄──────────────────────────────────────────────
        │
        │   (cache check — serves from chrome.storage if hit)
        │
        │── chrome.runtime.sendMessage(SUMMARIZE) ──► background.js
        │   payload: { content, title, url, wordCount }   reads apiKey from storage
        │   ← NO API KEY IN MESSAGE →                     calls AI API
        │                                                 parses + sanitises JSON
        │◄───────────────────────────────────────────────
        │
        ▼
   popup.js renders summary via DOM APIs (textContent, createElement)
```

### Why the API key never travels in messages

The popup sends only page content to the background. The background reads the API key directly from `chrome.storage.local`. This means:
- The key is never in a message payload that could be intercepted
- Content scripts never have access to the key at any point
- The threat surface for key exposure is limited to `chrome.storage` itself, which is sandboxed to the extension

---

## AI Integration

### Provider routing (`src/background.js`)

The background worker selects the AI provider based on the stored `provider` setting:

| Provider | Model | Endpoint |
|----------|-------|---------|
| Anthropic | `claude-3-5-haiku-20241022` | `api.anthropic.com/v1/messages` |
| OpenAI | `gpt-4o-mini` | `api.openai.com/v1/chat/completions` |
| Gemini | `gemini-2.0-flash` | `generativelanguage.googleapis.com/v1beta/...` |

### Prompt design

The prompt instructs the AI to return **only valid JSON** with two fields:

```json
{
  "summary": ["bullet 1", "bullet 2", "…"],
  "insights": [
    { "label": "Main Topic", "text": "…" },
    { "label": "Key Takeaway", "text": "…" },
    { "label": "Why It Matters", "text": "…" }
  ]
}
```

The parser strips markdown fences defensively, then validates structure and sanitises all string values before they reach the UI.

### Content extraction tiers (`src/content.js`)

1. **Semantic selectors** — `article`, `[role="main"]`, `main`, platform-specific classes
2. **Text-density heuristic** — scores `div`/`section` elements by paragraph character count × (1 − link density)
3. **Cleaned body fallback** — removes nav, footer, scripts, ads, then returns `textContent`

Content is truncated to ~6,000 words before sending to the AI to stay within token limits.

### Rate limit handling

`fetchWithRetry` retries up to 2 times with exponential backoff. On a 429 response, it honours the `Retry-After` header.

---

## Security Decisions

### API key storage and flow
- Stored in `chrome.storage.local` — sandboxed to this extension, not accessible to any web page
- **Never passed through `chrome.runtime.sendMessage`** — the background reads it directly from storage
- Never hardcoded, never logged, never sent to any server other than the selected AI provider

### XSS prevention
- All AI-derived content is rendered via `element.textContent` — never `innerHTML`
- SVG icons use `innerHTML` **only for static, hardcoded SVG path strings** — no user or AI data is ever interpolated into `innerHTML`
- Highlight marks are created with `document.createElement` and `element.textContent = match[0]`
- Regex special characters in highlight phrases are escaped before use

### Message validation
- Background rejects all messages where `sender.tab` is defined (i.e., from content scripts)
- Both popup and content script validate `message.type` before acting

### Minimal permissions
```json
"permissions": ["activeTab", "tabs", "storage", "scripting"]
```
- `activeTab` — access the current tab on user gesture
- `tabs` — needed for `chrome.tabs.query` in the popup to read tab title/URL/favicon
- `storage` — `chrome.storage.local` for settings and cache
- `scripting` — for `chrome.tabs.sendMessage` to the content script
- No `webRequest`, `history`, `cookies`, `bookmarks`, or `<all_urls>` host permission

### Content Security Policy
```json
"script-src 'self'; object-src 'self'"
```
No inline scripts, no `eval`, no external script loads.

---

## Trade-offs

| Decision | Rationale | Trade-off |
|----------|-----------|-----------|
| API key in client storage | No proxy server needed — simpler architecture, zero hosting cost | Key is on the user's device; mitigated by chrome.storage sandboxing |
| Heuristic content extraction (no Readability.js) | Zero dependencies, smaller footprint | Slightly less accurate on highly unusual page layouts |
| Cache in chrome.storage | Instant cache hits, no server | Cache grows unbounded; user can clear via Settings |
| Background service worker (MV3) | Required for MV3; keeps extension responsive | Service worker can be terminated; no in-memory state assumed across calls |
| JSON-only AI prompt | Reliable structured output | Occasional non-JSON responses handled by a defensive fallback parser |
| 6,000-word content truncation | Avoids token limit errors across all providers | Very long pages lose tail content |
| `tabs` permission | Required for `chrome.tabs.query` (title, URL, favicon in popup) | Slightly broader than `activeTab` alone; necessary for popup to display page info |

---

## Development

No build step. The extension runs directly from source files.

**To iterate:**

1. Edit source files
2. Go to `chrome://extensions/`
3. Click the **↺ refresh** icon on the PageLens card
4. Reload your test tab if needed

**To run on a specific page:** navigate there, click the extension icon, click Summarize Page.

---

## License

MIT

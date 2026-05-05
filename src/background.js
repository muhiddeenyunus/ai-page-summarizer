/**
 * background.js — PageLens Background Service Worker
 *
 * Responsibilities:
 * - Receive SUMMARIZE messages from popup (content + metadata only, NO api key)
 * - Read API key and settings securely from chrome.storage.local
 * - Make authenticated AI API calls (Anthropic / OpenAI / Gemini)
 * - Parse and sanitize structured JSON response
 * - Return summary data to popup
 * - Handle errors and rate limiting with exponential backoff
 *
 * Security model:
 *   - The API key is NEVER passed through the message bus.
 *   - The background reads it directly from chrome.storage.local.
 *   - Content scripts never touch the API key at any point.
 *   - All AI network calls originate exclusively from this service worker.
 *   - Sender origin is validated on every message.
 */

// ─── Message Router ──────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only accept messages from our own extension pages (popup, not content scripts)
  if (sender.tab !== undefined) {
    // Message came from a content script — reject
    sendResponse({ error: 'Unauthorized sender.' });
    return false;
  }

  if (!message || typeof message.type !== 'string') {
    sendResponse({ error: 'Malformed message.' });
    return false;
  }

  if (message.type === 'SUMMARIZE') {
    handleSummarize(message.payload)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ error: err.message }));
    return true; // Keep channel open for async response
  }
});

// ─── Summarize Handler ───────────────────────────────────────────────────────

async function handleSummarize(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid request payload.');
  }

  const { content, title, url, wordCount } = payload;

  // Validate content — don't validate or expose keys here
  if (!content || typeof content !== 'string' || content.trim().length < 50) {
    throw new Error('Not enough readable content found on this page. Try a different page.');
  }

  // Read API key and settings securely from storage — NOT from the message
  const stored = await chrome.storage.local.get(['apiKey', 'provider', 'summaryStyle']);
  const apiKey = stored.apiKey;
  const provider = stored.provider || 'anthropic';
  console.log('[PageLens] Using provider:', provider);
  const summaryStyle = stored.summaryStyle || 'detailed';

  if (!apiKey || apiKey.trim() === '') {
    throw new Error('API key not configured. Open Settings (⚙) to add your key.');
  }

  // Truncate content to stay within token limits (~6000 words ≈ ~8000 tokens)
  const truncated = truncateContent(content, 6000);
  const prompt = buildPrompt(title, url, truncated, summaryStyle);

  let result;
  switch (provider) {
    case 'openai':
      result = await callOpenAI(apiKey, prompt);
      break;
    case 'gemini':
      result = await callGemini(apiKey, prompt);
      break;
    case 'anthropic':
    default:
      result = await callAnthropic(apiKey, prompt);
  }

  return { ...result, wordCount };
}

// ─── Prompt Builder ──────────────────────────────────────────────────────────

function buildPrompt(title, url, content, style) {
  const bulletCount = style === 'brief' ? 3 : style === 'executive' ? 1 : 6;

  const styleInstruction = style === 'executive'
    ? 'Write a single 2–3 sentence executive summary paragraph (put it as one item in the "summary" array).'
    : `Write exactly ${bulletCount} concise, informative bullet points in the "summary" array.`;

  return `You are PageLens, an expert web page summarizer. Analyze the content below and return a structured JSON summary.

Page Title: ${title || 'Unknown'}
URL: ${url || 'Unknown'}

Content:
---
${content}
---

${styleInstruction}

Return ONLY valid JSON — no markdown fences, no preamble, no trailing text:
{
  "summary": [
    "Specific, factual key point about the content",
    "Another key point (each 1–2 sentences)"
  ],
  "insights": [
    { "label": "Main Topic", "text": "What this page is primarily about in one sentence." },
    { "label": "Key Takeaway", "text": "The single most important thing to understand." },
    { "label": "Why It Matters", "text": "Context, significance, or implications." }
  ]
}

Rules:
- Every summary bullet must be factual and specific to this content — no generic statements
- Insights must be distinct from summary bullets
- Use plain, clear language
- If the page has minimal content, summarize what is available honestly`;
}

// ─── Anthropic (Claude) ──────────────────────────────────────────────────────

async function callAnthropic(apiKey, prompt) {
  const response = await fetchWithRetry('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-3-5-haiku-20241022',
      max_tokens: 1024,
      messages: [{ role: 'user', content: prompt }]
    })
  });

  const data = await response.json();

  if (!response.ok) {
    const msg = data?.error?.message || `Anthropic API error (${response.status})`;
    throw new Error(msg);
  }

  const text = data.content?.[0]?.text || '';
  return parseJSONResponse(text);
}

// ─── OpenAI (GPT-4o-mini) ────────────────────────────────────────────────────

async function callOpenAI(apiKey, prompt) {
  const response = await fetchWithRetry('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      max_tokens: 1024,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'You are PageLens, a web page summarizer. Respond only with valid JSON matching the requested schema.'
        },
        { role: 'user', content: prompt }
      ]
    })
  });

  const data = await response.json();

  if (!response.ok) {
    const msg = data?.error?.message || `OpenAI API error (${response.status})`;
    throw new Error(msg);
  }

  const text = data.choices?.[0]?.message?.content || '';
  return parseJSONResponse(text);
}

// ─── Google Gemini ───────────────────────────────────────────────────────────

async function callGemini(apiKey, prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`;

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: 1024,
          temperature: 0.4
        }
      })
    });
  } catch (err) {
    console.error('[PageLens] Gemini fetch failed:', err);
    throw new Error('Network request failed. Check your connection and try again.');
  }

  const data = await response.json();

  if (!response.ok) {
    const msg = data?.error?.message || `Gemini API error (${response.status})`;
    console.error('[PageLens] Gemini API error:', data);
    throw new Error(msg);
  }

  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  console.log('[PageLens] Gemini raw response:', text);
  return parseJSONResponse(text);
}

// ─── Fetch with Exponential Backoff ─────────────────────────────────────────

async function fetchWithRetry(url, options, maxRetries = 2) {
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, options);

      // Rate limited — honour Retry-After header with backoff
      if (response.status === 429) {
        const retryAfter = parseInt(response.headers.get('Retry-After') || '2', 10);
        const delay = (retryAfter * 1000) + (Math.pow(2, attempt) * 500);
        await sleep(delay);
        continue;
      }

      return response;
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        await sleep(Math.pow(2, attempt) * 1000);
      }
    }
  }

  throw lastError || new Error('Network request failed. Check your connection and try again.');
}

// ─── JSON Parser & Sanitizer ─────────────────────────────────────────────────

function parseJSONResponse(text) {
  if (!text || typeof text !== 'string') {
    throw new Error('AI returned an empty response. Please try again.');
  }

  // Strip markdown code fences if the model wrapped the JSON anyway
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Try extracting a JSON object from the response as a last resort
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        throw new Error('AI returned an unreadable format. Please try again.');
      }
    } else {
      throw new Error('AI returned an unreadable format. Please try again.');
    }
  }

  // Validate and sanitize structure — all values coerced to safe strings
  const rawSummary = Array.isArray(parsed.summary) ? parsed.summary : [];
  const rawInsights = Array.isArray(parsed.insights) ? parsed.insights : [];

  const summary = rawSummary
    .map(s => String(s).trim())
    .filter(s => s.length > 0)
    .slice(0, 10); // cap at 10 bullets

  const insights = rawInsights
    .map(i => ({
      label: String(i?.label ?? 'Insight').trim().substring(0, 60),
      text: String(i?.text ?? '').trim().substring(0, 600)
    }))
    .filter(i => i.text.length > 0)
    .slice(0, 5); // cap at 5 insights

  if (summary.length === 0 && insights.length === 0) {
    throw new Error('AI could not generate a summary for this page. Try again or use a different page.');
  }

  return { summary, insights };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function truncateContent(text, maxWords) {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) return text;
  return words.slice(0, maxWords).join(' ') + '\n[content truncated]';
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

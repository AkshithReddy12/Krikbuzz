// Asks Google's Gemini for a short text. Everything that uses AI must work
// without it, so no key, an error or a slow reply all give null, never an error.
import { config } from './config.js';

export function createGemini({
  apiKey = config.geminiApiKey, model = config.geminiModel, url = config.geminiUrl,
  timeoutMs = 10_000, pauseMs = 60_000, // real replies have taken over 6 seconds
} = {}) {
  let pausedUntil = 0;
  return async function ask({ system, prompt, ifBlocked = null }) {
    if (!apiKey || Date.now() < pausedUntil) return null;
    try {
      const res = await fetch(`${url}/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 400 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = await res.json();
      const reply = body.candidates?.[0];
      // Google's own safety check stopped it.
      if (body.promptFeedback?.blockReason || ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(reply?.finishReason)) return ifBlocked;
      if (reply?.finishReason !== 'STOP') return null; // cut short
      return reply.content?.parts?.map((p) => (p.thought ? '' : p.text ?? '')).join('').trim() || null;
    } catch (err) {
      // Out of quota or down: stop asking for a while instead of failing each time.
      pausedUntil = Date.now() + pauseMs;
      console.error(`Gemini failed, pausing for ${pauseMs / 1000}s:`, err.message);
      return null;
    }
  };
}

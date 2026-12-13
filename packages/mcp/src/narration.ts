import { createHash } from "node:crypto";

interface NarrationRequest {
  apiKey: string;
  voiceId: string;
  script: string;
  model: string;
  languageCode?: string;
  settings: { speed: number };
}

/** Synthesize one take. The caller owns voice selection, storage and distribution. */
export async function synthesizeNarration({ apiKey, voiceId, script, model, languageCode, settings }: NarrationRequest) {
  if (!apiKey || !script.trim() || !model || !/^[A-Za-z0-9_-]+$/.test(voiceId)) throw Error("Missing or invalid narration settings.");
  const format = "mp3_44100_128";
  const endpoint = `/v1/text-to-speech/${voiceId}/with-timestamps?output_format=${format}`;
  const body = { text: script, model_id: model, language_code: languageCode, voice_settings: settings };
  const requestSha256 = createHash("sha256").update(JSON.stringify({ endpoint, body })).digest("hex");
  const response = await fetch(`https://api.elevenlabs.io${endpoint}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
    headers: { "xi-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Error(`ElevenLabs narration failed (HTTP ${response.status}).`);
  const payload: { audio_base64?: string; alignment?: unknown; normalized_alignment?: unknown } = await response.json();
  const audio = Buffer.from(payload.audio_base64 ?? "", "base64");
  if (!audio.length) throw Error("ElevenLabs returned empty audio.");
  return { audio, requestSha256, format, alignment: payload.alignment, normalizedAlignment: payload.normalized_alignment };
}

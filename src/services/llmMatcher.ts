import axios from 'axios';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface MatchResult {
  match: boolean;
  reason: string;
}

export interface VerifyMatchInput {
  key: string;
  artistName: string;
  venue: string;
  eventDescription: string;
  spotifyArtistName: string;
  spotifyGenres: string[];
  spotifyPopularity: number;
  topTrackNames: string[];
}

export interface ExtractArtistsInput {
  key: string;
  eventName: string;
  description: string;
}

export interface GenreClassificationInput {
  key: string;
  artistName: string;
  venue: string;
  description: string;
}

interface LlmCacheData {
  extractVersion?: number;
  verify: Record<string, MatchResult>;
  extract: Record<string, string[]>;
  genres: Record<string, string[]>;
}

interface LlmUsageStats {
  calls: number;
  cacheHits: number;
  promptTokens: number;
  outputTokens: number;
}

const VALID_GENRES = new Set([
  'Rock / Alternative',
  'Folk / Country / Bluegrass',
  'Jazz / Blues / Funk',
  'Electronic / EDM / DJ',
  'Hip Hop / Rap',
  'Pop',
  'Reggae / Latin / World',
  'Classical',
  'Other'
]);

const CURRENT_EXTRACT_VERSION = 2;
const MAX_CONSECUTIVE_TIMEOUTS = 5;
const DEFAULT_BATCH_SIZE = 15;

const GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash'
];

// Standard paid-tier pricing per 1M tokens (USD) for cost estimation
const GEMINI_PRICING_PER_1M: Record<string, { input: number; output: number }> = {
  'gemini-3.5-flash-lite': { input: 0.30, output: 2.50 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75 }
};

export class LlmMatcher {
  private ollamaUrl = 'http://localhost:11434/api/generate';
  private provider: 'gemini' | 'ollama' | null = null;
  private geminiApiKey: string | null = null;
  private model: string | null = null;
  private initialized = false;
  private supportsOllamaThinkParam = true;
  private supportsGeminiThinkingConfig = true;
  private consecutiveErrors = 0;
  private disabledDueToErrors = false;
  private lastGeminiCallAt = 0;
  private cachePath = path.join(process.cwd(), 'llm_cache.json');
  private cache: LlmCacheData;
  private usage: LlmUsageStats = {
    calls: 0,
    cacheHits: 0,
    promptTokens: 0,
    outputTokens: 0
  };

  constructor() {
    this.cache = this.loadCache();
  }

  /**
   * Initialize LLM backend: prefers Google AI Studio (Gemini) when GEMINI_API_KEY is set
   * (unless LLM_PROVIDER=ollama), otherwise detects local Ollama.
   */
  async initialize(): Promise<boolean> {
    if (this.disabledDueToErrors) return false;
    if (this.initialized) return this.model !== null && this.provider !== null;
    this.initialized = true;

    const providerPref = (process.env.LLM_PROVIDER || 'auto').toLowerCase().trim();
    const geminiKey = process.env.GEMINI_API_KEY?.trim() || '';

    if (providerPref === 'gemini' || (providerPref === 'auto' && geminiKey.length > 0)) {
      if (!geminiKey) {
        console.warn('LLM Matcher: LLM_PROVIDER=gemini set, but GEMINI_API_KEY is missing.');
        return false;
      }
      this.provider = 'gemini';
      this.geminiApiKey = geminiKey;
      this.model = process.env.GEMINI_MODEL?.trim() || GEMINI_FALLBACK_MODELS[0];
      console.log(`LLM Matcher: Using Google AI Studio model "${this.model}" for verification & categorization.`);
      return true;
    }

    // Fallback to local Ollama
    try {
      const response = await axios.get('http://localhost:11434/api/tags', { timeout: 1500 });
      const models = response.data?.models || [];
      const names = models.map((m: any) => m.name);

      const preferred = ['gemma4:12b-mlx', 'qwen3:8b', 'qwen3.6:27b', 'llama3:8b', 'llama3', 'mistral'];
      for (const pref of preferred) {
        const found = names.find((n: string) => n === pref || n.startsWith(pref));
        if (found) {
          this.provider = 'ollama';
          this.model = found;
          console.log(`LLM Matcher: Using local Ollama model "${this.model}" for verification & categorization.`);
          return true;
        }
      }

      if (names.length > 0) {
        this.provider = 'ollama';
        this.model = names[0];
        console.log(`LLM Matcher: Using local Ollama model "${this.model}" for verification & categorization.`);
        return true;
      }
    } catch {
      console.log('LLM Matcher: No GEMINI_API_KEY set and local Ollama not running. Falling back to heuristic warnings.');
    }

    return false;
  }

  /**
   * Print a clear summary of LLM calls, cache hits, token usage, and estimated USD cost.
   */
  logUsageSummary(): void {
    const providerLabel =
      this.provider === 'gemini'
        ? `Google AI Studio (${this.model})`
        : this.provider === 'ollama'
          ? `Local Ollama (${this.model})`
          : 'None';
    const totalTokens = this.usage.promptTokens + this.usage.outputTokens;
    let costLine = '$0.00 (local)';

    if (this.provider === 'gemini' && this.model) {
      const pricing = GEMINI_PRICING_PER_1M[this.model] || { input: 0.30, output: 2.50 };
      const inputCost = (this.usage.promptTokens / 1_000_000) * pricing.input;
      const outputCost = (this.usage.outputTokens / 1_000_000) * pricing.output;
      const totalCost = inputCost + outputCost;
      costLine = `~$${totalCost.toFixed(5)} (in: $${pricing.input}/1M, out: $${pricing.output}/1M)`;
    }

    console.log(
      `\nLLM Usage Summary:\n` +
        `  Provider:    ${providerLabel}\n` +
        `  API Calls:   ${this.usage.calls} (${this.usage.cacheHits} served from llm_cache.json)\n` +
        `  Tokens:      ${totalTokens.toLocaleString()} total (${this.usage.promptTokens.toLocaleString()} prompt + ${this.usage.outputTokens.toLocaleString()} output)\n` +
        `  Est. Cost:   ${costLine}\n`
    );
  }

  private getVerifyCacheKey(params: {
    artistName: string;
    venue: string;
    spotifyArtistName: string;
    spotifyPopularity: number;
  }): string {
    return `${params.artistName.toLowerCase().trim()}::${params.venue.toLowerCase().trim()}::${params.spotifyArtistName.toLowerCase().trim()}::${params.spotifyPopularity}`;
  }

  private getExtractCacheKey(eventName: string, description: string): string {
    const descHash = crypto.createHash('sha1').update(description.trim()).digest('hex').slice(0, 12);
    return `${eventName.toLowerCase().trim()}::${descHash}`;
  }

  /**
   * Verify a single Spotify artist match (with persistent caching)
   */
  async verifyMatch(params: {
    artistName: string;
    venue: string;
    eventDescription: string;
    spotifyArtistName: string;
    spotifyGenres: string[];
    spotifyPopularity: number;
    topTrackNames: string[];
  }): Promise<MatchResult | null> {
    const results = await this.verifyMatchesBatch(
      [{ key: 'single', ...params }],
      1
    );
    return results.get('single') || null;
  }

  /**
   * Batch-verify Spotify artist matches against local event details (15 per LLM call, cached on disk).
   */
  async verifyMatchesBatch(
    items: VerifyMatchInput[],
    batchSize: number = DEFAULT_BATCH_SIZE
  ): Promise<Map<string, MatchResult>> {
    const results = new Map<string, MatchResult>();
    const uncached: { item: VerifyMatchInput; cacheKey: string }[] = [];
    const seenCacheKeys = new Map<string, VerifyMatchInput[]>();

    for (const item of items) {
      const cacheKey = this.getVerifyCacheKey(item);
      if (this.cache.verify[cacheKey]) {
        this.usage.cacheHits++;
        results.set(item.key, this.cache.verify[cacheKey]);
      } else {
        const list = seenCacheKeys.get(cacheKey);
        if (list) {
          list.push(item);
        } else {
          seenCacheKeys.set(cacheKey, [item]);
          uncached.push({ item, cacheKey });
        }
      }
    }

    if (uncached.length === 0) {
      return results;
    }

    const isAvailable = await this.initialize();
    if (!isAvailable || !this.model) {
      return results;
    }

    const totalBatches = Math.ceil(uncached.length / batchSize);
    console.log(
      `LLM Matcher: Verifying ${uncached.length} uncached Spotify match(es) in ${totalBatches} batch(es) (${results.size} served from cache)...`
    );

    for (let i = 0; i < uncached.length; i += batchSize) {
      if (this.disabledDueToErrors) break;

      const batch = uncached.slice(i, i + batchSize);
      const batchNum = Math.floor(i / batchSize) + 1;
      const batchPayload = batch.map(({ item }, idx) => ({
        id: String(idx + 1),
        bookedArtist: item.artistName,
        venue: `${item.venue} (Santa Fe, NM)`,
        description: this.truncate(item.eventDescription || 'No description available', 300),
        spotifyName: item.spotifyArtistName,
        spotifyGenres: item.spotifyGenres,
        spotifyPopularity: item.spotifyPopularity,
        topTracks: item.topTrackNames
      }));

      const prompt = `You are an expert music researcher verifying whether each local Santa Fe concert booking matches its candidate Spotify artist profile.

Be strict and conservative to avoid adding tracks from the wrong artist:
1. Name Match: Must be an exact match or very close variant.
2. Popularity & Venue: At a small local bar, restaurant, lounge, gallery, or hotel, a Spotify artist with high popularity (> 45) is usually a major national artist and NOT this local booking unless the description explicitly confirms they are touring.
3. Obscure Artists (Popularity <= 10 or empty genres): Many unrelated amateurs share names on Spotify. Look closely at topTracks and description. Reject if the track names or genres conflict with the event's musical style (e.g. classical/folk/jazz recital vs heavy metal/electronic/post-rock/novelty tracks) or if a specific traditional/acoustic style has zero positive alignment.
4. Generic/Empty Descriptions: If the description is brief/generic and the name is a distinct proper artist/band name (not a generic word like "rock", "soul", "inventions") with no conflicting evidence, confirm the match.

Return ONLY a JSON object mapping each item "id" string to {"match": boolean, "reason": "brief explanation"}:
{
  "results": {
    "1": { "match": true, "reason": "..." },
    "2": { "match": false, "reason": "..." }
  }
}

Candidates:
${JSON.stringify(batchPayload, null, 2)}`;

      const parsed = await this.generateJson(prompt, {
        timeout: 60000,
        numPredict: Math.max(1024, batch.length * 140),
        label: `batch match verification ${batchNum}/${totalBatches}`
      });

      const resultMap = parsed?.results && typeof parsed.results === 'object' ? parsed.results : parsed;
      let resolved = 0;

      if (resultMap && typeof resultMap === 'object') {
        for (let idx = 0; idx < batch.length; idx++) {
          const { cacheKey } = batch[idx];
          const raw = resultMap[String(idx + 1)];
          if (raw && typeof raw === 'object' && 'match' in raw) {
            const matchResult: MatchResult = {
              match:
                typeof raw.match === 'string'
                  ? raw.match.toLowerCase() === 'true'
                  : Boolean(raw.match),
              reason: String(raw.reason || 'No reason provided')
            };
            this.cache.verify[cacheKey] = matchResult;
            for (const dup of seenCacheKeys.get(cacheKey) || []) {
              results.set(dup.key, matchResult);
            }
            resolved++;
          }
        }
      }

      if (resolved > 0) {
        this.saveCache();
      }
      console.log(`  - Verify batch ${batchNum}/${totalBatches}: resolved ${resolved}/${batch.length}`);
    }

    return results;
  }

  /**
   * Extract performing artist names from a single event description (with persistent caching)
   */
  async extractArtistsFromDescription(eventName: string, description: string): Promise<string[] | null> {
    if (description.trim().length < 15) return null;
    const results = await this.extractArtistsBatch(
      [{ key: 'single', eventName, description }],
      1
    );
    return results.has('single') ? results.get('single')! : null;
  }

  /**
   * Batch-extract performing artist names from event descriptions (15 per LLM call, cached on disk).
   */
  async extractArtistsBatch(
    items: ExtractArtistsInput[],
    batchSize: number = DEFAULT_BATCH_SIZE
  ): Promise<Map<string, string[]>> {
    const results = new Map<string, string[]>();
    const uncached: { item: ExtractArtistsInput; cacheKey: string }[] = [];
    const seenCacheKeys = new Map<string, ExtractArtistsInput[]>();

    for (const item of items) {
      const trimmedDesc = (item.description || '').trim();
      if (trimmedDesc.length < 15) continue;

      const cacheKey = this.getExtractCacheKey(item.eventName, trimmedDesc);
      if (cacheKey in this.cache.extract) {
        this.usage.cacheHits++;
        results.set(item.key, this.cache.extract[cacheKey]);
      } else {
        const list = seenCacheKeys.get(cacheKey);
        if (list) {
          list.push(item);
        } else {
          seenCacheKeys.set(cacheKey, [item]);
          uncached.push({ item: { ...item, description: trimmedDesc }, cacheKey });
        }
      }
    }

    if (uncached.length === 0) {
      return results;
    }

    const isAvailable = await this.initialize();
    if (!isAvailable || !this.model) {
      return results;
    }

    const totalBatches = Math.ceil(uncached.length / batchSize);
    console.log(
      `LLM Matcher: Extracting artists from ${uncached.length} uncached event description(s) in ${totalBatches} batch(es) (${results.size} served from cache)...`
    );

    for (let i = 0; i < uncached.length; i += batchSize) {
      if (this.disabledDueToErrors) break;

      const batch = uncached.slice(i, i + batchSize);
      const batchNum = Math.floor(i / batchSize) + 1;
      const batchPayload = batch.map(({ item }, idx) => ({
        id: String(idx + 1),
        title: item.eventName,
        description: this.truncate(item.description, 450)
      }));

      const prompt = `You are a strict music booking assistant. For each numbered local event below, extract ONLY the actual musical artist/band names who are physically performing live at that specific event.

CRITICAL EXCLUSIONS — NEVER extract:
1. Musical influences, styles, or famous artists whose music is covered, evoked, or played by a tribute band or DJ (e.g. "evokes Ray Charles, Van Morrison, James Taylor", "Bad Bunny Night", "Tribute to Wayne Shorter" -> do NOT extract those famous names!).
2. Past collaborators, mentors, or resume credits (e.g. "has toured/recorded with Dianne Reeves, George Duke, Esperanza Spalding" -> do NOT extract past collaborators!).
3. Subjects of films, art/photography exhibitions, or talks (e.g. a photography show about John Lennon / The Beatles is NOT a live concert by John Lennon or The Beatles!).
4. Presenters, venues, hosts, sponsors, or generic labels like "live DJ" or "band".

If only one real local performer is named (e.g. "Bob Maus"), return ONLY ["Bob Maus"].
If an event is a DJ theme night, cover/tribute night with no named live band, or a non-concert (e.g. photo exhibit), return [].

Return ONLY a JSON object mapping each event "id" string to its array of performing artist names:
{
  "results": {
    "1": ["Artist Name 1"],
    "2": []
  }
}

Events:
${JSON.stringify(batchPayload, null, 2)}`;

      const parsed = await this.generateJson(prompt, {
        timeout: 60000,
        numPredict: Math.max(1024, batch.length * 100),
        label: `batch artist extraction ${batchNum}/${totalBatches}`
      });

      const resultMap = parsed?.results && typeof parsed.results === 'object' ? parsed.results : parsed;
      let resolved = 0;

      if (resultMap && typeof resultMap === 'object') {
        for (let idx = 0; idx < batch.length; idx++) {
          const { cacheKey } = batch[idx];
          const rawArtists = resultMap[String(idx + 1)];
          if (Array.isArray(rawArtists)) {
            const artists = rawArtists
              .map((a: any) => String(a).trim())
              .filter((a: string) => a.length > 0);
            this.cache.extract[cacheKey] = artists;
            for (const dup of seenCacheKeys.get(cacheKey) || []) {
              results.set(dup.key, artists);
            }
            resolved++;
          }
        }
      }

      if (resolved > 0) {
        this.saveCache();
      }
      console.log(`  - Extract batch ${batchNum}/${totalBatches}: resolved ${resolved}/${batch.length}`);
    }

    return results;
  }

  /**
   * Classify the music genre of a single artist (with persistent caching)
   */
  async classifyGenre(artistName: string, description: string, venue: string): Promise<string[] | null> {
    const cacheKey = artistName.toLowerCase().trim();
    const res = await this.classifyGenresBatch([{ key: cacheKey, artistName, venue, description }], 1);
    return res.get(cacheKey) || null;
  }

  /**
   * Classify genres for many artists in batched LLM calls, using persistent disk cache first.
   * Returns a map from input.key -> genres[].
   */
  async classifyGenresBatch(
    items: GenreClassificationInput[],
    batchSize: number = DEFAULT_BATCH_SIZE
  ): Promise<Map<string, string[]>> {
    const results = new Map<string, string[]>();
    const uncached: GenreClassificationInput[] = [];

    for (const item of items) {
      const cached = this.cache.genres[item.key];
      if (cached && cached.length > 0) {
        this.usage.cacheHits++;
        results.set(item.key, cached);
      } else {
        uncached.push(item);
      }
    }

    if (uncached.length === 0) {
      if (items.length > 0) {
        console.log(`LLM Matcher: All ${items.length} genre classifications served from cache.`);
      }
      return results;
    }

    const isAvailable = await this.initialize();
    if (!isAvailable || !this.model) {
      return results;
    }

    const totalBatches = Math.ceil(uncached.length / batchSize);
    console.log(
      `LLM Matcher: Classifying ${uncached.length} uncached artists in ${totalBatches} batch(es) of up to ${batchSize} (${results.size} served from cache)...`
    );

    for (let i = 0; i < uncached.length; i += batchSize) {
      if (this.disabledDueToErrors) break;

      const batch = uncached.slice(i, i + batchSize);
      const batchNum = Math.floor(i / batchSize) + 1;
      const batchPayload = batch.map((item, idx) => ({
        id: String(idx + 1),
        artist: item.artistName,
        venue: item.venue,
        description: this.truncate(item.description, 320)
      }));

      const prompt = `You are a music genre classifier. For each numbered event below, classify the music into one or more of these exact categories:
- Rock / Alternative
- Folk / Country / Bluegrass
- Jazz / Blues / Funk
- Electronic / EDM / DJ
- Hip Hop / Rap
- Pop
- Reggae / Latin / World
- Classical
- Other (ONLY if impossible to determine)

Return ONLY a JSON object mapping each event "id" string to its array of categories, for example:
{
  "results": {
    "1": ["Jazz / Blues / Funk"],
    "2": ["Folk / Country / Bluegrass", "Rock / Alternative"]
  }
}

Events:
${JSON.stringify(batchPayload, null, 2)}`;

      const parsed = await this.generateJson(prompt, {
        timeout: 60000,
        numPredict: Math.max(1024, batch.length * 80),
        label: `batch genre classification ${batchNum}/${totalBatches}`
      });

      const resultMap = parsed?.results && typeof parsed.results === 'object' ? parsed.results : parsed;
      let batchResolved = 0;

      if (resultMap && typeof resultMap === 'object') {
        for (let idx = 0; idx < batch.length; idx++) {
          const item = batch[idx];
          const rawGenres = resultMap[String(idx + 1)];
          if (Array.isArray(rawGenres)) {
            const genres = this.sanitizeGenres(rawGenres);
            if (genres.length > 0) {
              results.set(item.key, genres);
              this.cache.genres[item.key] = genres;
              batchResolved++;
            }
          }
        }
      }

      if (batchResolved > 0) {
        this.saveCache();
      }

      console.log(`  - Genre batch ${batchNum}/${totalBatches}: classified ${batchResolved}/${batch.length} artists`);
    }

    return results;
  }

  private async generateJson(
    prompt: string,
    opts: { timeout: number; numPredict: number; label: string }
  ): Promise<any | null> {
    if (this.disabledDueToErrors || !this.model || !this.provider) return null;

    if (this.provider === 'gemini') {
      return this.generateJsonGemini(prompt, opts);
    }
    return this.generateJsonOllama(prompt, opts);
  }

  private async generateJsonGemini(
    prompt: string,
    opts: { timeout: number; numPredict: number; label: string }
  ): Promise<any | null> {
    if (!this.geminiApiKey || !this.model) return null;

    const minDelayMs = parseInt(process.env.GEMINI_MIN_DELAY_MS || '0', 10);
    const maxAttempts = 4;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (minDelayMs > 0) {
        const sinceLast = Date.now() - this.lastGeminiCallAt;
        if (sinceLast < minDelayMs) {
          await this.sleep(minDelayMs - sinceLast);
        }
      }
      this.lastGeminiCallAt = Date.now();

      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
      const generationConfig: Record<string, any> = {
        temperature: 0,
        maxOutputTokens: opts.numPredict,
        responseMimeType: 'application/json'
      };
      if (this.supportsGeminiThinkingConfig) {
        generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
      }

      try {
        const response = await axios.post(
          endpoint,
          {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig
          },
          {
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': this.geminiApiKey
            },
            timeout: opts.timeout
          }
        );

        this.consecutiveErrors = 0;
        this.usage.calls++;

        const meta = response.data?.usageMetadata;
        if (meta) {
          this.usage.promptTokens += meta.promptTokenCount || 0;
          this.usage.outputTokens += (meta.candidatesTokenCount || 0) + (meta.thoughtsTokenCount || 0);
        }

        const parts = response.data?.candidates?.[0]?.content?.parts || [];
        const rawText = parts.map((p: any) => p.text || '').join('');
        const cleanedJson = this.extractJsonString(rawText);
        return JSON.parse(cleanedJson);
      } catch (err: any) {
        const status = err?.response?.status;
        const errMsg = err?.response?.data?.error?.message || err?.message || String(err);

        // If Gemini returns HTTP 400 while thinkingConfig is set, strip thinkingConfig and retry immediately
        if (status === 400 && this.supportsGeminiThinkingConfig) {
          console.log(
            `LLM Matcher: Gemini HTTP 400 with thinkingConfig (${errMsg}); retrying without thinkingConfig.`
          );
          this.supportsGeminiThinkingConfig = false;
          continue;
        }

        // Model not found -> try next fallback model if available
        if (status === 404) {
          const currentIdx = GEMINI_FALLBACK_MODELS.indexOf(this.model);
          const nextModel = GEMINI_FALLBACK_MODELS[currentIdx + 1];
          if (nextModel) {
            console.warn(`LLM Matcher: Model "${this.model}" returned 404, falling back to "${nextModel}".`);
            this.model = nextModel;
            continue;
          }
        }

        // Rate limit or transient server error -> honor Gemini's retryDelay hint or exponential backoff
        if ((status === 429 || status === 503 || status === 500) && attempt < maxAttempts) {
          const delayMs = this.parseGeminiRetryDelayMs(err, attempt);
          console.warn(
            `LLM Matcher: Gemini HTTP ${status} during ${opts.label}, retrying in ${Math.ceil(delayMs / 1000)}s (attempt ${attempt}/${maxAttempts})...`
          );
          await this.sleep(delayMs);
          continue;
        }

        // Invalid API key / auth error -> disable immediately
        if (status === 401 || status === 403) {
          this.disabledDueToErrors = true;
          console.error(`LLM Matcher: Gemini auth error (HTTP ${status}): ${errMsg}. Disabling LLM for this run.`);
          return null;
        }

        this.recordFailure(err, opts.label, errMsg);
        return null;
      }
    }

    return null;
  }

  private parseGeminiRetryDelayMs(err: any, attempt: number): number {
    const headerRetry = parseInt(err?.response?.headers?.['retry-after'] || '0', 10);
    if (headerRetry > 0) {
      return Math.min(headerRetry * 1000, 65000);
    }

    const errMsg = String(err?.response?.data?.error?.message || '');
    const msgMatch = errMsg.match(/retry in\s+([\d.]+)s/i);
    if (msgMatch) {
      const secs = Math.ceil(parseFloat(msgMatch[1])) + 1;
      if (secs > 0) return Math.min(secs * 1000, 65000);
    }

    const details = err?.response?.data?.error?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (typeof d?.retryDelay === 'string') {
          const dm = d.retryDelay.match(/([\d.]+)s/i);
          if (dm) {
            const secs = Math.ceil(parseFloat(dm[1])) + 1;
            if (secs > 0) return Math.min(secs * 1000, 65000);
          }
        }
      }
    }

    return 2000 * Math.pow(2, attempt - 1);
  }

  private async generateJsonOllama(
    prompt: string,
    opts: { timeout: number; numPredict: number; label: string }
  ): Promise<any | null> {
    if (!this.model) return null;

    const sendRequest = async (includeThink: boolean) => {
      const body: Record<string, any> = {
        model: this.model,
        prompt,
        stream: false,
        format: 'json',
        keep_alive: '15m',
        options: {
          temperature: 0,
          num_predict: opts.numPredict
        }
      };
      if (includeThink) {
        body.think = false;
      }
      return axios.post(this.ollamaUrl, body, { timeout: opts.timeout });
    };

    try {
      let response;
      try {
        response = await sendRequest(this.supportsOllamaThinkParam);
      } catch (err: any) {
        if (this.supportsOllamaThinkParam && err?.response?.status === 400) {
          console.log('LLM Matcher: Model/Ollama rejected `think: false`; retrying without `think` parameter.');
          this.supportsOllamaThinkParam = false;
          response = await sendRequest(false);
        } else {
          throw err;
        }
      }

      this.consecutiveErrors = 0;
      this.usage.calls++;
      this.usage.promptTokens += response.data?.prompt_eval_count || 0;
      this.usage.outputTokens += response.data?.eval_count || 0;

      const rawResponse = response.data?.response || '';
      const cleanedJson = this.extractJsonString(rawResponse);
      return JSON.parse(cleanedJson);
    } catch (err: any) {
      this.recordFailure(err, opts.label, err?.message || String(err));
      return null;
    }
  }

  private recordFailure(err: any, label: string, msg: string): void {
    const isTimeout = err?.code === 'ECONNABORTED' || /timeout/i.test(msg);
    if (isTimeout) {
      this.consecutiveErrors++;
      if (this.consecutiveErrors >= MAX_CONSECUTIVE_TIMEOUTS) {
        this.disabledDueToErrors = true;
        console.warn(
          `LLM Matcher: Hit ${MAX_CONSECUTIVE_TIMEOUTS} consecutive timeouts. Disabling LLM calls for the rest of this run.`
        );
      }
    }
    console.error(`LLM Matcher: Error during ${label}:`, msg);
  }

  private extractJsonString(rawResponse: string): string {
    let cleanedJson = rawResponse.trim();

    const codeBlockRegex = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;
    const match = cleanedJson.match(codeBlockRegex);
    if (match) {
      return match[1].trim();
    }

    const firstBrace = cleanedJson.indexOf('{');
    const lastBrace = cleanedJson.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      return cleanedJson.substring(firstBrace, lastBrace + 1);
    }

    return cleanedJson;
  }

  private sanitizeGenres(rawGenres: any[]): string[] {
    const cleaned = rawGenres
      .map(g => String(g).trim())
      .filter(g => VALID_GENRES.has(g));
    return [...new Set(cleaned)];
  }

  private truncate(text: string, maxLen: number): string {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLen) return normalized;
    return normalized.slice(0, maxLen - 1) + '…';
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private loadCache(): LlmCacheData {
    try {
      if (fs.existsSync(this.cachePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
        const extractUpToDate = parsed.extractVersion === CURRENT_EXTRACT_VERSION;
        return {
          extractVersion: CURRENT_EXTRACT_VERSION,
          verify: parsed.verify && typeof parsed.verify === 'object' ? parsed.verify : {},
          extract: extractUpToDate && parsed.extract && typeof parsed.extract === 'object' ? parsed.extract : {},
          genres: parsed.genres && typeof parsed.genres === 'object' ? parsed.genres : {}
        };
      }
    } catch (err: any) {
      console.warn('LLM Matcher: Could not read llm_cache.json, starting with fresh cache:', err.message);
    }
    return { extractVersion: CURRENT_EXTRACT_VERSION, verify: {}, extract: {}, genres: {} };
  }

  private saveCache(): void {
    try {
      fs.writeFileSync(this.cachePath, JSON.stringify(this.cache, null, 2), 'utf8');
    } catch (err: any) {
      console.warn('LLM Matcher: Could not persist llm_cache.json:', err.message);
    }
  }
}

import axios from 'axios';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface MatchResult {
  match: boolean;
  reason: string;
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

const CURRENT_EXTRACT_VERSION = 2;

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

const MAX_CONSECUTIVE_TIMEOUTS = 5;
const DEFAULT_GENRE_BATCH_SIZE = 15;

export class LlmMatcher {
  private url = 'http://localhost:11434/api/generate';
  private model: string | null = null;
  private checkedOllama = false;
  private supportsThinkParam = true;
  private consecutiveTimeouts = 0;
  private disabledDueToErrors = false;
  private cachePath = path.join(process.cwd(), 'llm_cache.json');
  private cache: LlmCacheData;

  constructor() {
    this.cache = this.loadCache();
  }

  /**
   * Initialize and detect local Ollama service and models
   */
  async initialize(): Promise<boolean> {
    if (this.disabledDueToErrors) return false;
    if (this.checkedOllama) return this.model !== null;
    this.checkedOllama = true;

    try {
      const response = await axios.get('http://localhost:11434/api/tags', { timeout: 1500 });
      const models = response.data?.models || [];
      const names = models.map((m: any) => m.name);

      const preferred = ['gemma4:12b-mlx', 'qwen3:8b', 'qwen3.6:27b', 'llama3:8b', 'llama3', 'mistral'];
      for (const pref of preferred) {
        const found = names.find((n: string) => n === pref || n.startsWith(pref));
        if (found) {
          this.model = found;
          console.log(`LLM Matcher: Using local model "${this.model}" for verification & categorization.`);
          return true;
        }
      }

      if (names.length > 0) {
        this.model = names[0];
        console.log(`LLM Matcher: Using local model "${this.model}" for verification & categorization.`);
        return true;
      }
    } catch {
      // Ollama not running
      console.log('LLM Matcher: Local Ollama service not found or not running. Falling back to heuristic warnings.');
    }

    return false;
  }

  /**
   * Verify if a Spotify artist match is correct using the local LLM (with persistent caching)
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
    const cacheKey = `${params.artistName.toLowerCase().trim()}::${params.venue.toLowerCase().trim()}::${params.spotifyArtistName.toLowerCase().trim()}::${params.spotifyPopularity}`;
    if (this.cache.verify[cacheKey]) {
      return this.cache.verify[cacheKey];
    }

    const isAvailable = await this.initialize();
    if (!isAvailable || !this.model) return null;

    const shortDesc = this.truncate(params.eventDescription || 'No description available', 400);
    const prompt = `You are an expert music researcher verifying if a local concert booking matches a specific Spotify artist profile.

Local Event Details:
- Booked Artist: ${params.artistName}
- Venue: ${params.venue} (Santa Fe, NM)
- Event Description: ${shortDesc}

Spotify Candidate Profile:
- Spotify Artist Name: ${params.spotifyArtistName}
- Genres: ${JSON.stringify(params.spotifyGenres)}
- Popularity (0-100): ${params.spotifyPopularity}
- Top Track Names: ${JSON.stringify(params.topTrackNames)}

Does this Spotify artist profile match the local artist booked for the Santa Fe concert?

Be extremely strict and conservative. We want to avoid adding tracks from the wrong artist to the playlist.
Consider these rules:
1. Name Match: The name must be an exact match or a very close variant.
2. Popularity & Venue: If the venue is a small local bar, lounge, or hotel, and the Spotify artist has high popularity (e.g. > 45), they are likely a major artist/band and NOT this local booking (unless the description/tour details explicitly confirm they are touring).
3. Obscure Artists (Popularity <= 10 or Empty Genres): There are often multiple different obscure/amateur artists who share the same name on Spotify. If the Spotify artist has empty genres and very low popularity, do NOT assume they match just because the name is the same. Look closely at the top track names and the local event description.
   - If the event description describes acoustic styles ("jazz standards", "classical piano", "traditional folk/bluegrass", "Spanish guitar"), but the Spotify candidate's top tracks are "Lunatic", "Paranoid", "Heavy Metal", "Techno Mix" or other names that conflict with that style, you must REJECT the match.
   - If the event description describes a specific acoustic/traditional style and the Spotify candidate has no matching genres or tracks showing that style, reject the match due to lack of positive alignment.
4. Generic/Empty Descriptions: If the event description is generic or brief, but the Spotify candidate's name matches exactly and is a distinct proper band/artist name (not a generic dictionary word or common phrase like "rock", "soul", "beyond", "cocktail", "pool party"), you should confirm the match unless there is active evidence of a conflict. Only reject if the name itself is highly generic, or if the tracks/genres suggest a completely different style than typical local bookings.

Respond with a JSON object:
{
  "match": true/false,
  "reason": "Brief explanation referencing specific track names, genres, or descriptions"
}`;

    const parsedResult = await this.generateJson(prompt, {
      timeout: 45000,
      numPredict: 256,
      label: `match verification for "${params.artistName}"`
    });
    if (!parsedResult) return null;

    const result: MatchResult = {
      match:
        typeof parsedResult.match === 'string'
          ? parsedResult.match.toLowerCase() === 'true'
          : Boolean(parsedResult.match),
      reason: parsedResult.reason || 'No reason provided'
    };

    this.cache.verify[cacheKey] = result;
    this.saveCache();
    return result;
  }

  /**
   * Extract performing artist names from an event description (with persistent caching)
   */
  async extractArtistsFromDescription(eventName: string, description: string): Promise<string[] | null> {
    const trimmedDesc = description.trim();
    if (trimmedDesc.length < 15) return null;

    const descHash = crypto.createHash('sha1').update(trimmedDesc).digest('hex').slice(0, 12);
    const cacheKey = `${eventName.toLowerCase().trim()}::${descHash}`;
    if (cacheKey in this.cache.extract) {
      return this.cache.extract[cacheKey];
    }

    const isAvailable = await this.initialize();
    if (!isAvailable || !this.model) return null;

    const prompt = `You are a strict music booking assistant. Given the title of a local event and its description, extract ONLY the actual musical artist/band names who are physically performing live at this specific event.

CRITICAL EXCLUSIONS — NEVER extract:
1. Musical influences, styles, or famous artists whose music is covered, evoked, or played by a tribute band or DJ (e.g., if a bio says "evokes Ray Charles, Van Morrison, and James Taylor", or an event is "Bad Bunny Night" or "Tribute to Wayne Shorter", do NOT extract Ray Charles, Van Morrison, James Taylor, Bad Bunny, or Wayne Shorter!).
2. Past collaborators, mentors, or resume credits (e.g., "has toured/recorded with Dianne Reeves, George Duke, Esperanza Spalding" — do NOT extract those past collaborators!).
3. Subjects of films, art/photography exhibitions, or talks (e.g., a photography show about John Lennon / The Beatles is NOT a live concert by John Lennon or The Beatles!).
4. Presenters, venues, hosts, sponsors, or generic labels like "live DJ" or "band".

If only one real local performer is named (e.g. "Bob Maus"), return ONLY ["Bob Maus"].
If this is a DJ theme night, cover/tribute night with no named live band, or a non-concert event (like an art/photo exhibit), return {"artists": []}.

Event Title: ${eventName}
Event Description: ${this.truncate(trimmedDesc, 600)}

Respond with a JSON object:
{
  "artists": ["Artist Name 1", "Artist Name 2"]
}
Provide ONLY the JSON response.`;

    const parsedResult = await this.generateJson(prompt, {
      timeout: 30000,
      numPredict: 256,
      label: `artist extraction for "${eventName}"`
    });
    if (!parsedResult || !Array.isArray(parsedResult.artists)) {
      return null;
    }

    const artists = parsedResult.artists
      .map((a: any) => String(a).trim())
      .filter((a: string) => a.length > 0);

    this.cache.extract[cacheKey] = artists;
    this.saveCache();
    return artists;
  }

  /**
   * Classify the music genre of a single artist (with persistent caching)
   */
  async classifyGenre(artistName: string, description: string, venue: string): Promise<string[] | null> {
    const cacheKey = artistName.toLowerCase().trim();
    if (this.cache.genres[cacheKey]) {
      return this.cache.genres[cacheKey];
    }

    const isAvailable = await this.initialize();
    if (!isAvailable || !this.model) return null;

    const prompt = `You are a music genre classifier. Given a music artist/band name, the venue, and the event description, classify their music into one or more of these standard categories:
- Rock / Alternative
- Folk / Country / Bluegrass
- Jazz / Blues / Funk
- Electronic / EDM / DJ
- Hip Hop / Rap
- Pop
- Reggae / Latin / World
- Classical

Rules:
1. Choose the most appropriate category or categories. You can return multiple if they apply.
2. If it is impossible to determine any of the categories based on the information provided, respond with: ["Other"].
3. Return only standard categories from the list above. Do not invent new ones.

Artist Name: ${artistName}
Venue: ${venue}
Event Description: ${this.truncate(description, 400)}

Respond with a JSON object:
{
  "genres": ["Category 1", "Category 2"]
}
Provide ONLY the JSON response.`;

    const parsedResult = await this.generateJson(prompt, {
      timeout: 30000,
      numPredict: 128,
      label: `genre classification for "${artistName}"`
    });
    if (!parsedResult || !Array.isArray(parsedResult.genres)) {
      return null;
    }

    const genres = this.sanitizeGenres(parsedResult.genres);
    if (genres.length > 0) {
      this.cache.genres[cacheKey] = genres;
      this.saveCache();
      return genres;
    }
    return null;
  }

  /**
   * Classify genres for many artists in batched Ollama calls, using persistent disk cache first.
   * Returns a map from input.key -> genres[].
   */
  async classifyGenresBatch(
    items: GenreClassificationInput[],
    batchSize: number = DEFAULT_GENRE_BATCH_SIZE
  ): Promise<Map<string, string[]>> {
    const results = new Map<string, string[]>();
    const uncached: GenreClassificationInput[] = [];

    for (const item of items) {
      const cached = this.cache.genres[item.key];
      if (cached && cached.length > 0) {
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
        numPredict: Math.max(512, batch.length * 48),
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

      console.log(`  - Batch ${batchNum}/${totalBatches}: classified ${batchResolved}/${batch.length} artists`);

      // Fallback individually for any missed items in the batch if Ollama is still healthy
      if (batchResolved === 0 && !this.disabledDueToErrors) {
        for (const item of batch) {
          if (this.disabledDueToErrors) break;
          const single = await this.classifyGenre(item.artistName, item.description, item.venue);
          if (single && single.length > 0) {
            results.set(item.key, single);
            this.cache.genres[item.key] = single;
          }
        }
        this.saveCache();
      }
    }

    return results;
  }

  private async generateJson(
    prompt: string,
    opts: { timeout: number; numPredict: number; label: string }
  ): Promise<any | null> {
    if (this.disabledDueToErrors || !this.model) return null;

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
      return axios.post(this.url, body, { timeout: opts.timeout });
    };

    try {
      let response;
      try {
        response = await sendRequest(this.supportsThinkParam);
      } catch (err: any) {
        // Older Ollama versions or some models may reject the `think` parameter with HTTP 400
        if (this.supportsThinkParam && err?.response?.status === 400) {
          console.log('LLM Matcher: Model/Ollama rejected `think: false`; retrying without `think` parameter.');
          this.supportsThinkParam = false;
          response = await sendRequest(false);
        } else {
          throw err;
        }
      }

      this.consecutiveTimeouts = 0;

      const rawResponse = response.data?.response || '';
      const cleanedJson = this.extractJsonString(rawResponse);
      return JSON.parse(cleanedJson);
    } catch (err: any) {
      const msg = err?.message || String(err);
      const isTimeout = err?.code === 'ECONNABORTED' || /timeout/i.test(msg);
      if (isTimeout) {
        this.consecutiveTimeouts++;
        if (this.consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
          this.disabledDueToErrors = true;
          console.warn(
            `LLM Matcher: Hit ${MAX_CONSECUTIVE_TIMEOUTS} consecutive timeouts. Disabling local LLM calls for the rest of this run.`
          );
        }
      }
      console.error(`LLM Matcher: Error during ${opts.label}:`, msg);
      return null;
    }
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

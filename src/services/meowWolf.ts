import axios from 'axios';
import * as cheerio from 'cheerio';
import { Concert } from '../types/concert';
import { mapWithConcurrency } from '../utils/concurrency';

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
};

export class MeowWolfService {
  private url = 'https://tickets.meowwolf.com/santa-fe/events/';

  /**
   * Fetch upcoming music concerts from Meow Wolf Santa Fe
   * @returns Array of Concert objects
   */
  async fetchConcerts(): Promise<Concert[]> {
    try {
      console.log('Fetching events from Meow Wolf...');
      const response = await axios.get(this.url, {
        headers: BROWSER_HEADERS,
        timeout: 15000
      });

      const events = this.extractEventsFromHtml(response.data);
      if (!events || events.length === 0) {
        console.warn('No events found on Meow Wolf Santa Fe events page.');
        return [];
      }

      const musicEvents = events.filter(event => event.category === 'Music' && Boolean(event.title));

      const concertGroups = await mapWithConcurrency(musicEvents, 5, async (event): Promise<Concert[]> => {
        const title = event.title;
        const artistsList: string[] = [];
        const cleanedHeadliner = this.cleanArtistName(title);
        if (cleanedHeadliner) {
          artistsList.push(cleanedHeadliner);
        }

        if (event.text?.supportingActs) {
          const supports = String(event.text.supportingActs).split(',');
          for (const support of supports) {
            const cleanedSupport = this.cleanArtistName(support.trim());
            if (cleanedSupport) {
              artistsList.push(cleanedSupport);
            }
          }
        }

        const date = event.startDateTime ? new Date(event.startDateTime) : new Date();
        const eventUrl = event.url
          ? `https://tickets.meowwolf.com/santa-fe/events/${event.url}/`
          : this.url;

        let description = event.text?.ariaLabel || undefined;
        if (event.url) {
          try {
            const detailResponse = await axios.get(eventUrl, {
              headers: BROWSER_HEADERS,
              timeout: 10000
            });
            const extractedDesc = this.extractDescriptionFromDetailHtml(detailResponse.data);
            if (extractedDesc) {
              description = extractedDesc;
            }
          } catch (err: any) {
            console.error(`Error fetching Meow Wolf detail page for ${event.url}:`, err.message);
          }
        }

        const artistImageUrl = event.image || undefined;

        return artistsList.map(artist => ({
          artist,
          venue: 'Meow Wolf',
          date,
          hasTime: true,
          ticketUrl: eventUrl,
          listingUrl: eventUrl,
          sourceEventId: event.id,
          sourceEventSlug: event.url || undefined,
          description,
          artistImageUrl,
          source: 'Meow Wolf'
        }));
      });

      const concerts = concertGroups.flat();
      console.log(`Found ${concerts.length} music artist entries from Meow Wolf`);
      return concerts;
    } catch (error: any) {
      console.error('Error fetching from Meow Wolf:', error?.message || error);
      return [];
    }
  }

  /**
   * Extract events array from Next.js App Router RSC payload (`self.__next_f`) or legacy `#__NEXT_DATA__`
   */
  private extractEventsFromHtml(html: string): any[] | null {
    const $ = cheerio.load(html);

    // 1. Legacy Pages Router fallback (#__NEXT_DATA__)
    const nextDataScript = $('#__NEXT_DATA__').html();
    if (nextDataScript) {
      try {
        const parsedData = JSON.parse(nextDataScript);
        const legacyEvents = parsedData.props?.pageProps?.events?.events;
        if (Array.isArray(legacyEvents)) {
          return legacyEvents;
        }
      } catch {
        // Fall through to App Router RSC extraction
      }
    }

    // 2. Next.js App Router RSC stream (`self.__next_f.push([1, ...])`)
    const rscStream = this.extractNextFStream($);
    if (!rscStream) return null;

    const marker = '"eventsData":[';
    const markerIdx = rscStream.indexOf(marker);
    if (markerIdx === -1) return null;

    const arrStart = rscStream.indexOf('[', markerIdx);
    const jsonArrayStr = this.extractBalancedJsonArray(rscStream, arrStart);
    if (!jsonArrayStr) return null;

    try {
      const parsed = JSON.parse(jsonArrayStr);
      return Array.isArray(parsed) ? parsed : null;
    } catch (err: any) {
      console.error('Failed to parse Meow Wolf RSC eventsData:', err.message);
      return null;
    }
  }

  /**
   * Extract event bio/description from a Meow Wolf detail page (App Router RSC or legacy `#__NEXT_DATA__`)
   */
  private extractDescriptionFromDetailHtml(html: string): string | undefined {
    const $ = cheerio.load(html);

    // 1. Legacy Pages Router fallback
    const detailNextDataScript = $('#__NEXT_DATA__').html();
    if (detailNextDataScript) {
      try {
        const detailParsed = JSON.parse(detailNextDataScript);
        const detailEventObj = detailParsed.props?.pageProps?.events?.events?.[0];
        if (detailEventObj?.description) {
          const bioText = cheerio.load(detailEventObj.description).text().replace(/\s+/g, ' ').trim();
          if (bioText) return bioText;
        }
      } catch {
        // Fall through to RSC
      }
    }

    // 2. Next.js App Router RSC stream
    const rscStream = this.extractNextFStream($);
    if (rscStream) {
      const descMatch = rscStream.match(/"description":"([^"]+)"/);
      if (descMatch) {
        const rawVal = descMatch[1];
        let rawDesc: string | null = null;
        if (rawVal.startsWith('$')) {
          const refId = rawVal.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const chunkRe = new RegExp(`(?:^|\\n)${refId}:T([0-9a-fA-F]+),`);
          const chunkMatch = rscStream.match(chunkRe);
          if (chunkMatch && chunkMatch.index !== undefined) {
            const byteLen = parseInt(chunkMatch[1], 16);
            const start = chunkMatch.index + chunkMatch[0].length;
            rawDesc = Buffer.from(rscStream.slice(start), 'utf8').subarray(0, byteLen).toString('utf8');
          }
        } else {
          try {
            rawDesc = JSON.parse(`"${rawVal}"`);
          } catch {
            rawDesc = rawVal;
          }
        }

        if (rawDesc) {
          const cleaned = cheerio.load(rawDesc).text().replace(/\s+/g, ' ').trim();
          if (cleaned) return cleaned;
        }
      }
    }

    // 3. Fallback to meta description
    const metaDesc = $('meta[name="description"]').attr('content')?.replace(/\s+/g, ' ').trim();
    return metaDesc || undefined;
  }

  private extractNextFStream($: cheerio.CheerioAPI): string {
    let full = '';
    $('script').each((_, el) => {
      const txt = $(el).html() || '';
      const match = txt.match(/self\.__next_f\.push\(\[1,([\s\S]*)\]\)/);
      if (match) {
        try {
          const decoded = JSON.parse(match[1]);
          if (typeof decoded === 'string') {
            full += decoded;
          }
        } catch {
          // Ignore non-JSON chunks
        }
      }
    });
    return full;
  }

  private extractBalancedJsonArray(text: string, arrStart: number): string | null {
    if (arrStart < 0 || text[arrStart] !== '[') return null;
    let depth = 0;
    let inStr = false;
    let escaped = false;

    for (let i = arrStart; i < text.length; i++) {
      const ch = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (!inStr) {
        if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) {
            return text.slice(arrStart, i + 1);
          }
        }
      }
    }
    return null;
  }

  /**
   * Clean up event title or supporting act to get artist name
   */
  private cleanArtistName(title: string): string {
    let name = title.trim();

    // Remove common tour suffixes/patterns (e.g. "Artist - Something Tour 2027", "Artist: The ... Tour", "Artist US TOUR 2027")
    name = name.replace(/\s+-\s+[^-]*\bTour\b.*$/i, '');
    name = name.replace(/\s*:\s*[^:]*\bTour\b.*$/i, '');
    name = name.replace(/\s+(?:US|North American|World)?\s*Tour(?:\s+\d{4})?\s*$/i, '');
    name = name.replace(/\s*\(DJ\s+Set\)\s*$/i, '');
    name = name.replace(/\s+DJ\s+Set\s*$/i, '');
    name = name.replace(/\s*featuring\s+.*$/i, '');

    return name.trim();
  }
}

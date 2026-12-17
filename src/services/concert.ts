import axios from 'axios';
import {
  CitySparkEvent,
  CitySparkEventsRequest,
  CitySparkEventsResponse
} from '../types/event';
import { Concert } from '../types/concert';

const CITYSPARK_API_URL = 'https://portal.cityspark.com/api/events/GetEvents/SFReporter';
const CITYSPARK_PPID = 9740;
const CITYSPARK_MUSIC_TAG_ID = 17;
const SANTA_FE_LAT = 35.6869752;
const SANTA_FE_LNG = -105.937799;
const DEFAULT_DISTANCE_MILES = 25;
const PAGE_SIZE = 25;
const MAX_PAGES = 100;
const DEFAULT_MONTHS_AHEAD = 6;

const CITYSPARK_TAG_TO_GENRE: Record<number, string> = {
  85: 'Classical', // Classical
  99: 'Classical', // Opera
  104: 'Classical', // Choral
  941: 'Classical', // Chamber Music
  86: 'Folk / Country / Bluegrass', // Country
  94: 'Folk / Country / Bluegrass', // Folk & Traditional
  102: 'Folk / Country / Bluegrass', // Acoustic
  87: 'Jazz / Blues / Funk', // Jazz
  95: 'Jazz / Blues / Funk', // R&B and Soul
  89: 'Electronic / EDM / DJ', // Electronic
  92: 'Hip Hop / Rap', // Hip Hop & Rap
  93: 'Reggae / Latin / World', // Latin
  98: 'Reggae / Latin / World', // World Music
  96: 'Rock / Alternative' // Rock
};

const CITYSPARK_HEADERS = {
  Accept: '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Content-Type': 'application/json',
  Origin: 'https://sfreporter.com',
  Referer: 'https://sfreporter.com/',
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
};

export class ConcertService {
  private apiUrl = CITYSPARK_API_URL;

  /**
   * Fetch a single page of upcoming music artists from Santa Fe Reporter (CitySpark) API
   * @param page 1-based page number to fetch
   * @returns Array of cleaned artist names
   */
  async fetchMusicEvents(page: number = 1): Promise<string[]> {
    try {
      const skip = Math.max(0, (page - 1) * PAGE_SIZE);
      const now = new Date();
      const events = await this.fetchEventsPage(skip, now, null);

      return events
        .map(event => this.cleanArtistName(event.Name || ''))
        .filter(name => name.length > 0);
    } catch (error) {
      console.error('Error fetching concert data:', error);
      throw error;
    }
  }

  /**
   * Fetch all upcoming music artists across paginated CitySpark results
   * @returns Deduplicated array of music artist names
   */
  async fetchAllMusicArtists(): Promise<string[]> {
    try {
      const events = await this.fetchAllMusicEventRecords();
      const artists = events
        .map(event => this.cleanArtistName(event.Name || ''))
        .filter(name => name.length > 0);

      return [...new Set(artists)];
    } catch (error) {
      console.error('Error fetching all music artists:', error);
      throw error;
    }
  }

  /**
   * Fetch all upcoming music events with full details (Concert objects)
   * @param monthsAhead Optional number of months ahead to include (defaults to 6; pass null for no date cutoff)
   * @returns Array of Concert objects
   */
  async fetchAllConcerts(monthsAhead: number | null = DEFAULT_MONTHS_AHEAD): Promise<Concert[]> {
    try {
      const events = await this.fetchAllMusicEventRecords(monthsAhead);
      const concerts: Concert[] = [];

      for (const event of events) {
        const rawName = (event.Name || '').trim();
        if (!rawName) continue;

        const cleanedName = this.cleanArtistName(rawName);
        if (!cleanedName) continue;

        const artistImageUrl =
          event.LargeImg ||
          event.MediumImg ||
          event.SmallImg ||
          (event.Images && event.Images.length > 0 ? event.Images[0].url : undefined) ||
          undefined;

        const ticketUrl = event.TicketUrl?.trim() || undefined;
        const listingUrl =
          event.PrimaryUrl?.trim() ||
          (event.Links && event.Links.length > 0 ? event.Links[0].url?.trim() : undefined) ||
          undefined;

        const genres = this.mapCitySparkGenres(event.Tags);

        concerts.push({
          artist: cleanedName,
          venue: event.Venue?.trim() || 'Unknown Venue',
          date: this.parseEventDate(event),
          hasTime: !event.AllDay && event.HasTime !== false,
          ticketUrl,
          listingUrl,
          sourceEventId: event.PId || undefined,
          sourceEventSlug: this.buildEventSlug(rawName),
          description: (event.Description || event.Summary || '').trim() || undefined,
          artistImageUrl,
          ...(genres.length > 0 ? { genres } : {}),
          source: 'Santa Fe Reporter'
        });
      }

      console.log(`Found ${concerts.length} music events from Santa Fe Reporter`);
      return concerts;
    } catch (error) {
      console.error('Error fetching all concerts from ConcertService:', error);
      return [];
    }
  }

  /**
   * Paginate through CitySpark Music events up to the optional cutoff date
   */
  async fetchAllMusicEventRecords(monthsAhead: number | null = DEFAULT_MONTHS_AHEAD): Promise<CitySparkEvent[]> {
    const startDate = new Date();
    let endDate: Date | null = null;
    if (monthsAhead !== null) {
      endDate = new Date(startDate);
      endDate.setMonth(endDate.getMonth() + monthsAhead);
    }

    const allEvents: CitySparkEvent[] = [];
    const seenKeys = new Set<string>();
    let skip = 0;

    for (let page = 0; page < MAX_PAGES; page++) {
      let pageEvents: CitySparkEvent[];
      try {
        pageEvents = await this.fetchEventsPage(skip, startDate, endDate);
      } catch (err: any) {
        console.error(`Error fetching ConcertService page ${page + 1} (skip=${skip}):`, err.message);
        break;
      }

      if (pageEvents.length === 0) {
        break;
      }

      let passedCutoff = false;
      for (const event of pageEvents) {
        const eventDate = this.parseEventDate(event);
        if (endDate && eventDate > endDate) {
          passedCutoff = true;
          continue;
        }

        const dedupKey = `${event.PId}_${event.StartUTC || event.DateStart}`;
        if (!seenKeys.has(dedupKey)) {
          seenKeys.add(dedupKey);
          allEvents.push(event);
        }
      }

      skip += pageEvents.length;

      if (passedCutoff || pageEvents.length < PAGE_SIZE) {
        break;
      }
    }

    return allEvents;
  }

  private async fetchEventsPage(
    skip: number,
    startDate: Date,
    endDate: Date | null
  ): Promise<CitySparkEvent[]> {
    const payload: CitySparkEventsRequest = {
      ppid: CITYSPARK_PPID,
      start: this.formatSantaFeDateTime(startDate, '00:00'),
      end: endDate ? this.formatSantaFeDateTime(endDate, '23:59') : null,
      labels: [],
      pick: false,
      tps: null,
      sparks: false,
      sort: 'Time',
      category: [CITYSPARK_MUSIC_TAG_ID],
      distance: DEFAULT_DISTANCE_MILES,
      lat: SANTA_FE_LAT,
      lng: SANTA_FE_LNG,
      search: '',
      skip,
      defFilter: 'all'
    };

    const response = await axios.post<CitySparkEventsResponse>(this.apiUrl, payload, {
      headers: CITYSPARK_HEADERS,
      timeout: 15000
    });

    if (!response.data?.Success) {
      throw new Error(response.data?.ErrorMessage || 'CitySpark API returned Success=false');
    }

    return Array.isArray(response.data.Value) ? response.data.Value : [];
  }

  private formatSantaFeDateTime(date: Date, time: string): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Denver',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(date);

    const year = parts.find(p => p.type === 'year')?.value;
    const month = parts.find(p => p.type === 'month')?.value;
    const day = parts.find(p => p.type === 'day')?.value;
    return `${year}-${month}-${day}T${time}`;
  }

  private parseEventDate(event: CitySparkEvent): Date {
    if (event.StartUTC) {
      return new Date(event.StartUTC);
    }
    // DateStart is local Santa Fe time with a trailing 'Z' in CitySpark responses
    return new Date(event.DateStart.replace(/Z$/, ''));
  }

  private buildEventSlug(eventName: string): string {
    return encodeURIComponent(eventName.toLowerCase().replace(/\W+/g, '-'));
  }

  private mapCitySparkGenres(tags: number[] | null | undefined): string[] {
    if (!Array.isArray(tags) || tags.length === 0) return [];
    const genres = new Set<string>();
    for (const tagId of tags) {
      const mapped = CITYSPARK_TAG_TO_GENRE[tagId];
      if (mapped) {
        genres.add(mapped);
      }
    }
    return [...genres];
  }

  /**
   * Clean artist name from event title
   * @param eventName Raw event name
   * @returns Cleaned artist name
   */
  private cleanArtistName(eventName: string): string {
    // If the name contains a colon, the text on the left is likely event details/category, not the band
    let name = eventName.trim();
    if (name.includes(':')) {
      const parts = name.split(':');
      const rightPart = parts.slice(1).join(':').trim();
      if (rightPart.length > 0) {
        name = rightPart;
      }
    }

    // Common patterns to remove: "Live Music:", "Concert:", etc.
    const prefixesToRemove = [
      /^Live Music:\s*/i,
      /^Concert:\s*/i,
      /^Music:\s*/i,
      /^Performance by\s*/i,
      /^featuring\s*/i,
      /^Featuring\s*/i,
      /^TGIF Music Series:\s*/i,
      /^Summer Sunday ft\s*/i,
      /^Boxcar Live Presents:\s*/i,
      /^Mama Mañana Showcase:\s*/i
    ];

    for (const prefix of prefixesToRemove) {
      name = name.replace(prefix, '');
    }

    // Remove text in parentheses (often genre descriptions)
    name = name.replace(/\s*\([^)]*\)/g, '');

    // Remove "at [venue]" patterns
    name = name.replace(/\s*at\s+.*$/i, '');

    // Handle multiple artists in the same title
    const artistSeparators = [' and ', ' & ', ' w/ '];
    const specialCases = ['Caleb & Company'];

    for (const separator of artistSeparators) {
      if (name.includes(separator) && !specialCases.some(sc => name.includes(sc))) {
        name = name.split(separator)[0];
        break;
      }
    }

    // Remove extra spaces
    name = name.trim();

    return name;
  }
}

import { ConcertService } from './concert';
import { SpotifyService } from './spotify';
import { JamBaseService } from './jambase';
import { SongkickService } from './songkick';
import { HotelGlorietaService } from './hotelGlorieta';
import { MeowWolfService } from './meowWolf';
import { ElReyCourtService } from './elReyCourt';
import { TheMysticService } from './theMystic';
import { Lensic360Service } from './lensic360';
import {
  LlmMatcher,
  GenreClassificationInput,
  VerifyMatchInput,
  ExtractArtistsInput
} from './llmMatcher';
import { Concert } from '../types/concert';
import * as fs from 'fs';
import * as path from 'path';

export class PlaylistUpdater {
  private concertService: ConcertService;
  private jambaseService: JamBaseService;
  private songkickService: SongkickService;
  private hotelGlorietaService: HotelGlorietaService;
  private meowWolfService: MeowWolfService;
  private elReyCourtService: ElReyCourtService;
  private theMysticService: TheMysticService;
  private lensic360Service: Lensic360Service;
  private spotifyService: SpotifyService;
  private llmMatcher: LlmMatcher;
  
  constructor(playlistId: string) {
    this.concertService = new ConcertService();
    this.jambaseService = new JamBaseService();
    this.songkickService = new SongkickService();
    this.hotelGlorietaService = new HotelGlorietaService();
    this.meowWolfService = new MeowWolfService();
    this.elReyCourtService = new ElReyCourtService();
    this.theMysticService = new TheMysticService();
    this.lensic360Service = new Lensic360Service();
    this.spotifyService = new SpotifyService(playlistId);
    this.llmMatcher = new LlmMatcher();
  }
  
  /**
   * Initialize services
   */
  async initialize(): Promise<void> {
    await this.spotifyService.initialize();
  }
  
  /**
   * Update the playlist with songs from upcoming concert artists
   */
  async updatePlaylist(): Promise<void> {
    try {
      const mappings = this.loadArtistMappings();
      // Fetch structured concerts from all sources in parallel
      console.log('Fetching upcoming music events from all sources in parallel...');
      const [
        sfReporterConcerts,
        songkickConcerts,
        hotelGlorietaConcerts,
        meowWolfConcerts,
        elReyCourtConcerts,
        theMysticConcerts,
        lensic360Concerts
      ] = await Promise.all([
        this.concertService.fetchAllConcerts(),
        this.songkickService.fetchConcerts(),
        this.hotelGlorietaService.fetchConcerts(),
        this.meowWolfService.fetchConcerts(),
        this.elReyCourtService.fetchConcerts(),
        this.theMysticService.fetchConcerts(),
        this.lensic360Service.fetchConcerts()
      ]);
      
      // Combine all concerts
      const allConcerts = [
        ...sfReporterConcerts,
        ...songkickConcerts,
        ...hotelGlorietaConcerts,
        ...meowWolfConcerts,
        ...elReyCourtConcerts,
        ...theMysticConcerts,
        ...lensic360Concerts
      ];
      
      // Standardize venue names
      const standardizedConcerts = allConcerts.map(c => ({
        ...c,
        venue: this.standardizeVenue(c.venue)
      }));
      
      // Filter out non-artist events
      const validConcerts = standardizedConcerts.filter(c => this.isArtist(c.artist));
      
      // Extract and deduplicate artist names for Spotify search
      const allArtists = this.deduplicateArtists(validConcerts.map(c => c.artist));
      
      if (allArtists.length === 0) {
        console.log('No music events found');
        return;
      }
      
      console.log(`Found ${allArtists.length} unique artists across all sources`);
      
      let addedArtists = 0;
      let trackIds: string[] = [];
      let unknownArtists: string[] = [];

      type SpotifyArtist = {
        id: string;
        name: string;
        popularity: number;
        imageUrl?: string;
        genres?: string[];
      };

      interface ArtistState {
        artist: string;
        venue: string;
        description: string;
        skippedByMapping: boolean;
        fromManualMapping: boolean;
        artistResult: SpotifyArtist | null;
        splitArtists: string[];
      }

      // Phase 1: Search Spotify for all unique primary artists
      const artistStates: ArtistState[] = [];
      const primaryVerifyQueue: VerifyMatchInput[] = [];

      for (const artist of allArtists) {
        const associateConcert = validConcerts.find(
          c => c.artist.toLowerCase().trim() === artist.toLowerCase().trim()
        );
        const venue = associateConcert ? associateConcert.venue : '';
        const description = associateConcert?.description || '';
        const mapping = this.checkArtistMapping(artist, mappings);

        if (mapping?.shouldSkip) {
          console.log(`Mapped to skip: "${artist}". Skipping Spotify search.`);
          unknownArtists.push(artist);
          artistStates.push({
            artist,
            venue,
            description,
            skippedByMapping: true,
            fromManualMapping: true,
            artistResult: null,
            splitArtists: []
          });
          continue;
        }

        let artistResult: SpotifyArtist | null = null;
        if (mapping?.id) {
          console.log(`Found manual mapping for "${artist}" -> Spotify ID: ${mapping.id}`);
          artistResult = await this.spotifyService.getArtistById(mapping.id);
        } else {
          artistResult = await this.spotifyService.searchArtist(artist);
          if (!artistResult) {
            const cleanedArtist = this.cleanArtist(artist);
            if (cleanedArtist !== artist) {
              artistResult = await this.spotifyService.searchArtist(cleanedArtist);
            }
          }
          if (artistResult && this.isSmallVenue(venue)) {
            const topTrackNames = await this.spotifyService.getArtistTopTrackNames(artistResult.id, 3);
            primaryVerifyQueue.push({
              key: `primary:${artistStates.length}`,
              artistName: artist,
              venue,
              eventDescription: description,
              spotifyArtistName: artistResult.name,
              spotifyGenres: artistResult.genres || [],
              spotifyPopularity: artistResult.popularity,
              topTrackNames
            });
          }
        }

        artistStates.push({
          artist,
          venue,
          description,
          skippedByMapping: false,
          fromManualMapping: Boolean(mapping),
          artistResult,
          splitArtists: []
        });
      }

      // Phase 2: Batch-verify primary small-venue Spotify matches with LLM
      if (primaryVerifyQueue.length > 0) {
        const verifyResults = await this.llmMatcher.verifyMatchesBatch(primaryVerifyQueue);
        for (const item of primaryVerifyQueue) {
          const idx = parseInt(item.key.replace('primary:', ''), 10);
          const state = artistStates[idx];
          const llmMatch = verifyResults.get(item.key) || null;
          const isValid = this.applyMatchDecision(item, llmMatch);
          if (!isValid) {
            state.artistResult = null;
          }
        }
      }

      // Phase 3: Split unmatched artists by separators, then batch-extract from descriptions with LLM
      const extractQueue: ExtractArtistsInput[] = [];
      for (let i = 0; i < artistStates.length; i++) {
        const state = artistStates[i];
        if (state.skippedByMapping || state.artistResult) continue;

        const splitArtists = this.splitCombinedArtists(state.artist);
        if (splitArtists.length > 1) {
          state.splitArtists = splitArtists;
        } else if (state.description.trim().length > 15) {
          extractQueue.push({
            key: `extract:${i}`,
            eventName: state.artist,
            description: state.description
          });
        }
      }

      if (extractQueue.length > 0) {
        const extractedMap = await this.llmMatcher.extractArtistsBatch(extractQueue);
        for (const item of extractQueue) {
          const idx = parseInt(item.key.replace('extract:', ''), 10);
          const extracted = extractedMap.get(item.key);
          if (extracted && extracted.length > 0) {
            artistStates[idx].splitArtists = extracted;
          }
        }
      }

      // Phase 4: Search Spotify for all split/extracted sub-artists and batch-verify small-venue matches
      interface SubArtistState {
        parentIdx: number;
        name: string;
        skippedByMapping: boolean;
        artistResult: SpotifyArtist | null;
      }

      const subArtistStatesByParent = new Map<number, SubArtistState[]>();
      const subVerifyQueue: VerifyMatchInput[] = [];

      for (let i = 0; i < artistStates.length; i++) {
        const state = artistStates[i];
        if (state.skippedByMapping || state.artistResult) continue;

        const hasDistinctSubArtists =
          state.splitArtists.length > 1 ||
          (state.splitArtists.length === 1 &&
            state.splitArtists[0].toLowerCase().trim() !== state.artist.toLowerCase().trim());

        if (!hasDistinctSubArtists) continue;

        const subs: SubArtistState[] = [];
        for (let j = 0; j < state.splitArtists.length; j++) {
          const subArtist = state.splitArtists[j];
          const subMapping = this.checkArtistMapping(subArtist, mappings);

          if (subMapping?.shouldSkip) {
            unknownArtists.push(subArtist);
            subs.push({ parentIdx: i, name: subArtist, skippedByMapping: true, artistResult: null });
            continue;
          }

          let subArtistResult: SpotifyArtist | null = null;
          if (subMapping?.id) {
            subArtistResult = await this.spotifyService.getArtistById(subMapping.id);
          } else {
            const subCleaned = this.cleanArtist(subArtist);
            subArtistResult = await this.spotifyService.searchArtist(subCleaned);
            if (subArtistResult && this.isSmallVenue(state.venue)) {
              const topTrackNames = await this.spotifyService.getArtistTopTrackNames(subArtistResult.id, 3);
              subVerifyQueue.push({
                key: `sub:${i}:${j}`,
                artistName: subArtist,
                venue: state.venue,
                eventDescription: state.description,
                spotifyArtistName: subArtistResult.name,
                spotifyGenres: subArtistResult.genres || [],
                spotifyPopularity: subArtistResult.popularity,
                topTrackNames
              });
            }
          }

          subs.push({ parentIdx: i, name: subArtist, skippedByMapping: false, artistResult: subArtistResult });
        }
        subArtistStatesByParent.set(i, subs);
      }

      if (subVerifyQueue.length > 0) {
        const subVerifyResults = await this.llmMatcher.verifyMatchesBatch(subVerifyQueue);
        for (const item of subVerifyQueue) {
          const [, parentIdxStr, subIdxStr] = item.key.split(':');
          const subs = subArtistStatesByParent.get(parseInt(parentIdxStr, 10));
          const subState = subs?.[parseInt(subIdxStr, 10)];
          if (!subState) continue;

          const llmMatch = subVerifyResults.get(item.key) || null;
          const isValid = this.applyMatchDecision(item, llmMatch);
          if (!isValid) {
            subState.artistResult = null;
          }
        }
      }

      // Phase 5: Attach verified Spotify tracks, images, genres, and subArtists to concerts
      for (let i = 0; i < artistStates.length; i++) {
        const state = artistStates[i];
        if (state.skippedByMapping) continue;

        if (state.artistResult) {
          const artistId = state.artistResult.id;
          const imageUrl = state.artistResult.imageUrl;
          const topTracks = await this.spotifyService.getArtistTopTracks(artistId, 3);
          if (topTracks.length === 0) {
            continue;
          }

          trackIds = [...trackIds, ...topTracks];
          addedArtists++;

          validConcerts.forEach(c => {
            if (c.artist.toLowerCase().trim() === state.artist.toLowerCase().trim()) {
              c.trackIds = topTracks;
              c.spotifyId = artistId;
              if (imageUrl && !c.artistImageUrl) c.artistImageUrl = imageUrl;
              if (state.artistResult?.genres && state.artistResult.genres.length > 0) {
                c.genres = state.artistResult.genres;
              }
            }
          });
          continue;
        }

        const subs = subArtistStatesByParent.get(i);
        if (subs && subs.length > 0) {
          const subArtistsList: any[] = [];
          for (const sub of subs) {
            if (sub.skippedByMapping) {
              subArtistsList.push({ name: sub.name, spotifyId: undefined });
              continue;
            }

            const subArtistId = sub.artistResult?.id || null;
            const subImageUrl = sub.artistResult?.imageUrl;
            const subGenres = sub.artistResult?.genres || [];
            let subTracks: string[] = [];

            if (subArtistId) {
              const topTracks = await this.spotifyService.getArtistTopTracks(subArtistId, 3);
              if (topTracks.length > 0) {
                subTracks = topTracks;
                trackIds = [...trackIds, ...topTracks];
                addedArtists++;

                validConcerts.forEach(c => {
                  if (c.artist.toLowerCase().trim() === state.artist.toLowerCase().trim()) {
                    if (!c.trackIds) c.trackIds = [];
                    c.trackIds = [...c.trackIds, ...topTracks];
                    if (subImageUrl && !c.artistImageUrl) c.artistImageUrl = subImageUrl;
                    if (subGenres.length > 0) {
                      if (!c.genres) c.genres = [];
                      c.genres = [...new Set([...c.genres, ...subGenres])];
                    }
                  }
                });
              }
            } else {
              unknownArtists.push(sub.name);
            }

            subArtistsList.push({
              name: sub.name,
              spotifyId: subArtistId || undefined,
              artistImageUrl: subImageUrl || undefined,
              genres: subGenres.length > 0 ? subGenres : undefined,
              trackIds: subTracks.length > 0 ? subTracks : undefined
            });
          }

          validConcerts.forEach(c => {
            if (c.artist.toLowerCase().trim() === state.artist.toLowerCase().trim()) {
              c.subArtists = subArtistsList;
            }
          });
        } else {
          unknownArtists.push(state.artist);
        }
      }

      // Classify missing genres using batched LLM calls (with persistent disk cache)
      console.log('Classifying missing genres using batched LLM calls...');
      const uniqueToClassify = new Map<string, GenreClassificationInput>();

      for (const concert of validConcerts) {
        if (!concert.genres || concert.genres.length === 0) {
          const artistName = concert.artist.trim();
          const description = (concert.description || '').trim();
          if (description.length > 15) {
            const cacheKey = artistName.toLowerCase();
            const existing = uniqueToClassify.get(cacheKey);
            // Keep the richest description for each unique artist
            if (!existing || description.length > existing.description.length) {
              uniqueToClassify.set(cacheKey, {
                key: cacheKey,
                artistName,
                venue: concert.venue,
                description
              });
            }
          }
        }
      }

      const genreMap = await this.llmMatcher.classifyGenresBatch([...uniqueToClassify.values()]);
      let classifiedCount = 0;

      for (const concert of validConcerts) {
        if (!concert.genres || concert.genres.length === 0) {
          const cacheKey = concert.artist.trim().toLowerCase();
          const classified = genreMap.get(cacheKey);
          if (classified && classified.length > 0) {
            concert.genres = classified;
            classifiedCount++;
          }
        }
      }
      console.log(
        `Successfully applied genres to ${classifiedCount} concerts (${genreMap.size}/${uniqueToClassify.size} unique artists resolved).`
      );
      this.llmMatcher.logUsageSummary();

      // Write to JSON for the website (now including all resolved Spotify track IDs)
      console.log(`Writing ${validConcerts.length} concerts to docs/concerts.json...`);
      this.writeConcertsToJSON(validConcerts);

      // Clear existing playlist
      console.log('Clearing existing playlist...');
      await this.spotifyService.clearPlaylist();
      
      // Add all unique tracks to playlist
      const uniqueTrackIds = [...new Set(trackIds)];
      if (uniqueTrackIds.length > 0) {
        console.log(`Adding ${uniqueTrackIds.length} unique tracks to playlist...`);
        const success = await this.spotifyService.addTracksToPlaylist(uniqueTrackIds);
        
        if (success) {
          console.log(`Successfully updated playlist with ${uniqueTrackIds.length} tracks from ${addedArtists} artists`);
          console.log('Unknown artists:', `${unknownArtists.join('\n')}`);
        } else {
          console.error('Failed to update playlist');
        }
      } else {
        console.log('No tracks found for any artists');
      }
    } catch (error) {
      console.error('Error updating playlist:', error);
      throw error;
    }
  }
  
  /**
   * Get playlist details
   */
  async getPlaylistDetails() {
    return this.spotifyService.getPlaylistDetails();
  }
  
  /**
   * Deduplicate artist names with case-insensitive comparison
   * @param artists Array of artist names that may contain duplicates
   * @returns Deduplicated array of artist names
   */
  /**
   * Check if a name represents a real music artist, filtering out generic event names
   */
  private isArtist(name: string): boolean {
    const lower = name.toLowerCase().trim();
    if (!lower) return false;

    // List of blacklisted substrings or exact matches
    const blacklistPatterns = [
      /open mic/i,
      /karaoke/i,
      /singles mingle/i,
      /listening party/i,
      /family-friendly.*rave/i,
      /season finale/i,
      /music series/i,
      /summer scene/i,
      /summer sundaze/i,
      /summer series/i,
      /pride concert/i,
      /father's day concert/i,
      /songwriters? circle/i,
      /songwriters? showcase/i,
      /pool party/i,
      /splashdance/i,
      /swim pass/i,
      /pool pass/i,
      /yoga/i,
    ];

    for (const pattern of blacklistPatterns) {
      if (pattern.test(lower)) {
        return false;
      }
    }

    return true;
  }



  private deduplicateArtists(artists: string[]): string[] {
    const seen = new Set<string>();
    const deduplicated: string[] = [];
    
    for (const artist of artists) {
      const lowerCaseArtist = artist.toLowerCase().trim();
      if (!seen.has(lowerCaseArtist) && lowerCaseArtist && this.isArtist(artist)) {
        seen.add(lowerCaseArtist);
        deduplicated.push(artist);
      }
    }
    
    return deduplicated;
  }

  /**
   * Clean up artist name by removing prefixes
   * @param artist Original artist name
   * @returns Cleaned artist name
   */
  private cleanArtist(artist: string): string {
    // TODO: Update this list with actual prefixes to be removed
    const prefixesToRemove = [
      'Lensic 360 Presents: ',
      'Aprés Music Series: ',
      'Patio Music Series: ',
      'Santa Fe Summer Scene: ',
      'An Evening with... ',
      'TGIF Music Series: ',
      'Summer Sunday ft ',
      'Boxcar Live Presents: ',
      'Mama Mañana Showcase: ',
    ];

    let cleanedArtist = artist.trim();
    for (const prefix of prefixesToRemove) {
      if (cleanedArtist.toLowerCase().startsWith(prefix.toLowerCase())) {
        cleanedArtist = cleanedArtist.slice(prefix.length).trim();
        break;
      }
    }
    
    return cleanedArtist;
  }

  /**
   * Standardize venue names across all sources
   */
  private standardizeVenue(venue: string): string {
    const name = venue.trim();
    const lower = name.toLowerCase();
    
    if (lower.includes('meow wolf')) {
      return 'Meow Wolf';
    }
    
    if (
      lower.includes('glorieta') || 
      lower.includes('marigold room') || 
      lower.includes('lady duff')
    ) {
      return 'Hotel Glorieta';
    }
    
    // Santa Fe Brewing / The Bridge
    if (
      lower.includes('santa fe brewing') || 
      lower.includes('sf brewing') ||
      lower.includes('the bridge')
    ) {
      return 'The Bridge at Santa Fe Brewing Co.';
    }
    
    // El Rey Court / La Reina
    if (
      lower.includes('el rey') || 
      lower.includes('la reina')
    ) {
      return 'El Rey Court';
    }
    
    // Reunity Farms / Reunity Resources
    if (
      lower.includes('reunity')
    ) {
      return 'Reunity Resources';
    }
    
    // Railyard Plaza / Santa Fe Railyard Plaza
    if (
      lower.includes('railyard')
    ) {
      return 'Santa Fe Railyard Plaza';
    }
    
    // Santa Fe Plaza / THE PLAZA
    if (
      lower.includes('plaza')
    ) {
      return 'Santa Fe Plaza';
    }
    
    // Buffalo Thunder
    if (
      lower.includes('buffalo thunder')
    ) {
      return 'Buffalo Thunder Resort & Casino';
    }
    
    if (
      lower.includes('evangelo')
    ) {
      return "Evangelo's";
    }
    
    // The Mystic
    if (
      lower.includes('mystic')
    ) {
      return 'The Mystic';
    }
    
    return name;
  }

  /**
   * Write concerts list to a JSON file for the website
   */
  private writeConcertsToJSON(concerts: Concert[]): void {
    try {
      const docsDir = path.join(process.cwd(), 'docs');
      if (!fs.existsSync(docsDir)) {
        fs.mkdirSync(docsDir, { recursive: true });
      }
      const outputPath = path.join(docsDir, 'concerts.json');
      fs.writeFileSync(outputPath, JSON.stringify(concerts, null, 2), 'utf8');
      console.log(`Successfully wrote concerts JSON to: ${outputPath}`);
    } catch (error) {
      console.error('Error writing concerts JSON file:', error);
    }
  }

  /**
   * Load manual artist mappings from artist_mappings.json if present
   */
  private loadArtistMappings(): Record<string, string | null> {
    try {
      const mappingsPath = path.join(process.cwd(), 'artist_mappings.json');
      if (fs.existsSync(mappingsPath)) {
        return JSON.parse(fs.readFileSync(mappingsPath, 'utf8'));
      }
    } catch (err) {
      console.error('Error loading artist mappings:', err);
    }
    return {};
  }

  /**
   * Check if a manual mapping exists for the artist
   */
  private checkArtistMapping(artistName: string, mappings: Record<string, string | null>): { id: string | null, shouldSkip: boolean } | null {
    const key = artistName.trim().toLowerCase();
    for (const [mk, mv] of Object.entries(mappings)) {
      if (mk.trim().toLowerCase() === key) {
        if (mv === null || mv === 'null') {
          return { id: null, shouldSkip: true };
        }
        return { id: mv, shouldSkip: false };
      }
    }
    return null;
  }

  private splitCombinedArtists(artist: string): string[] {
    const separators = [
      /\s+\/\/\s+/,
      /\s+\/\s+/,
      /\s+w\/\s+/i,
      /\s+with\s+/i,
      /\s+feat\.?\s+/i,
      /\s+ft\.?\s+/i,
      /\s+and\s+/i,
      /\s+&\s+/,
      /\s+\+\s+/
    ];

    const collectiveNouns = [
      'the', 'company', 'co', 'co.', 'sons', 'friends', 'band', 'orchestra',
      'family', 'associates', 'crew', 'gang', 'trio', 'quartet', 'quintet',
      'group', 'collective', 'ensemble', 'players', 'singers', 'chorus',
      'boys', 'girls', 'brothers', 'sisters', 'his', 'her', 'their'
    ];

    for (const separator of separators) {
      if (!separator.test(artist)) continue;

      if (separator.source.includes('and') || separator.source.includes('&') || separator.source.includes('\\+')) {
        const parts = artist.split(separator);
        if (parts.length > 1) {
          const rightSide = parts[1].trim().toLowerCase();
          const isCollective = collectiveNouns.some(word => {
            if (word === 'the' || word === 'his' || word === 'her' || word === 'their') {
              return rightSide.startsWith(word + ' ') || rightSide.startsWith(word + '\t');
            }
            return (
              rightSide === word ||
              rightSide.startsWith(word + ' ') ||
              rightSide.endsWith(' ' + word) ||
              rightSide.includes(' ' + word + ' ')
            );
          });
          if (isCollective) {
            continue;
          }
        }
      }

      return artist
        .split(separator)
        .map(s => s.trim())
        .filter(s => s.length > 0);
    }

    return [];
  }

  private applyMatchDecision(
    item: VerifyMatchInput,
    llmMatch: { match: boolean; reason: string } | null
  ): boolean {
    if (llmMatch !== null) {
      if (llmMatch.match === false) {
        console.log(
          `  [LLM Matcher] Rejected match: "${item.artistName}" vs Spotify "${item.spotifyArtistName}" (Popularity: ${item.spotifyPopularity}). Reason: ${llmMatch.reason}`
        );
        return false;
      }
      console.log(
        `  [LLM Matcher] Confirmed match: "${item.artistName}" vs Spotify "${item.spotifyArtistName}". Reason: ${llmMatch.reason}`
      );
      return true;
    }

    if (item.spotifyPopularity > 40) {
      console.warn(
        `\n[WARNING] Suspicious Spotify match for local artist "${item.artistName}" at small venue "${item.venue}".\n` +
          `          Matched Spotify Artist: "${item.spotifyArtistName}" (Popularity: ${item.spotifyPopularity}).\n` +
          `          If this is incorrect, please override it in artist_mappings.json by setting "${item.artistName}": null\n`
      );
    }

    return true;
  }

  private isSmallVenue(venue: string): boolean {
    const majorTouringVenues = [
      'lensic',
      'santa fe opera',
      'meow wolf',
      'the bridge at santa fe brewing',
      'santa fe brewing',
      'buffalo thunder',
      'santa fe plaza',
      'santa fe railyard plaza',
      'tumbleroot'
    ];
    const venueLower = (venue || '').toLowerCase();
    return !majorTouringVenues.some(mv => venueLower.includes(mv));
  }

  /**
   * Validate a Spotify search match using popularity and venue heuristics to catch mismatches.
   * If a local LLM is available, it is queried to confirm the match.
   * @returns Whether the match is considered valid
   */
  private async validateSpotifyMatch(
    artistName: string,
    matchedArtistName: string,
    popularity: number,
    venue: string,
    description: string,
    genres: string[],
    topTrackNames: string[]
  ): Promise<boolean> {
    if (!this.isSmallVenue(venue)) return true;
    
    const llmMatch = await this.llmMatcher.verifyMatch({
      artistName,
      venue,
      eventDescription: description,
      spotifyArtistName: matchedArtistName,
      spotifyGenres: genres,
      spotifyPopularity: popularity,
      topTrackNames
    });
    
    if (llmMatch !== null) {
      if (llmMatch.match === false) {
        console.log(`  [LLM Matcher] Rejected match: "${artistName}" vs Spotify "${matchedArtistName}" (Popularity: ${popularity}). Reason: ${llmMatch.reason}`);
        return false;
      } else {
        console.log(`  [LLM Matcher] Confirmed match: "${artistName}" vs Spotify "${matchedArtistName}". Reason: ${llmMatch.reason}`);
        return true;
      }
    }
    
    if (popularity > 40) {
      console.warn(
        `\n[WARNING] Suspicious Spotify match for local artist "${artistName}" at small venue "${venue}".\n` +
        `          Matched Spotify Artist: "${matchedArtistName}" (Popularity: ${popularity}).\n` +
        `          If this is incorrect, please override it in artist_mappings.json by setting "${artistName}": null\n`
      );
    }
    
    return true;
  }
}
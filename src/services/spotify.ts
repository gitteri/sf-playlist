import SpotifyWebApi from 'spotify-web-api-node';
import dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import http from 'http';
import url from 'url';
import stringSimilarity from 'string-similarity';

dotenv.config();

export class FuzzyMatcher {
  private static readonly WORD_SIMILARITY_THRESHOLD = 0.88;

  static isMatch(searchTerm: string, target: string): boolean {
    const canonSearch = this.canonicalize(searchTerm);
    const canonTarget = this.canonicalize(target);

    if (!canonSearch || !canonTarget) {
      return false;
    }

    // 1. Exact canonical match (handles case, diacritics, punctuation, & vs and)
    if (canonSearch === canonTarget) {
      return true;
    }

    // 2. Exact match ignoring optional leading "the " (or minor spacing differences like "Wailin'Jennys")
    const noTheSearch = this.stripLeadingThe(canonSearch);
    const noTheTarget = this.stripLeadingThe(canonTarget);
    if (
      noTheSearch === noTheTarget ||
      noTheSearch.replace(/\s+/g, '') === noTheTarget.replace(/\s+/g, '')
    ) {
      return true;
    }

    const searchWords = noTheSearch.split(' ').filter(Boolean);
    const targetWords = noTheTarget.split(' ').filter(Boolean);

    // 3. Must have the same number of words (prevents "Strings Attached" -> "No Strings Attached",
    //    "Beethoven" -> "Beethoven's Wig", "MILOŠ" -> "Milo j", "The Good Enoughs" -> "The Good Enough Factory")
    if (searchWords.length !== targetWords.length) {
      return false;
    }

    // 4. For single-word names, require exact canonical match (already checked above)
    //    Prevents "McQuinn" -> "MCQuinnT", "Slim" -> "Slime", etc.
    if (searchWords.length === 1) {
      return false;
    }

    // 5. Order-preserving word-by-word match for multi-word names
    //    Prevents reversed names like "Bryan Tyler" -> "Tyler Bryant" or "Where Heaven" -> "Heaven Is Where"
    let fuzzyWordCount = 0;
    for (let i = 0; i < searchWords.length; i++) {
      const sw = searchWords[i];
      const tw = targetWords[i];

      if (sw === tw) {
        continue;
      }

      // Allow simple plural/singular difference on words of length >= 4 (e.g. "enchantment" vs "enchantments")
      if (
        Math.min(sw.length, tw.length) >= 4 &&
        (sw + 's' === tw || tw + 's' === sw || sw + 'es' === tw || tw + 'es' === sw)
      ) {
        fuzzyWordCount++;
        continue;
      }

      // Allow minor spelling variance only on longer words (len >= 5) with high Dice similarity
      if (Math.min(sw.length, tw.length) >= 5) {
        const sim = stringSimilarity.compareTwoStrings(sw, tw);
        if (sim >= this.WORD_SIMILARITY_THRESHOLD) {
          fuzzyWordCount++;
          continue;
        }
      }

      return false;
    }

    // Require at least one exact matching word and at most one minor spelling difference
    return fuzzyWordCount <= 1 && fuzzyWordCount < searchWords.length;
  }

  private static canonicalize(text: string): string {
    return text
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '') // Strip diacritics (e.g. MILOŠ -> MILOS, Piñon -> Pinon)
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/['’`]/g, '') // Collapse apostrophes so "Wailin'Jennys" and "Wailin' Jennys" align after spacing below
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  private static stripLeadingThe(text: string): string {
    return text.replace(/^the\s+/, '').trim();
  }
}

export class SpotifyService {
  private spotifyApi: SpotifyWebApi;
  private playlistId: string;
  private retryDelay = 1000; // 1 second base delay
  private maxRetries = 3;
  private tokenPath = path.join(process.cwd(), '.spotify-token.json');
  private topTracksCache = new Map<string, { id: string; name: string }[]>();
  private artistSearchCache = new Map<
    string,
    { id: string; name: string; popularity: number; imageUrl?: string; genres?: string[] } | null
  >();

  constructor(playlistId: string) {
    this.spotifyApi = new SpotifyWebApi({
      clientId: process.env.SPOTIFY_CLIENT_ID,
      clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
      redirectUri: process.env.SPOTIFY_REDIRECT_URI,
    });
    this.playlistId = playlistId;
  }

  /**
   * Initialize Spotify API with authorization code flow
   */
  async initialize(): Promise<void> {
    try {
      // Check if we have stored tokens or an env refresh token
      if (await this.loadTokens()) {
        console.log('Successfully loaded Spotify token');
        return;
      }

      if (process.env.CI === 'true' || process.env.NON_INTERACTIVE === 'true') {
        throw new Error(
          'Spotify authentication failed in non-interactive/CI mode. Check SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, and SPOTIFY_REFRESH_TOKEN.'
        );
      }

      // No stored tokens, need to authenticate interactively
      console.log('No stored token found. Starting authorization flow...');
      await this.startAuthFlow();
    } catch (error) {
      console.error('Error authenticating with Spotify:', error);
      throw new Error('Failed to authenticate with Spotify API. Check your credentials.');
    }
  }

  /**
   * Load stored tokens from disk or initialize directly from SPOTIFY_REFRESH_TOKEN env var
   */
  private async loadTokens(): Promise<boolean> {
    try {
      if (fs.existsSync(this.tokenPath)) {
        const tokenData = JSON.parse(fs.readFileSync(this.tokenPath, 'utf8'));

        this.spotifyApi.setAccessToken(tokenData.accessToken);
        this.spotifyApi.setRefreshToken(tokenData.refreshToken);

        if (Date.now() > tokenData.expiresAt) {
          console.log('Access token expired, refreshing...');
          await this.refreshAccessToken();
        }

        return true;
      }

      const envRefreshToken = process.env.SPOTIFY_REFRESH_TOKEN?.trim();
      if (envRefreshToken) {
        console.log('Using SPOTIFY_REFRESH_TOKEN from environment, refreshing access token...');
        this.spotifyApi.setRefreshToken(envRefreshToken);
        await this.refreshAccessToken();
        return true;
      }

      return false;
    } catch (error) {
      console.error('Error loading tokens:', error);
      return false;
    }
  }

  /**
   * Start the authorization code flow
   */
  private async startAuthFlow(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Create authorization URL with required scopes for playlist management
      const scopes = [
        'playlist-read-private',
        'playlist-read-collaborative',
        'playlist-modify-private',
        'playlist-modify-public',
        'user-read-private'
      ];
      
      const authorizeURL = this.spotifyApi.createAuthorizeURL(scopes, 'state');
      
      // Start a temporary HTTP server to handle the callback
      const server = http.createServer(async (req, res) => {
        try {
          // Parse the callback URL
          const parsedUrl = url.parse(req.url || '', true);
          
          if (parsedUrl.pathname === '/') {
            const code = parsedUrl.query.code as string;
            
            if (!code) {
              res.writeHead(400);
              res.end('Missing authorization code');
              server.close();
              reject(new Error('Missing authorization code'));
              return;
            }
            
            // Exchange the code for tokens
            const data = await this.spotifyApi.authorizationCodeGrant(code);
            
            // Set the access token and refresh token
            this.spotifyApi.setAccessToken(data.body.access_token);
            this.spotifyApi.setRefreshToken(data.body.refresh_token);
            
            // Store the tokens
            const tokenData = {
              accessToken: data.body.access_token,
              refreshToken: data.body.refresh_token,
              expiresAt: Date.now() + data.body.expires_in * 1000
            };
            
            fs.writeFileSync(this.tokenPath, JSON.stringify(tokenData));
            
            // Send success response
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`
              <html>
                <body>
                  <h1>Authentication successful!</h1>
                  <p>You can close this window now and return to the application.</p>
                </body>
              </html>
            `);
            
            // Close the server
            server.close();
            console.log('Successfully authenticated with Spotify');
            resolve();
          }
        } catch (error) {
          console.error('Error in callback handler:', error);
          res.writeHead(500);
          res.end('Authentication failed');
          server.close();
          reject(error);
        }
      });
      
      // Start the server on a fixed port
      server.listen(8080, () => {
        console.log('Waiting for authentication...');
        console.log('Please open the following URL in your browser to authorize the application:');
        console.log(`\x1b[36m${authorizeURL}\x1b[0m`);
        console.log('After authorization, you will be redirected back to this application.');
      });
    });
  }

  /**
   * Refresh the access token using the refresh token
   */
  private async refreshAccessToken(): Promise<void> {
    try {
      const data = await this.spotifyApi.refreshAccessToken();

      // Set the new access token (and rotated refresh token if Spotify returned one)
      this.spotifyApi.setAccessToken(data.body.access_token);
      if (data.body.refresh_token) {
        this.spotifyApi.setRefreshToken(data.body.refresh_token);
        if (process.env.CI === 'true') {
          console.warn(
            'Spotify returned a new refresh_token. If future CI runs fail auth, update the SPOTIFY_REFRESH_TOKEN secret.'
          );
        }
      }

      // Update the stored token file when present locally
      if (fs.existsSync(this.tokenPath)) {
        const tokenData = JSON.parse(fs.readFileSync(this.tokenPath, 'utf8'));
        tokenData.accessToken = data.body.access_token;
        if (data.body.refresh_token) {
          tokenData.refreshToken = data.body.refresh_token;
        }
        tokenData.expiresAt = Date.now() + data.body.expires_in * 1000;
        fs.writeFileSync(this.tokenPath, JSON.stringify(tokenData));
      }

      console.log('Successfully refreshed access token');
    } catch (error) {
      console.error('Error refreshing access token:', error);
      throw new Error('Failed to refresh access token');
    }
  }

  /**
   * Search for an artist on Spotify
   * @param artistName Name of the artist to search for
   * @returns Artist ID if found, null otherwise
   */
  async searchArtist(artistName: string): Promise<{ id: string, name: string, popularity: number, imageUrl?: string, genres?: string[] } | null> {
    const cacheKey = artistName.toLowerCase().trim();
    if (this.artistSearchCache.has(cacheKey)) {
      return this.artistSearchCache.get(cacheKey)!;
    }

    try {
      const result = await this.withRetry(async () => {
        const response = await this.spotifyApi.searchArtists(artistName, { limit: 10 });
        
        if (response.body.artists && response.body.artists.items.length > 0) {
          // First try exact match
          const exactMatch = response.body.artists.items.find(
            artist => artist.name.toLowerCase() === artistName.toLowerCase()
          );
          
          if (exactMatch) {
            return {
              id: exactMatch.id,
              name: exactMatch.name,
              popularity: exactMatch.popularity || 0,
              imageUrl: exactMatch.images && exactMatch.images.length > 0 ? exactMatch.images[0].url : undefined,
              genres: exactMatch.genres || []
            };
          }

          // Then try fuzzy matching
          const fuzzyMatch = response.body.artists.items.find(artist => 
            FuzzyMatcher.isMatch(artistName, artist.name)
          );

          if (fuzzyMatch) {
            console.log(`Found fuzzy match: "${fuzzyMatch.name}" for search term "${artistName}"`);
            return {
              id: fuzzyMatch.id,
              name: fuzzyMatch.name,
              popularity: fuzzyMatch.popularity || 0,
              imageUrl: fuzzyMatch.images && fuzzyMatch.images.length > 0 ? fuzzyMatch.images[0].url : undefined,
              genres: fuzzyMatch.genres || []
            };
          }
        }
        
        return null;
      });
      this.artistSearchCache.set(cacheKey, result);
      return result;
    } catch (error) {
      console.error(`Error searching for artist ${artistName}:`, error);
      return null;
    }
  }

  /**
   * Get artist details by Spotify ID
   * @param artistId Spotify artist ID
   * @returns Artist details or null
   */
  async getArtistById(artistId: string): Promise<{ id: string, name: string, popularity: number, imageUrl?: string, genres?: string[] } | null> {
    try {
      return await this.withRetry(async () => {
        const response = await this.spotifyApi.getArtist(artistId);
        const artist = response.body;
        return {
          id: artist.id,
          name: artist.name,
          popularity: artist.popularity || 0,
          imageUrl: artist.images && artist.images.length > 0 ? artist.images[0].url : undefined,
          genres: artist.genres || []
        };
      });
    } catch (error) {
      console.error(`Error getting artist by ID ${artistId}:`, error);
      return null;
    }
  }

  /**
   * Get top tracks (ID and name) for an artist in a single cached API call
   */
  async getArtistTopTracksDetails(artistId: string, limit: number = 3): Promise<{ id: string; name: string }[]> {
    const cached = this.topTracksCache.get(artistId);
    if (cached) {
      return cached.slice(0, limit);
    }

    try {
      const tracks = await this.withRetry(async () => {
        const response = await this.spotifyApi.getArtistTopTracks(artistId, 'US');
        return response.body.tracks.map(track => ({ id: track.id, name: track.name }));
      });
      this.topTracksCache.set(artistId, tracks);
      return tracks.slice(0, limit);
    } catch (error) {
      console.error(`Error getting top tracks for artist ${artistId}:`, error);
      return [];
    }
  }

  /**
   * Get top tracks for an artist
   * @param artistId Spotify artist ID
   * @param limit Number of tracks to return
   * @returns Array of track IDs
   */
  async getArtistTopTracks(artistId: string, limit: number = 3): Promise<string[]> {
    const tracks = await this.getArtistTopTracksDetails(artistId, limit);
    return tracks.map(t => t.id);
  }

  /**
   * Get top track names for an artist
   * @param artistId Spotify artist ID
   * @param limit Number of tracks to return
   * @returns Array of track names
   */
  async getArtistTopTrackNames(artistId: string, limit: number = 3): Promise<string[]> {
    const tracks = await this.getArtistTopTracksDetails(artistId, limit);
    return tracks.map(t => t.name);
  }

  /**
   * Add tracks to the playlist
   * @param trackIds Array of track IDs to add
   * @returns Whether the operation was successful
   */
  async addTracksToPlaylist(trackIds: string[]): Promise<boolean> {
    if (trackIds.length === 0) return true;
    
    try {
      return await this.withRetry(async () => {
        // Add tracks in chunks of 100 (Spotify API limit)
        const chunkSize = 100;
        for (let i = 0; i < trackIds.length; i += chunkSize) {
          const chunk = trackIds.slice(i, i + chunkSize);
          const trackUris = chunk.map(id => `spotify:track:${id}`);
          await this.spotifyApi.addTracksToPlaylist(this.playlistId, trackUris);
          
          // Sleep to avoid rate limiting if there are more chunks
          if (i + chunkSize < trackIds.length) {
            await this.sleep(300); // 300ms delay between chunks
          }
        }
        
        return true;
      });
    } catch (error) {
      console.error('Error adding tracks to playlist:', error);
      return false;
    }
  }

  /**
   * Clear all tracks from the playlist
   * @returns Whether the operation was successful
   */
  async clearPlaylist(): Promise<boolean> {
    try {
      return await this.withRetry(async () => {
        // Get all tracks in playlist (with pagination support)
        let allTracks: { uri: string }[] = [];
        let offset = 0;
        const limit = 100;
        
        while (true) {
          const playlistTracks = await this.spotifyApi.getPlaylistTracks(this.playlistId, { offset, limit });
          
          if (playlistTracks.body.items.length === 0) {
            break;
          }
          
          const trackUris = playlistTracks.body.items
            .filter(item => item.track !== null)
            .map(item => ({ uri: item.track!.uri }));
          
          allTracks = [...allTracks, ...trackUris];
          
          if (playlistTracks.body.items.length < limit) {
            break;
          }
          
          offset += limit;
          await this.sleep(300); // Small delay to avoid rate limiting
        }
        
        if (allTracks.length === 0) {
          return true;
        }
        
        // Remove tracks in chunks of 100 (Spotify API limit)
        const chunkSize = 100;
        for (let i = 0; i < allTracks.length; i += chunkSize) {
          const chunk = allTracks.slice(i, i + chunkSize);
          await this.spotifyApi.removeTracksFromPlaylist(this.playlistId, chunk);
          
          // Sleep to avoid rate limiting if there are more chunks
          if (i + chunkSize < allTracks.length) {
            await this.sleep(300); // 300ms delay between chunks
          }
        }
        
        return true;
      });
    } catch (error) {
      console.error('Error clearing playlist:', error);
      return false;
    }
  }

  /**
   * Get the current playlist information
   * @returns Playlist details
   */
  async getPlaylistDetails() {
    try {
      return await this.withRetry(async () => {
        const response = await this.spotifyApi.getPlaylist(this.playlistId);
        return response.body;
      });
    } catch (error) {
      console.error('Error fetching playlist details:', error);
      throw new Error(`Failed to get playlist details for ID: ${this.playlistId}`);
    }
  }
  
  /**
   * Helper method to retry API calls with exponential backoff
   * @param fn Function to retry
   * @returns Result of the function
   */
  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let retries = 0;
    
    while (true) {
      try {
        return await fn();
      } catch (error: any) {
        // If token expired, try to refresh it
        if (error.statusCode === 401) {
          try {
            await this.refreshAccessToken();
            // Retry immediately after token refresh
            continue;
          } catch (refreshError) {
            console.error('Error refreshing token:', refreshError);
          }
        }
      
        retries++;
        
        // Check if we've reached max retries or if error isn't retryable
        if (retries >= this.maxRetries || !this.isRetryableError(error)) {
          throw error;
        }
        
        // Calculate backoff time with exponential increase and jitter
        const delay = this.retryDelay * Math.pow(2, retries - 1) * (0.5 + Math.random());
        console.warn(`API call failed, retrying in ${Math.round(delay)}ms (retry ${retries}/${this.maxRetries})`);
        
        await this.sleep(delay);
      }
    }
  }
  
  /**
   * Check if an error is retryable
   * @param error Error to check
   * @returns Whether the error is retryable
   */
  private isRetryableError(error: any): boolean {
    // 401 errors are handled separately in withRetry
    if (error.statusCode === 401) {
      return false;
    }
  
    // Check for rate limiting (429) or server errors (5xx)
    if (error.statusCode === 429 || (error.statusCode >= 500 && error.statusCode < 600)) {
      return true;
    }
    
    // Check for network errors
    if (error.name === 'NetworkError' || error.message?.includes('ECONNRESET')) {
      return true;
    }
    
    return false;
  }
  
  /**
   * Sleep for a specified amount of time
   * @param ms Milliseconds to sleep
   */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
} 
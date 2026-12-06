/**
 * @module AdvancedTileSources
 * Build flag for the tile sources that depend on optional readers.
 *
 * The UMD build defines `globalThis.__AUTK_DISABLE_ADVANCED_TILE_SOURCES__`
 * as `true` (see `vite.config.js`). The PMTiles, vector tile, Cloud Optimized
 * GeoTIFF and GeoZarr code paths check this flag and throw instead of loading
 * their readers when it is off.
 */

/**
 * Whether this build includes the optional archive and streaming readers.
 * `false` only when `globalThis.__AUTK_DISABLE_ADVANCED_TILE_SOURCES__` is `true`.
 */
export const ADVANCED_TILE_SOURCES = (globalThis as typeof globalThis & {
    __AUTK_DISABLE_ADVANCED_TILE_SOURCES__?: boolean;
}).__AUTK_DISABLE_ADVANCED_TILE_SOURCES__ !== true;

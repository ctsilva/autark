/** Whether this build includes the optional archive and streaming readers. */
export const ADVANCED_TILE_SOURCES = (globalThis as typeof globalThis & {
    __AUTK_DISABLE_ADVANCED_TILE_SOURCES__?: boolean;
}).__AUTK_DISABLE_ADVANCED_TILE_SOURCES__ !== true;

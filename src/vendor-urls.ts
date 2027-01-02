/**
 * Third-party files the sprite loader may fetch. The userscript hands the page a fetch that runs
 * outside the page's content policy, so it only ever serves the URLs listed here: anything else a
 * page script asked it for would be the userscript manager's privileges lent to the page.
 */

/** The texture transcoder's wasm, pinned to the npm version its JS glue is bundled from. */
export const BASIS_WASM_URL = 'https://unpkg.com/@h00w/basis-universal-transcoder@2.0.5/dist/basis_capi_transcoder.wasm';

export const VENDOR_URLS: ReadonlySet<string> = new Set([BASIS_WASM_URL]);

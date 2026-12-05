// The Worker's entry module (main in wrangler.toml). The Workers runtime
// treats every named export of the entry module as an entrypoint and refuses
// to start when one is a plain value (src/index.js exports MAX_REFS and
// friends for the tests), so this module exports only the handler.
import worker from './index.js';

export default worker;

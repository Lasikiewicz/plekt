// Case-insensitive search for text outside A to Z. SQLite's LOWER and LIKE
// fold ASCII only, so a search term with any other letter is matched here, by
// the rule the browser uses too.

import { searchTextMatcher } from "../../../public/modules/search-fold.js";

export { clipSearch, isAsciiSearch, searchTextMatcher } from "../../../public/modules/search-fold.js";

export const SEARCH_MATCH_SQL_FUNCTION = "plekt_search_match";

// Every database that runs a search statement needs the function: db.js
// registers it on the main database and tenantDatabase.js on each user's.
export function registerSearchTextFunctions(database) {
  let lastSearch;
  let matches;
  database.function(SEARCH_MATCH_SQL_FUNCTION, { deterministic: true }, (text, search) => {
    if (search === null) return 0;
    if (search !== lastSearch) {
      matches = searchTextMatcher(search);
      lastSearch = search;
    }
    return matches(text) ? 1 : 0;
  });
}

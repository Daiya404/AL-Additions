// The optional category is one path segment. Compare belongs to Compare View,
// not to the features that operate on ordinary list pages.
const CATEGORY = /(?:\/(?!compare(?:\/|$))[^/]+)?\/?$/.source;
const LIST = /(anime|manga)list/.source;

export const USER_MEDIA_LIST_ROUTE = new RegExp('^/user/([^/]+)/' + LIST + CATEGORY, 'i');

// Fuzzy search also supports the legacy ownerless list roots.
const FUZZY_PREFIX = /(?:user\/([^/]+)\/|(?=(?:anime|manga)list\/?$))/.source;
export const FUZZY_MEDIA_LIST_ROUTE = new RegExp('^/' + FUZZY_PREFIX + LIST + CATEGORY, 'i');

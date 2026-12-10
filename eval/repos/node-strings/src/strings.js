/**
 * Capitalize the first letter of a string.
 * @param {string} str
 * @returns {string}
 */
export function capitalize(str) {
  if (!str) return str;
  return str[0].toUpperCase() + str.slice(1);
}

/**
 * Convert a title to a URL slug, e.g. "Hello World" -> "hello-world".
 * @param {string} title
 * @returns {string}
 */
export function slugify(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "");
}

/**
 * Count the words in a piece of text.
 * @param {string} text
 * @returns {number}
 */
export function wordCount(text) {
  return text.split(" ").length;
}

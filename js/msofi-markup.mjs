function isLibraryMarkup(value, sender = "msofi") {
  if (sender === "user" || typeof value !== "string" || !value.trim()) return false;
  const cardPattern = /<article\b([^>]*)>([\s\S]*?)<\/article\s*>/gi;
  for (const match of value.matchAll(cardPattern)) {
    const classMatch = match[1].match(/\bclass\s*=\s*(["'])(.*?)\1/i);
    if (!classMatch) continue;
    const classes = new Set(classMatch[2].split(/\s+/).filter(Boolean));
    if (
      classes.has("msofi-book-card") &&
      /\bdata-library-(?:document-action|recommendation-id)\s*=/i.test(`${match[1]} ${match[2]}`)
    ) return true;
  }
  return false;
}

export { isLibraryMarkup };

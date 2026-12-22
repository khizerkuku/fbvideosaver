const messages = {
  error_link_empty: 'Copy a Facebook video or Reel link and paste it here.',
  error_link_format: 'Paste a valid Facebook video, Reel, or fb.watch link.',
  error_link_unsupported: 'This link is outside Facebook. Use Copy Link on a Facebook video or Reel.',
  error_link_missing_video: 'Paste the link to a specific Facebook video or Reel.',
};

export function parseFacebookLink(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  const failure = (code) => ({ code, error: messages[code] });
  if (!input) return failure('error_link_empty');
  if (input.length > 4096) return failure('error_link_format');

  const links = input.matchAll(/(?:^|[\s(<\["“])((?:[a-z][a-z0-9+.-]*:\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[/?#\s)\]>"”.,!?;:]|$))[^\s<>"“”]*)/gi);
  let reason = 'error_link_format';
  for (const [, token] of links) {
    const candidate = token === input ? token : token.replace(/[)\].,!?;]+$/, '');
    let url;
    try {
      url = new URL(candidate.includes('://') ? candidate : `https://${candidate}`);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) continue;
    const host = url.hostname.toLowerCase();
    if (host !== 'facebook.com' && !host.endsWith('.facebook.com') && host !== 'fb.watch' && !host.endsWith('.fb.watch')) {
      if (reason === 'error_link_format') reason = 'error_link_unsupported';
      continue;
    }
    if (url.pathname === '/' && !url.search) {
      reason = 'error_link_missing_video';
      continue;
    }
    url.protocol = 'https:';
    url.hash = '';
    return { url };
  }
  return failure(reason);
}

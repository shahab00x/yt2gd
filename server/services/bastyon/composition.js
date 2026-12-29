import { buildPayload, inspectPayload } from './payload.js';
import { MAX_PAYLOAD_SIZE, MAX_TAGS } from './constants.js';

export const POST_DEFAULTS = Object.freeze({
  includeDescription: true,
  includeOrigin: true,
  originTemplate: '🔗 Original: {url}',
  originPosition: 'after',
  includeVideoTags: true,
});

export class PostCompositionError extends Error {
  statusCode = 400;
  code = 'INVALID_POST_TEXT';
}

const videoIdPattern = /^[a-zA-Z0-9_-]{11}$/;
const tokenPattern = /\{(title|url|videoId)\}/g;
const linkedIdPattern = /(?:^|\s|[(<\[])(?:https:\/\/youtu\.be\/|https:\/\/(?:www\.)?youtube\.com\/watch\?v=)\{videoId\}(?=$|[\s&.,;:!?\])>])/;
const text = value => typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
const tagList = tags => Array.isArray(tags) ? tags : [];

export function postOptions(input) {
  return Object.fromEntries(Object.entries(POST_DEFAULTS).map(([key, fallback]) =>
    [key, input[key] === undefined ? fallback : input[key]]));
}

export function validatePostOptions(input = {}) {
  const options = postOptions(input);
  for (const key of ['includeDescription', 'includeOrigin', 'includeVideoTags']) {
    if (typeof options[key] !== 'boolean') throw new PostCompositionError(`${key} must be a boolean.`);
  }
  if (!['before', 'after'].includes(options.originPosition)) {
    throw new PostCompositionError('Attribution position must be before or after the description.');
  }
  const template = options.originTemplate;
  if (typeof template !== 'string' || [...template].length > 500) {
    throw new PostCompositionError('Attribution template must be plain text up to 500 characters.');
  }
  if (/[{}]/.test(template.replace(tokenPattern, ''))) {
    throw new PostCompositionError('Attribution template supports only {title}, {url} and {videoId}. Check the braces.');
  }
  if (options.includeOrigin && !template.includes('{url}') && !linkedIdPattern.test(template)) {
    throw new PostCompositionError('Attribution template must contain {url} or a YouTube link with {videoId}.');
  }
  return options;
}

function readVideoId(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return '';
    const parts = url.pathname.split('/').filter(Boolean);
    if (url.hostname === 'youtu.be' && parts.length === 1) return parts[0];
    if (url.hostname !== 'youtube.com' && !url.hostname.endsWith('.youtube.com')) return '';
    if (url.pathname === '/watch') return url.searchParams.get('v') || '';
    if (parts.length === 2 && ['shorts', 'live', 'embed'].includes(parts[0])) return parts[1];
  } catch { /* invalid metadata */ }
  return '';
}

function videoIdentity({ videoId, originalUrl }) {
  const fromUrl = originalUrl === undefined || originalUrl === '' ? undefined : readVideoId(originalUrl);
  const id = videoId ?? fromUrl;
  if (typeof id !== 'string' || !videoIdPattern.test(id) || (fromUrl !== undefined && fromUrl !== id)) {
    throw new PostCompositionError('Attribution needs a valid YouTube video ID or video link.');
  }
  return { videoId: id, url: `https://www.youtube.com/watch?v=${id}` };
}

function mergeTags(defaultTags, videoTags) {
  const tags = [];
  const seen = new Set();
  for (const input of [...tagList(defaultTags), ...tagList(videoTags)]) {
    const tag = typeof input === 'string' ? input.trim() : '';
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length === MAX_TAGS) break;
  }
  return tags;
}

export function buildDraftPayload(draft, remote = {}) {
  return buildPayload({
    message: draft.description || draft.title || '',
    caption: draft.title || '',
    tags: draft.tags || [],
    ...remote,
  });
}

export function composePost(settings, metadata) {
  const options = validatePostOptions(settings);
  const title = text(metadata.title);
  const description = options.includeDescription ? text(metadata.description) : '';
  let attribution = '';
  if (options.includeOrigin) {
    const values = { title, ...videoIdentity(metadata) };
    attribution = text(options.originTemplate.replace(tokenPattern, (_, key) => {
      if (!values[key]) throw new PostCompositionError(`Attribution template needs a video ${key}.`);
      return values[key];
    }));
    // Match the complete rendered block at paragraph boundaries.
    const paragraphs = description.split(/\n(?:[\t ]*\n)+/);
    const rendered = attribution.split(/\n(?:[\t ]*\n)+/);
    if (paragraphs.some((_, start) => rendered.every((part, index) => part === paragraphs[start + index]))) {
      attribution = '';
    }
  }
  const parts = options.originPosition === 'before' ? [attribution, description] : [description, attribution];
  const message = parts.filter(Boolean).join('\n\n') || title;
  if (!message) throw new PostCompositionError('Include a description, attribution or video title to make a nonempty post.');
  const tags = mergeTags(settings.defaultTags, options.includeVideoTags ? metadata.tags : []);
  const { bytes } = inspectPayload(buildDraftPayload({ description: message, title, tags }));
  const warnings = ['Estimated size before adding the uploaded media URL.'];
  if (bytes > MAX_PAYLOAD_SIZE) warnings.push(`Shorten the post to fit the ${MAX_PAYLOAD_SIZE}-byte payload limit.`);
  return { message, tags, bytes, limit: MAX_PAYLOAD_SIZE, warnings };
}

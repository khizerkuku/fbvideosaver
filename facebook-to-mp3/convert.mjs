import { parseFacebookLink } from '/facebook-link.mjs';

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_SECONDS = 300;
const form = document.querySelector('form');
const input = document.getElementById('video-link');
const submit = form.querySelector('button');
const status = document.getElementById('status');
const download = document.getElementById('download');
let mp3Url;

const themeButton = document.getElementById('mp3-theme');
const root = document.documentElement;
function updateThemeButton() {
  const dark = root.dataset.theme === 'dark';
  themeButton.textContent = dark ? '☀ Light' : '☾ Dark';
  themeButton.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
}
updateThemeButton();
themeButton.addEventListener('click', () => {
  root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
  try { localStorage.setItem('fb-saver-theme', root.dataset.theme); } catch {}
  updateThemeButton();
});

function clearDownload() {
  if (mp3Url) URL.revokeObjectURL(mp3Url);
  mp3Url = undefined;
  download.removeAttribute('href');
  download.hidden = true;
}

async function readVideo(response) {
  if (!response.ok || !response.body) throw new Error('The source video could not be loaded. Try the link again.');
  const sizeError = 'This video is over the 32 MB conversion limit.';
  if (Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body.cancel();
    throw new Error(sizeError);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BYTES) {
      await reader.cancel();
      throw new Error(sizeError);
    }
    chunks.push(value);
  }
  return new Blob(chunks).arrayBuffer();
}

async function makeMp3(audio) {
  let Mp3Encoder;
  try {
    ({ Mp3Encoder } = await import('https://cdn.jsdelivr.net/npm/@breezystack/lamejs@1.2.7/dist/lamejs.js'));
  } catch {
    throw new Error('The MP3 encoder could not load. Try again in a moment.');
  }
  const channels = Math.min(audio.numberOfChannels, 2);
  const encoder = new Mp3Encoder(channels, audio.sampleRate, 128);
  const left = audio.getChannelData(0);
  const right = channels === 2 ? audio.getChannelData(1) : null;
  const leftPcm = new Int16Array(1152);
  const rightPcm = right ? new Int16Array(1152) : null;
  const chunks = [];

  function pcm16(sample) {
    const clipped = Math.max(-1, Math.min(1, sample));
    return clipped * (clipped < 0 ? 32768 : 32767);
  }

  for (let offset = 0; offset < audio.length; offset += leftPcm.length) {
    const length = Math.min(leftPcm.length, audio.length - offset);
    for (let i = 0; i < length; i += 1) {
      leftPcm[i] = pcm16(left[offset + i]);
      if (right) rightPcm[i] = pcm16(right[offset + i]);
    }
    const bytes = encoder.encodeBuffer(leftPcm.subarray(0, length), rightPcm?.subarray(0, length));
    if (bytes.length) chunks.push(bytes);
    if (offset % (1152 * 48) === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  chunks.push(encoder.flush());
  return new Blob(chunks, { type: 'audio/mpeg' });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  clearDownload();
  const { url, error } = parseFacebookLink(input.value);
  if (!url) {
    status.textContent = error;
    return;
  }
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) {
    status.textContent = 'This browser does not support audio conversion.';
    return;
  }

  let context;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 150000);
  submit.disabled = true;
  input.readOnly = true;
  status.textContent = 'Finding the Facebook video…';
  try {
    context = new AudioContext({ sampleRate: 44100 });
    const response = await fetch('/api/resolve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: url.href, quality: 'sd' }),
      signal: controller.signal,
    });
    const result = await response.json();
    if (!response.ok || typeof result.downloadUrl !== 'string' || !result.downloadUrl.startsWith('/api/download?')) {
      throw new Error(result.error || 'No downloadable video is available for this link.');
    }
    status.textContent = 'Loading the video audio…';
    const video = await readVideo(await fetch(result.downloadUrl, { signal: controller.signal }));
    clearTimeout(timeout);
    let audio;
    try {
      audio = await context.decodeAudioData(video);
    } catch {
      throw new Error('This video has no audio track this browser can read.');
    }
    if (audio.duration > MAX_SECONDS) throw new Error('Use a video that is five minutes long or shorter.');
    status.textContent = 'Converting audio to MP3…';
    const mp3 = await makeMp3(audio);
    if (!mp3.size) throw new Error('No audio could be converted.');
    mp3Url = URL.createObjectURL(mp3);
    download.href = mp3Url;
    download.hidden = false;
    status.textContent = 'Your MP3 is ready.';
  } catch (error) {
    status.textContent = controller.signal.aborted ? 'The video took too long to load. Try again.' : error.message;
  } finally {
    clearTimeout(timeout);
    if (context) context.close().catch(() => {});
    input.readOnly = false;
    submit.disabled = false;
  }
});

input.addEventListener('input', () => {
  clearDownload();
  status.textContent = '';
});

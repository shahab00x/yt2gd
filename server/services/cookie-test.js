import { runYtdlpProcess } from './downloader.js';

const sampleUrl = 'https://www.youtube.com/watch?v=BaW_jenozKc';

export async function testCookieProfile({ cookiesPath }) {
  const metadata = async cookies => {
    const stdout = await runYtdlpProcess(sampleUrl, {
      dumpSingleJson: true, skipDownload: true, noPlaylist: true, socketTimeout: 15, retries: 0,
      ...(cookies ? { cookies } : {}),
    }, { abortSignal: AbortSignal.timeout(25_000) });
    if (!JSON.parse(stdout).id) throw new Error('Metadata unavailable.');
  };
  await metadata(cookiesPath);
  // This public fixture cannot prove that YouTube accepted the supplied session.
  return 'unverified';
}

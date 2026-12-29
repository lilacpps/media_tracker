// Read-only candidate collection for a human/LLM review. Never saves mappings or list entries.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AniList } from '../../dist/src/targets/anilist/index.js';

const directory = resolve('.local/llm-matching');
mkdirSync(directory, { recursive: true });
const input = JSON.parse(readFileSync(resolve(directory, 'input.json'), 'utf8'));
const file = resolve(directory, 'candidates.json');
const cache = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const overridesFile = resolve(directory, 'query-overrides.json');
const overrides = existsSync(overridesFile) ? JSON.parse(readFileSync(overridesFile, 'utf8')) : {};
const api = new AniList(undefined, 2200);
for (let index = 0; index < input.seasons.length; index++) {
  const season = input.seasons[index];
  const title = season.title.trim().normalize('NFKC');
  const detail = season.season.trim().normalize('NFKC');
  const clean = value => value.replace(/【[^】]*】/g, '').trim();
  const queries = overrides[season.seasonId] ?? [
    clean(detail && !/^(?:第[\d一二三四五六七八九十]+[期話]|シーズン|OVA$|-wieder-)/.test(detail) ? detail : title),
  ];
  for (const query of queries) {
    if (Object.hasOwn(cache, query)) continue;
    try {
      const candidates = await api.search(query);
      cache[query] = { fetchedAt: new Date().toISOString(), candidates };
      writeFileSync(file, JSON.stringify(cache, null, 2) + '\n');
      console.log(JSON.stringify({ index, total: input.seasons.length, query, results: candidates.length }));
    } catch (error) {
      // Do not serialize transport errors, headers, or credentials.
      console.error(JSON.stringify({ index, error: typeof error?.code === 'string' ? error.code : 'CANDIDATE_READ_FAILED' }));
      process.exitCode = 1;
      break;
    }
  }
  if (process.exitCode) break;
}

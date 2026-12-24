/**
 * Exact-match screening against the US Treasury's own SDN list.
 *
 * Fetched from OFAC rather than through a third-party oracle so there is one
 * authoritative source to answer for. It only recognises addresses OFAC has
 * published: it does not trace funds, so a clean result is not a clearance.
 *
 * Both files are needed. Long remarks overflow from `sdn.csv` into
 * `sdn_comments.csv`, and about a quarter of the addresses appear only there.
 */
const SDN_FILES = [
  'https://www.treasury.gov/ofac/downloads/sdn.csv',
  'https://www.treasury.gov/ofac/downloads/sdn_comments.csv',
];

/**
 * The list held 127 EVM addresses in December 2026. Far fewer means the format
 * moved or the download was cut short, and screening against that would pass
 * everyone while looking like it worked.
 */
const MIN_EXPECTED = 60;

/**
 * Every EVM address in the two files.
 *
 * The overflow is cut at a fixed length, mid-word if need be, so an address can
 * start in one file and end in the other. Each overflow row is therefore also
 * read joined to the end of the row it continues.
 */
export function parseSanctionedAddresses(sdn: string, comments: string): Set<string> {
  const rowEnds = new Map<string, string>();
  for (const line of sdn.split('\n')) {
    const id = /^(\d+),/.exec(line)?.[1];
    if (id) rowEnds.set(id, line.trimEnd().replace(/"$/, '').slice(-42));
  }
  const seams = comments.split('\n').flatMap((line) => {
    const row = /^(\d+),"?(.*)/.exec(line);
    return row && rowEnds.has(row[1]) ? [rowEnds.get(row[1])! + row[2].slice(0, 42)] : [];
  });
  const found = [sdn, comments, ...seams].flatMap((text) => text.match(/\b0x[0-9a-fA-F]{40}\b/g) ?? []);
  return new Set(found.map((address) => address.toLowerCase()));
}

export async function loadSanctionedAddresses(minimum = MIN_EXPECTED): Promise<Set<string>> {
  const [sdn, comments] = await Promise.all(SDN_FILES.map(async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`OFAC list returned ${response.status}`);
    return response.text();
  }));
  const addresses = parseSanctionedAddresses(sdn, comments);
  if (addresses.size < minimum) {
    throw new Error(`OFAC list has only ${addresses.size} EVM addresses; expected at least ${minimum}`);
  }
  return addresses;
}

/** Downloads the list on first use only, so an hour with no donations costs nothing. */
export function createSanctionsCheck(load = loadSanctionedAddresses): (address: string) => Promise<boolean> {
  let list: Promise<Set<string>> | undefined;
  return async (address) => (await (list ??= load())).has(address.toLowerCase());
}

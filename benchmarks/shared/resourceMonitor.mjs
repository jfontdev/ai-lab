import { readFile } from 'node:fs/promises';

/**
 * Read Linux memory in bytes and the hottest DIMM in millidegrees Celsius.
 * @param {string[]} dimm Sensor paths discovered by the benchmark.
 * @returns {Promise<{ram:number,swap:number,dimm:number}>} Resource sample.
 */
export const measure = async (dimm) => {
  const text = await readFile('/proc/meminfo', 'utf8');
  const fields = Object.fromEntries([...text.matchAll(/^(\w+):\s+(\d+)/gm)].map(match => [match[1], Number(match[2]) * 1024]));
  const temperatures = await Promise.all(dimm.map(async path => Number(await readFile(path, 'utf8'))));
  return { ram: fields.MemAvailable, swap: fields.SwapTotal - fields.SwapFree, dimm: Math.max(...temperatures) };
};
